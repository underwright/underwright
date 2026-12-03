/** gh-120: job heartbeat — streaming metrics capture node-side, renew-channel
 *  storage server-side, board projection, stall detection, lenient consumers. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { JobMetricsTracker } from '../src/node-job-metrics.js';
import { parseJobMetrics } from '../src/usage.js';
import { SqliteStore } from '../src/store.js';

const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(f => f()); });
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

function storeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'uw-120-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store: any = new SqliteStore(join(dir, 'store.db'));
  cleanup.push(() => store.close());
  return store;
}
async function enrolled(store: any) {
  const secret = randomBytes(32).toString('hex');
  const e = await store.createNodeEnrollment({ version: 1, name: 'n', device_secret_hash: hash(secret), platform: 'linux', arch: 'x64' });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['run-script'], workspace_ids: ['ws-1'] }, 'admin');
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  return { ...issued, session };
}

describe('JobMetricsTracker (node-side streaming capture)', () => {
  it('stamps omni_session on first observation, not at finish', () => {
    const t = new JobMetricsTracker();
    t.observe('some noise\n');
    expect(t.snapshot().omni_session).toBeUndefined();
    t.observe('omnigent session: sess-abc-123 started\n');
    expect(t.snapshot().omni_session).toBe('sess-abc-123');
  });

  it('accumulates codex token_count usage cumulatively across beats', () => {
    const t = new JobMetricsTracker();
    const ev = (i: number, o: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: i, output_tokens: o, cached_input_tokens: 5 } } } });
    t.observe(ev(100, 10) + '\n');
    t.observe(ev(200, 20) + '\n');
    const snap = t.snapshot();
    expect(snap.usage?.input_tokens).toBe(200);
    expect(snap.usage?.output_tokens).toBe(20);
    expect(snap.usage?.cache_read_input_tokens).toBe(5);
  });

  it('captures claude result-envelope usage with cost and models', () => {
    const t = new JobMetricsTracker();
    t.observe(JSON.stringify({ type: 'result', usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 9000 }, total_cost_usd: 0.02, modelUsage: { 'claude-sonnet-4': {} } }) + '\n');
    const snap = t.snapshot();
    expect(snap.usage?.input_tokens).toBe(1000);
    expect(snap.usage?.cost_usd).toBe(0.02);
    expect(snap.usage?.models).toEqual(['claude-sonnet-4']);
  });

  it('tracks phase spawning→running→finishing, bytes, and last_output_at', () => {
    const t = new JobMetricsTracker();
    expect(t.snapshot().phase).toBe('spawning');
    expect(t.snapshot().last_output_at).toBeUndefined();
    t.observe('hello');
    expect(t.snapshot().phase).toBe('running');
    expect(t.snapshot().output_bytes).toBe(5);
    expect(t.snapshot().last_output_at).toBeTruthy();
    t.finishing();
    expect(t.snapshot().phase).toBe('finishing');
  });

  it('flags 429/quota/auth warnings from output shapes', () => {
    const t = new JobMetricsTracker();
    t.observe('Error: rate limit exceeded (429)\n');
    expect(t.snapshot().warnings).toContain('429_observed');
    t.observe('insufficient credits in account\n');
    expect(t.snapshot().warnings).toContain('quota_near');
  });

  it('never fabricates usage for plain-text output', () => {
    const t = new JobMetricsTracker();
    t.observe('just plain agent output\n');
    expect(t.snapshot().usage).toBeUndefined();
  });

  it('handles split JSONL across chunk boundaries', () => {
    const t = new JobMetricsTracker();
    const ev = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 42, output_tokens: 1 } } } });
    t.observe(ev.slice(0, 30));
    t.observe(ev.slice(30) + '\n');
    expect(t.snapshot().usage?.input_tokens).toBe(42);
  });
});

describe('renew-channel metrics storage (server-side)', () => {
  it('stores and overwrites the metrics snapshot in place; old nodes beat without one', async () => {
    const store = storeFixture();
    const node = await enrolled(store);
    const task = store.createTask({ title: 't', agent_id: 'test' });
    await store.submitNodeTask({ target_node_id: node.node_id, task_id: task.id, node_spec: { version: 1, kind: 'run-script', workspace_id: 'ws-1', payload: { argv: ['true'] } }, agent_id: 'test' });
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);

    // old node: no metrics key — nothing breaks
    const plain = await store.renewNodeJob(node.token, node.session.session_id, leased.id, leased.lease_token);
    expect(plain.error).toBeUndefined();
    expect(store.getJob(leased.id).metrics_json ?? null).toBeNull();

    const beat1 = { phase: 'running', output_bytes: 100, last_output_at: new Date().toISOString(), omni_session: 'sess-1' };
    await store.renewNodeJob(node.token, node.session.session_id, leased.id, leased.lease_token, undefined, beat1);
    const j1 = store.getJob(leased.id);
    expect(JSON.parse(j1.metrics_json).omni_session).toBe('sess-1');

    // overwrite in place — second beat replaces, no accumulation
    const beat2 = { phase: 'running', output_bytes: 200, last_output_at: new Date().toISOString(), omni_session: 'sess-1', usage: { input_tokens: 500 } };
    await store.renewNodeJob(node.token, node.session.session_id, leased.id, leased.lease_token, undefined, beat2);
    const j2 = store.getJob(leased.id);
    expect(JSON.parse(j2.metrics_json).output_bytes).toBe(200);
    expect(JSON.parse(j2.metrics_json).usage.input_tokens).toBe(500);
  });

  it('getTask running_jobs surfaces the last beat with output age', async () => {
    const store = storeFixture();
    const node = await enrolled(store);
    const task = store.createTask({ title: 't', agent_id: 'test' });
    await store.submitNodeTask({ target_node_id: node.node_id, task_id: task.id, node_spec: { version: 1, kind: 'run-script', workspace_id: 'ws-1', payload: { argv: ['true'] } }, agent_id: 'test' });
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    const past = new Date(Date.now() - 30_000).toISOString();
    await store.renewNodeJob(node.token, node.session.session_id, leased.id, leased.lease_token, undefined, { phase: 'running', last_output_at: past, output_bytes: 50, usage: { input_tokens: 10 } });
    const view = await store.getTask(task.id);
    expect(view.running_jobs).toHaveLength(1);
    expect(view.running_jobs[0].id).toBe(leased.id);
    expect(view.running_jobs[0].beat.metrics.phase).toBe('running');
    expect(view.running_jobs[0].beat.output_age_seconds).toBeGreaterThanOrEqual(29);
    expect(view.running_jobs[0].beat.output_age_seconds).toBeLessThan(60);
  });

  it('heartbeat health snapshot is stored on the node row', async () => {
    const store = storeFixture();
    const node = await enrolled(store);
    await store.nodeHeartbeat(node.token, node.session.session_id, { health: { daemon_version: '0.1.2', uptime_seconds: 42, loop_errors: 1, current_slots: 2, max_concurrency: 4 } });
    const row = store.db.prepare('SELECT health_json FROM nodes WHERE id=?').get(node.node_id) as any;
    const health = JSON.parse(row.health_json);
    expect(health.daemon_version).toBe('0.1.2');
    expect(health.uptime_seconds).toBe(42);
    // lenient: heartbeat without health still fine
    const r = await store.nodeHeartbeat(node.token, node.session.session_id, {});
    expect(r.error).toBeUndefined();
  });
});

describe('stall detection sweep', () => {
  it('flags stale-output running jobs once per hour; fresh beats are not flagged', async () => {
    const store = storeFixture();
    const node = await enrolled(store);
    const mk = async (exclude: string[] = []) => {
      const task = store.createTask({ title: 't', agent_id: 'test' });
      await store.submitNodeTask({ target_node_id: node.node_id, task_id: task.id, node_spec: { version: 1, kind: 'run-script', workspace_id: 'ws-1', payload: { argv: ['true'] } }, agent_id: 'test', dedupe_key: randomBytes(4).toString('hex') });
      return store.pollNodeJob(node.token, node.session.session_id, 0, undefined, exclude);
    };
    const staleJob = await mk();
    const freshJob = await mk([staleJob.id]);
    const staleTime = new Date(Date.now() - 20 * 60_000).toISOString();
    await store.renewNodeJob(node.token, node.session.session_id, staleJob.id, staleJob.lease_token, undefined, { phase: 'running', last_output_at: staleTime, output_bytes: 10 });
    await store.renewNodeJob(node.token, node.session.session_id, freshJob.id, freshJob.lease_token, undefined, { phase: 'running', last_output_at: new Date().toISOString(), output_bytes: 10 });

    const r1 = store.sweepStalledNodeJobs();
    expect(r1.stalled).toEqual([staleJob.id]);
    // dedupe: immediate re-sweep does not double-log
    const r2 = store.sweepStalledNodeJobs();
    expect(r2.stalled).toEqual([]);
    const events = store.db.prepare("SELECT * FROM events WHERE entity_id=? AND action='stall_detected'").all(staleJob.id);
    expect(events).toHaveLength(1);
  });

  it('jobs without metrics are never stall-flagged (lenient old nodes)', async () => {
    const store = storeFixture();
    const node = await enrolled(store);
    const task = store.createTask({ title: 't', agent_id: 'test' });
    await store.submitNodeTask({ target_node_id: node.node_id, task_id: task.id, node_spec: { version: 1, kind: 'run-script', workspace_id: 'ws-1', payload: { argv: ['true'] } }, agent_id: 'test' });
    await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(store.sweepStalledNodeJobs().stalled).toEqual([]);
  });
});

describe('parseJobMetrics leniency (gh-117)', () => {
  it('tolerates null, garbage, and non-object shapes', () => {
    expect(parseJobMetrics(null)).toBeNull();
    expect(parseJobMetrics(undefined)).toBeNull();
    expect(parseJobMetrics('not json')).toBeNull();
    expect(parseJobMetrics('[1,2]')).toBeNull();
    expect(parseJobMetrics('{}')).toEqual({ metrics: {}, output_age_seconds: null });
  });
});

describe('executor onOutput plumbing (daemon wiring)', () => {
  it('output chunks reach the tracker through the executor registry', async () => {
    const { createExecutorRegistry } = await import('../src/node-executors.js');
    const dir = mkdtempSync(join(tmpdir(), 'uw-120exec-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const tracker = new JobMetricsTracker();
    const registry = createExecutorRegistry(
      { allowed_task_types: ['run-script'], workspace_ids: ['ws-1'] } as any,
      { workspaces: { 'ws-1': dir }, scripts: { sess: { executable: 'bash', args: ['-c', 'echo "omnigent session: sess-e2e"; echo done'] } }, onOutput: c => tracker.observe(c) } as any,
    );
    const result = await registry.execute({ id: 'job-x', type: 'run-script', params: { workspace_id: 'ws-1', script: 'sess', args: [], cwd: '.' } });
    expect(result.status).toBe('done');
    const snap = tracker.snapshot();
    expect(snap.omni_session).toBe('sess-e2e');
    expect(snap.phase).toBe('running');
    expect(snap.output_bytes).toBeGreaterThan(0);
  });
});
