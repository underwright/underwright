import { afterEach, expect, it, vi } from "vitest";
import { SqliteStore } from "../src/store.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const cleanup: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); cleanup.splice(0).reverse().forEach(f => f()); });
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'uw-node-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'store.db');
  const store: any = new SqliteStore(path);
  cleanup.push(() => store.close());
  return { store, path };
}
async function enrollment(store: any) {
  const secret = randomBytes(32).toString('hex');
  const e = await store.createNodeEnrollment({ version: 1, name: 'test node', device_secret_hash: hash(secret), platform: 'linux', arch: 'x64', insecure_transport: true });
  return { e, secret };
}
it('approves once, exchanges once across connections, stores only hashes and revokes independently', async () => {
  const { store, path } = fixture();
  const second: any = new SqliteStore(path); cleanup.push(() => second.close());
  const { e, secret } = await enrollment(store);
  expect(await store.exchangeNodeEnrollment(e.id, secret)).toMatchObject({ status: 'pending' });
  expect((await store.approveNodeEnrollment(e.id, 'WRONG', { allowed_task_types: ['run-script'], workspace_ids: [] }, 'admin')).error).toBeTruthy();
  const approved = await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['run-script'], workspace_ids: [] }, 'admin');
  expect(approved.node_id).toBeTruthy();
  expect((await second.approveNodeEnrollment(e.id, e.code, { allowed_task_types: [], workspace_ids: [] }, 'admin')).error).toBeTruthy();
  expect((await second.exchangeNodeEnrollment(e.id, randomBytes(32).toString('hex'))).error).toBeTruthy();
  const results = await Promise.all([store.exchangeNodeEnrollment(e.id, secret), second.exchangeNodeEnrollment(e.id, secret)]);
  const token = results.find(r => r.token)?.token;
  expect(token).toMatch(/^uw_node_/);
  expect(results.filter(r => r.error)).toHaveLength(1);
  expect((await store.authenticateNode(token)).node_id).toBe(approved.node_id);
  const session = await store.startNodeSession(token);
  expect(session.session_id).toBeTruthy();
  const newer = await second.startNodeSession(token);
  expect(newer.session_id).not.toBe(session.session_id);
  expect((await store.authenticateNode(token, session.session_id)).error).toBeTruthy();
  expect((await store.authenticateNode(token, newer.session_id)).node_id).toBe(approved.node_id);
  const other = await enrollment(store);
  await store.approveNodeEnrollment(other.e.id, other.e.code, { allowed_task_types: [], workspace_ids: [] }, 'admin');
  const otherToken = (await store.exchangeNodeEnrollment(other.e.id, other.secret)).token;
  await store.revokeNode(approved.node_id, 'admin');
  expect((await store.startNodeSession(token)).error).toBeTruthy();
  expect((await store.startNodeSession(otherToken)).session_id).toBeTruthy();
  const log = JSON.stringify(await store.auditLog(1000));
  for (const sensitive of [token, secret, e.code, hash(secret)]) expect(log).not.toContain(sensitive);
  expect(JSON.stringify(await store.listNodeEnrollments())).not.toContain(hash(secret));
});
it('rejects expired/rejected enrollment and never recovers lost exchange credentials', async () => {
  const { store } = fixture();
  vi.useFakeTimers();
  const { e, secret } = await enrollment(store);
  vi.setSystemTime(Date.now() + 601000);
  expect((await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: [], workspace_ids: [] }, 'admin')).error).toBeTruthy();
  expect((await store.exchangeNodeEnrollment(e.id, secret)).error).toBeTruthy();
  const next = await enrollment(store);
  await store.rejectNodeEnrollment(next.e.id, 'admin');
  expect((await store.exchangeNodeEnrollment(next.e.id, next.secret)).error).toBeTruthy();
  const lost = await enrollment(store);
  const node = await store.approveNodeEnrollment(lost.e.id, lost.e.code, { allowed_task_types: [], workspace_ids: [] }, 'admin');
  await store.exchangeNodeEnrollment(lost.e.id, lost.secret);
  expect((await store.exchangeNodeEnrollment(lost.e.id, lost.secret)).error).toBeTruthy();
  expect(await store.revokeNode(node.node_id, 'admin')).toMatchObject({ state: 'revoked' });
});
it('enforces durable creation limits across connections and rejects expired node credentials', async () => {
  const { store, path } = fixture();
  const second: any = new SqliteStore(path); cleanup.push(() => second.close());
  vi.useFakeTimers();
  const { e, secret } = await enrollment(store);
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: [], workspace_ids: [] }, 'admin');
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  for (let i = 0; i < 29; i++) expect((await enrollment(i % 2 ? store : second)).e.error).toBeUndefined();
  expect((await enrollment(second)).e.status_code).toBe(429);
  vi.setSystemTime(Date.now() + 31 * 86400000);
  expect((await store.authenticateNode(issued.token)).error).toBeTruthy();
  expect((await enrollment(second)).e.error).toBeUndefined();
});

it('attributes unknown-credential denials, suppresses hot retries, and escalates retry_after (gh-280)', async () => {
  const { store } = fixture();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-28T14:00:00.000Z'));
  const token = `uw_node_${'1'.repeat(64)}`;
  const context = { remote_addr: '100.119.119.34', user_agent: 'underwright-node/0.1.2', presented_node_id: 'node-c21440b6-4d4a-426a-bc00-26f0f02eb22a', presented_build_time: '2026-11-27T17:25:01.453Z' };
  const first = await store.authenticateNode(token, undefined, context);
  expect(first).toMatchObject({ error: 'unauthorized', retry_after: 1 });
  const immediate = await store.authenticateNode(token, undefined, context);
  expect(immediate).toMatchObject({ error: 'unauthorized', retry_after: 1 });
  let denials = (await store.auditLog(100)).filter((event: any) => event.action === 'authorization_denied');
  expect(denials).toHaveLength(1);
  const data = JSON.parse(denials[0].data);
  expect(denials[0].entity_id).toBe(`credential:${hash(token).slice(0, 16)}`);
  expect(data).toMatchObject({
    reason: 'unknown_credential',
    credential_fingerprint: hash(token).slice(0, 16),
    failure_count: 1,
    retry_after_seconds: 1,
    remote_addr: context.remote_addr,
    user_agent: context.user_agent,
    presented_node_id: context.presented_node_id,
    presented_build_time: context.presented_build_time,
    store_backend: 'sqlite',
  });
  expect(JSON.stringify(denials)).not.toContain(token);
  expect(JSON.stringify(denials)).not.toContain(hash(token));

  vi.setSystemTime(Date.now() + 1100);
  const third = await store.authenticateNode(token, undefined, context);
  expect(third).toMatchObject({ error: 'unauthorized', retry_after: 2 });
  denials = (await store.auditLog(100)).filter((event: any) => event.action === 'authorization_denied');
  expect(denials).toHaveLength(2);
  expect(JSON.parse(denials[0].data)).toMatchObject({ failure_count: 2, retry_after_seconds: 2 });
});

it('attributes revoked credentials to their node and decays auth backoff instead of letting session fights reset it (gh-280)', async () => {
  const { store } = fixture();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-28T14:00:00.000Z'));
  const { e, secret } = await enrollment(store);
  const approved = await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: [], workspace_ids: [] }, 'admin');
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  await store.revokeNode(approved.node_id, 'admin');
  const denied = await store.authenticateNode(issued.token);
  expect(denied).toMatchObject({ error: 'unauthorized', retry_after: 1 });
  const denial = (await store.auditLog(100)).find((event: any) => event.action === 'authorization_denied');
  expect(denial.entity_id).toBe(approved.node_id);
  const data = JSON.parse(denial.data);
  expect(data).toMatchObject({
    reason: 'credential_revoked',
    credential_fingerprint: hash(issued.token).slice(0, 16),
    token_id: issued.token_id,
    node_id: approved.node_id,
    node_name: 'test node',
    node_state: 'revoked',
  });
  expect(JSON.stringify(denial)).not.toContain(issued.token);
  expect(JSON.stringify(denial)).not.toContain(hash(issued.token));

  const secondEnrollment = await enrollment(store);
  const secondApproved = await store.approveNodeEnrollment(secondEnrollment.e.id, secondEnrollment.e.code, { allowed_task_types: [], workspace_ids: [] }, 'admin');
  const secondIssued = await store.exchangeNodeEnrollment(secondEnrollment.e.id, secondEnrollment.secret);
  const wrongSession = await store.authenticateNode(secondIssued.token, 'not-the-live-session');
  expect(wrongSession).toMatchObject({ error: 'unauthorized', retry_after: 1 });
  const immediateReauth = await store.startNodeSession(secondIssued.token);
  expect(immediateReauth).toMatchObject({ error: 'unauthorized', retry_after: 1 });
  vi.setSystemTime(Date.now() + 1100);
  const session = await store.startNodeSession(secondIssued.token);
  expect(session.session_id).toBeTruthy();
  const afterSuccess = await store.authenticateNode(secondIssued.token, 'still-not-the-live-session');
  expect(afterSuccess).toMatchObject({ error: 'unauthorized', retry_after: 2 });
  vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1);
  const decayed = await store.authenticateNode(secondIssued.token, 'after-the-quiet-window');
  expect(decayed).toMatchObject({ error: 'unauthorized', retry_after: 1 });
  const sessionDenials = (await store.auditLog(100)).filter((event: any) => event.action === 'authorization_denied' && event.entity_id === secondApproved.node_id);
  expect(sessionDenials).toHaveLength(3);
  expect(JSON.parse(sessionDenials[1].data)).toMatchObject({ reason: 'session_mismatch', failure_count: 2, retry_after_seconds: 2 });
  expect(JSON.parse(sessionDenials[0].data)).toMatchObject({ reason: 'session_mismatch', failure_count: 1, retry_after_seconds: 1 });
});
it('gh-333: heartbeats slide the node session so a live daemon never hard-expires hourly', async () => {
  const { store } = fixture();
  vi.useFakeTimers();
  const { e, secret } = await enrollment(store);
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['run-script'], workspace_ids: [] }, 'admin');
  const token = (await store.exchangeNodeEnrollment(e.id, secret)).token;
  const { session_id } = await store.startNodeSession(token);
  // Heartbeat every 15 min for 3h — past the 1h TTL set at session start.
  for (let i = 0; i < 12; i++) {
    vi.setSystemTime(Date.now() + 15 * 60 * 1000);
    expect((await store.nodeHeartbeat(token, session_id, {})).error).toBeUndefined();
  }
  expect((await store.authenticateNode(token, session_id)).node_id).toBeTruthy();
  // A silent daemon still expires one TTL after its last heartbeat.
  vi.setSystemTime(Date.now() + 3601 * 1000);
  expect((await store.authenticateNode(token, session_id)).error).toBeTruthy();
  expect((await store.nodeHeartbeat(token, session_id, {})).error).toBeTruthy();
});
