import { afterEach, expect, it, vi } from "vitest";
import { SqliteStore } from "../src/store.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// gh-470: node credentials hard-expired at 30 days with no renewal path —
// every enrolled node would drop off the fleet. rotateNodeCredential swaps a
// live credential for a fresh 30-day token and revokes the old one atomically.

const cleanup: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); cleanup.splice(0).reverse().forEach(f => f()); });
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'uw-node-rotate-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store: any = new SqliteStore(join(dir, 'store.db'));
  cleanup.push(() => store.close());
  return { store };
}
const POLICY = { allowed_task_types: ['run-script'] as const, workspace_ids: [] as string[] };
async function enrolled(store: any) {
  const secret = randomBytes(32).toString('hex');
  const e = await store.createNodeEnrollment({ version: 1, name: 'test node', device_secret_hash: hash(secret), platform: 'linux', arch: 'x64' });
  await store.approveNodeEnrollment(e.id, e.code, POLICY, 'admin');
  return store.exchangeNodeEnrollment(e.id, secret);
}

it('rotates a live credential: new token authenticates, old token is revoked, event audited', async () => {
  const { store } = fixture();
  const issued = await enrolled(store);
  expect(issued.token).toMatch(/^uw_node_/);
  const rotated = await store.rotateNodeCredential(issued.token);
  expect(rotated.error).toBeUndefined();
  expect(rotated.node_id).toBe(issued.node_id);
  expect(rotated.token).toMatch(/^uw_node_/);
  expect(rotated.token).not.toBe(issued.token);
  expect(Date.parse(rotated.expires_at)).toBeGreaterThan(Date.now() + 29 * 86400 * 1000);
  // old credential dead, new one live
  expect((await store.authenticateNode(issued.token)).error).toBeTruthy();
  expect((await store.startNodeSession(issued.token)).error).toBeTruthy();
  expect((await store.startNodeSession(rotated.token)).session_id).toBeTruthy();
  const log = JSON.stringify(await store.auditLog(1000));
  expect(log).toContain('credential_rotated');
});

it('rejects rotation for unknown, expired, revoked, and non-approved credentials', async () => {
  const { store } = fixture();
  // unknown token
  const unknown = await store.rotateNodeCredential('uw_node_' + '0'.repeat(64));
  expect(unknown.error).toBeTruthy();
  // expired token: age the row past its expires_at
  const expired = await enrolled(store);
  store.db.prepare("UPDATE node_tokens SET expires_at=? WHERE id=?")
    .run(new Date(Date.now() - 1000).toISOString(), expired.token_id);
  expect((await store.rotateNodeCredential(expired.token)).error).toBeTruthy();
  // revoked node
  const revoked = await enrolled(store);
  await store.revokeNode(revoked.node_id, 'admin');
  expect((await store.rotateNodeCredential(revoked.token)).error).toBeTruthy();
  // draining node: token still authenticates for sessions but must not extend
  const draining = await enrolled(store);
  store.db.prepare("UPDATE nodes SET state='draining' WHERE id=?").run(draining.node_id);
  expect((await store.authenticateNode(draining.token)).node_id).toBe(draining.node_id);
  expect((await store.rotateNodeCredential(draining.token)).error).toBeTruthy();
});

it('second rotation from the new credential works — the chain does not stall', async () => {
  const { store } = fixture();
  const issued = await enrolled(store);
  const r1 = await store.rotateNodeCredential(issued.token);
  const r2 = await store.rotateNodeCredential(r1.token);
  expect(r2.error).toBeUndefined();
  expect((await store.authenticateNode(r1.token)).error).toBeTruthy();
  expect((await store.startNodeSession(r2.token)).session_id).toBeTruthy();
});

it('listNodes surfaces credential expiry for the board', async () => {
  const { store } = fixture();
  const issued = await enrolled(store);
  const node = (await store.listNodes()).find((n: any) => n.id === issued.node_id);
  expect(node.credential_expires_at).toBe(issued.expires_at);
  expect(node.credential_expires_in_days).toBeGreaterThan(29);
});
