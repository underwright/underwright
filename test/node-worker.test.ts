import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SqliteStore } from '../src/store.js';
import { serveHttp } from '../src/server.js';
import { nodeHash, nodeSecret } from '../src/node-protocol.js';
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'uw-worker-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'db'); const store = new SqliteStore(path); cleanup.push(() => store.close());
  const http = await serveHttp(path, '127.0.0.1', 0, 'admin');
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const post = (path: string, body: unknown, token: string) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
  store.createTask({ id: 'mine', title: 'mine', ac_ids: ['proof'], type: 'docs' });
  store.createTask({ id: 'other', title: 'secret other task' });
  const secret = nodeSecret();
  const e = store.createNodeEnrollment({ version: 1, name: 'node', device_secret_hash: nodeHash(secret), platform: 'linux', arch: 'x64' });
  store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['launch-agent'], workspace_ids: ['w'] }, 'admin');
  const node = store.exchangeNodeEnrollment(e.id, secret);
  const session = store.startNodeSession(node.token);
  const inventory = { harnesses: [{ id: 'fixture', installed: true, auth_status: 'ready', quota: { state: 'available' } }] };
  store.putNodeCapabilities(node.token, session.session_id, 1, inventory);
  const args = { target_node_id: node.node_id, task_id: 'mine', agent_id: 'worker', node_spec: { version: 1 as const, kind: 'launch-agent' as const, workspace_id: 'w', payload: { workspace_id: 'w', harness: 'fixture', prompt: 'test' } } };
  const submitted = store.submitNodeTask(args);
  const job = await store.pollNodeJob(node.token, session.session_id);
  const issued = await (await post(`/nodes/v1/jobs/${job.id}/worker`, { session_id: session.session_id, lease_token: job.lease_token }, node.token)).json() as any;
  async function client(token = issued.token) {
    const c = new Client({ name: 'worker-test', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(url + '/worker/mcp'), { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
    cleanup.push(() => c.close()); return c;
  }
  return { store, url, post, node, session, job, issued, client, args, submitted };
}
it('isolates worker MCP reads, identity and allowed mutations; stores only token hashes', async () => {
  const f = await fixture(); const c = await f.client();
  const list = await c.listTools();
  expect(list.tools.map(t => t.name)).not.toContain('submit_job');
  expect(list.tools.map(t => t.name)).not.toContain('send_message');
  expect(JSON.stringify(await c.callTool({ name: 'board', arguments: {} }))).not.toContain('secret other');
  expect(JSON.stringify(await c.callTool({ name: 'get_task', arguments: { task_id: 'other' } }))).toContain('scope mismatch');
  expect(JSON.stringify(await c.callTool({ name: 'claim_task', arguments: { agent_id: 'admin' } }))).toContain('scope mismatch');
  expect(JSON.stringify(await c.callTool({ name: 'claim_task', arguments: {} }))).toContain('mine');
  expect(JSON.stringify(await c.callTool({ name: 'post_artifact', arguments: { kind: 'note', content: 'local' } }))).toContain('art-');
  expect(f.store.listArtifacts('other')).toEqual([]);
  expect(JSON.stringify((f.store as any).nodeQuery('SELECT * FROM node_workers'))).not.toContain(f.issued.token);
  expect(JSON.stringify(f.store.auditLog(100))).not.toContain(f.issued.token);
  for (const path of ['/mcp', '/board', '/nodes/v1/session']) {
    expect((await f.post(path, { version: 1 }, f.issued.token)).status).toBe(401);
  }
  expect((await f.post('/worker/mcp', {}, f.node.token)).status).toBe(401);
  expect((await f.post(`/nodes/v1/jobs/${f.job.id}/worker`, { session_id: f.session.session_id, lease_token: 'wrong' }, f.node.token)).status).toBe(403);
});
it('scoped completion and release suppress dispatcher assignments', async () => {
  const f = await fixture(); const c = await f.client();
  await c.callTool({ name: 'claim_task', arguments: {} });
  const released = await c.callTool({ name: 'release_task', arguments: {} });
  expect(JSON.stringify(released)).not.toContain('dispatched');
  expect(f.store.inbox('worker')).toEqual([]);
  await c.callTool({ name: 'claim_task', arguments: {} });
  await c.callTool({ name: 'report_evidence', arguments: { kind: 'review', ac_ids: ['proof'], output: 'reviewed' } });
  const done = await c.callTool({ name: 'complete_task', arguments: {} });
  expect(JSON.stringify(done)).toContain('completed');
  expect(JSON.stringify(done)).not.toContain('dispatched');
  expect(f.store.inbox('worker')).toEqual([]);
  expect(f.store.getTask('other').claim).toBeNull();
});
it('workers propose candidate helpers attributed to their job and fetch them back (gh-558)', async () => {
  const f = await fixture(); const c = await f.client();
  const names = (await c.listTools()).tools.map(t => t.name);
  expect(names).toEqual(expect.arrayContaining(['search_context', 'get_helper', 'register_helper']));
  expect(names).not.toContain('curate_helper');
  const reg = JSON.parse((await c.callTool({ name: 'register_helper', arguments: { path: 'scripts/x.mjs', kind: 'util', summary: 'x helper', content: 'export const x = 1;\n' } }) as any).content[0].text);
  expect(reg.status).toBe('candidate');
  const got = JSON.parse((await c.callTool({ name: 'get_helper', arguments: { id: reg.id } }) as any).content[0].text);
  expect(got).toMatchObject({ content: 'export const x = 1;\n', agent_id: 'worker', source_job_id: f.job.id, source_task_id: 'mine', status: 'candidate' });
  const dup = await c.callTool({ name: 'register_helper', arguments: { path: 'scripts/y.mjs', kind: 'util', summary: 'y', content: 'export const x = 1;' } }) as any;
  expect(dup.isError).toBe(true);
  expect(dup.content[0].text).toContain(reg.id);
});
it.each(['lease', 'session', 'attempt', 'finish', 'revoke'])('fences worker credentials after %s changes', async reason => {
  const f = await fixture();
  if (reason === 'lease') (f.store as any).nodeQuery('UPDATE jobs SET lease_expires=? WHERE id=?', ['2000-01-01T00:00:00Z', f.job.id]);
  if (reason === 'session') f.store.startNodeSession(f.node.token);
  if (reason === 'attempt') (f.store as any).nodeQuery('UPDATE jobs SET attempt_id=? WHERE id=?', ['new', f.job.id]);
  if (reason === 'finish') f.store.finishNodeJob(f.node.token, f.session.session_id, f.job.id, f.job.lease_token, 'done', 'ok');
  if (reason === 'revoke') f.store.revokeNode(f.node.node_id, 'admin');
  expect((await f.post('/worker/mcp', {}, f.issued.token)).status).toBe(401);
});
it('reserves task/agent launches despite client dedupe changes and denies stale/unready inventory', async () => {
  const f = await fixture();
  expect(f.store.submitNodeTask({ ...f.args, dedupe_key: 'different' }).id).toBe(f.submitted.id);
  const next = { ...f.args, agent_id: 'another' };
  (f.store as any).nodeQuery('UPDATE nodes SET capabilities_observed_at=?', ['2000-01-01T00:00:00Z']);
  expect(f.store.submitNodeTask(next).error).toContain('fresh ready');
  f.store.putNodeCapabilities(f.node.token, f.session.session_id, 2, { harnesses: [{ id: 'fixture', installed: true, auth_status: 'missing' }] });
  expect(f.store.submitNodeTask(next).error).toContain('fresh ready');
});
it('workers run live-fire acceptance server-side and file related issues (gh-58)', async () => {
  const f = await fixture();
  expect(f.store.updateTask('mine', { acceptance: { proof: { live: true, validators: [{ type: 'http', url: f.url + '/health', body_contains: '"ok":true' }] } } } as any, 'admin').acceptance.proof.live).toBe(true);
  const c = await f.client();
  const call = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(((await c.callTool({ name, arguments: args })) as any).content[0].text);
  const names = (await c.listTools()).tools.map(t => t.name);
  expect(names).toContain('file_related_issue');
  expect(names).not.toContain('__record_acceptance');
  await call('claim_task');
  await call('report_evidence', { kind: 'review', ac_ids: ['proof'], output: 'reviewed' });
  expect((await call('complete_task')).error).toMatch(/no live-fire acceptance run for proof/);
  const fired = await call('report_evidence', { kind: 'acceptance' });
  expect(fired).toMatchObject({ passed: ['proof'], failed: [] });
  const related = await call('file_related_issue', { title: 'adjacent', ac_ids: ['adj'] });
  expect(related.task.related).toEqual(['mine']);
  expect(f.store.getTask('mine').artifacts.some((a: any) => a.kind === 'related_issue')).toBe(true);
  expect((await call('complete_task')).completed).toBe('mine');
});
