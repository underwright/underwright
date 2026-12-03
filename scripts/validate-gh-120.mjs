#!/usr/bin/env node
/** gh-120 validation: job heartbeat metrics over the real HTTP wire.
 *  Positive: renew carries a metrics snapshot end-to-end (session → poll →
 *  renew → job row → get_task beat), heartbeat health lands on the node row.
 *  Negative: oversized metrics rejected, unknown keys rejected (strict schema),
 *  old-node metricsless renew still works. Exits non-zero on any failure. */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { SqliteStore } from '../dist/store.js';
import { handleNodeHttp } from '../dist/node-http.js';
import { createServer } from 'node:http';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const hash = s => createHash('sha256').update(s).digest('hex');

const dir = mkdtempSync(join(tmpdir(), 'uw-120v-'));
const store = new SqliteStore(join(dir, 'store.db'));
const { server, url } = await new Promise(res => {
  const srv = createServer((req, r) => handleNodeHttp(store, req, r, true));
  srv.listen(0, '127.0.0.1', () => res({ server: srv, url: `http://127.0.0.1:${srv.address().port}` }));
});

const call = async (path, body, token, method = 'POST') => {
  const r = await fetch(url + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  });
  if (r.status === 204) return { status: 204 };
  try { return { ...(await r.json()), status: r.status }; } catch { return { status: r.status }; }
};

// enroll + approve + session
const secret = randomBytes(32).toString('hex');
const e = await store.createNodeEnrollment({ version: 1, name: 'val', device_secret_hash: hash(secret), platform: 'linux', arch: 'x64' });
await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['run-script'], workspace_ids: ['ws-1'] }, 'admin');
const issued = await store.exchangeNodeEnrollment(e.id, secret);
const token = issued.token;
const session = await store.startNodeSession(token);
const session_id = session.session_id;

const task = store.createTask({ title: 'gh-120 validation', agent_id: 'validate' });
await store.submitNodeTask({ target_node_id: issued.node_id, task_id: task.id, node_spec: { version: 1, kind: 'run-script', workspace_id: 'ws-1', payload: { argv: ['true'] } }, agent_id: 'validate' });
const leased = await call('/nodes/v1/poll', { session_id, wait_seconds: 0 }, token);

// positive 1: metrics over the wire → job row → get_task beat
const beat = { omni_session: 'sess-val-1', phase: 'running', output_bytes: 1234, last_output_at: new Date().toISOString(), usage: { input_tokens: 500, output_tokens: 25, cost_usd: 0.01, models: ['claude-sonnet-4'] }, warnings: ['429_observed'] };
const r1 = await call(`/nodes/v1/jobs/${leased.id}/renew`, { session_id, lease_token: leased.lease_token, metrics: beat }, token);
const jobRow = store.getJob(leased.id);
const metricsStored = jobRow.metrics_json ? JSON.parse(jobRow.metrics_json) : null;
check('positive: renew accepts metrics snapshot over HTTP and stores it', !r1.error && metricsStored?.omni_session === 'sess-val-1' && metricsStored?.usage?.input_tokens === 500);
const view = await store.getTask(task.id);
check('positive: get_task running_jobs surfaces the beat (phase/usage/output age)', view.running_jobs?.[0]?.beat?.metrics?.phase === 'running' && view.running_jobs[0].beat.output_age_seconds !== null);

// positive 2: heartbeat health over the wire
const hb = await call('/nodes/v1/heartbeat', { session_id, health: { daemon_version: '0.1.2', uptime_seconds: 60, loop_errors: 0, current_slots: 1, max_concurrency: 2 } }, token);
const nodeRow = store.db.prepare('SELECT health_json FROM nodes WHERE id=?').get(issued.node_id);
check('positive: node health fields land on the node row', !hb.error && JSON.parse(nodeRow.health_json).daemon_version === '0.1.2');

// negative 1: oversized metrics rejected
const big = { work_status: 'x'.repeat(2100) };
const r2 = await call(`/nodes/v1/jobs/${leased.id}/renew`, { session_id, lease_token: leased.lease_token, metrics: big }, token);
check('negative: metrics over 2048 bytes rejected', r2.status === 400, `status=${r2.status}`);

// negative 2: unknown keys rejected (strict schema — no transcript smuggling)
const r3 = await call(`/nodes/v1/jobs/${leased.id}/renew`, { session_id, lease_token: leased.lease_token, metrics: { transcript: 'leak attempt' } }, token);
check('negative: unknown metrics keys rejected (metadata-only boundary)', r3.status === 400, `status=${r3.status}`);

// negative 3: old node without metrics still renews fine
const r4 = await call(`/nodes/v1/jobs/${leased.id}/renew`, { session_id, lease_token: leased.lease_token }, token);
check('negative: metricsless renew (old node) still accepted', !r4.error && r4.lease_expires !== undefined, `error=${r4.error ?? 'none'}`);

// positive 3: stall sweep flags the stale job over store layer
store.db.prepare("UPDATE jobs SET metrics_json=?").run(JSON.stringify({ phase: 'running', last_output_at: new Date(Date.now() - 20 * 60_000).toISOString(), output_bytes: 5 }));
const stall = store.sweepStalledNodeJobs();
check('positive: stall sweep flags stale-output running job', stall.stalled.includes(leased.id), `stalled=${JSON.stringify(stall.stalled)}`);

server.close();
rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILURES` : '\nALL PASS');
process.exit(failures ? 1 : 0);
