import { expect, it } from 'vitest';
import { PgStore } from '../src/pstore.js';
import { nodeHash, nodeSecret } from '../src/node-protocol.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A dedicated test database is required: never point fixtures at a production store.
it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)('Postgres enrollment parity: concurrent approval/exchange, audit redaction, fencing and revocation', async () => {
  const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL!;
  const first = await PgStore.connect(url); const second = await PgStore.connect(url);
  let node: string | undefined;
  try {
    const secret = nodeSecret();
    const e: any = await first.createNodeEnrollment({ version: 1, name: 'parity', platform: 'test', arch: 'test', device_secret_hash: nodeHash(secret) });
    const policy = { allowed_task_types: [] as [], workspace_ids: [] };
    const approvals = await Promise.all([first.approveNodeEnrollment(e.id, e.code, policy, 'test'), second.approveNodeEnrollment(e.id, e.code, policy, 'test')]);
    expect(approvals.filter(a => a.node_id)).toHaveLength(1); node = approvals.find(a => a.node_id).node_id;
    const exchanges = await Promise.all([first.exchangeNodeEnrollment(e.id, secret), second.exchangeNodeEnrollment(e.id, secret)]);
    expect(exchanges.filter(e => e.token)).toHaveLength(1);
    const issued = exchanges.find(e => e.token);
    const a = await first.startNodeSession(issued.token); const b = await second.startNodeSession(issued.token);
    expect((await first.authenticateNode(issued.token, a.session_id) as any).error).toBeTruthy();
    expect((await second.authenticateNode(issued.token, b.session_id) as any).node_id).toBe(node);
    await first.revokeNode(node!, 'test');
    expect((await second.authenticateNode(issued.token) as any).error).toBeTruthy();
    const audit = JSON.stringify(await first.auditLog(1000));
    for (const value of [issued.token, secret, e.code, nodeHash(secret)]) expect(audit).not.toContain(value);
    const scriptPolicy = { allowed_task_types: ['run-script'] as const, workspace_ids: [] };
    const secretB = nodeSecret();
    const e2: any = await first.createNodeEnrollment({ version: 1, name: 'queue', platform: 'test', arch: 'test', device_secret_hash: nodeHash(secretB) });
    const approvedB = await first.approveNodeEnrollment(e2.id, e2.code, scriptPolicy, 'test');
    const issuedB = await first.exchangeNodeEnrollment(e2.id, secretB);
    const sessionB = await first.startNodeSession(issuedB.token);
    const submitted = await first.submitNodeTask({
      target_node_id: approvedB.node_id,
      node_spec: { version: 1, kind: 'run-script', payload: { argv: ['true'] } },
    });
    await first.submitJob({ agent_id: 'legacy', type: 'test', command: 'echo hi' });
    expect((await first.nextJob('legacy', 'host')).type).toBe('test');
    const polls = await Promise.all([
      first.pollNodeJob(issuedB.token, sessionB.session_id, 0),
      second.pollNodeJob(issuedB.token, sessionB.session_id, 0),
    ]);
    // gh-251: polls serialize on the node row lock, so the loser no longer
    // races to a 204 — it re-reads after the winner commits and gets the
    // session's held job redelivered. The invariant is a single leased job.
    expect(polls.every(p => p.id === submitted.id || p.empty)).toBe(true);
    expect(polls.some(p => p.id === submitted.id)).toBe(true);
    const leased = polls.find(p => p.id);
    const finished = await first.finishNodeJob(issuedB.token, sessionB.session_id, leased.id, leased.lease_token, 'done', 'ok');
    expect(finished.status).toBe('done');
    const replay = await second.finishNodeJob(issuedB.token, sessionB.session_id, leased.id, leased.lease_token, 'done', 'ok');
    expect(replay.idempotent).toBe(true);
    await first.revokeNode(approvedB.node_id, 'test-cleanup');
  } finally { if (node) await first.revokeNode(node, 'test-cleanup'); await first.close(); await second.close(); }
}, 30000);

// gh-251: leaseNodeJob's capacity check must be serialized per node. Without
// the nodes-row lock, two concurrent polls under READ COMMITTED both count
// running<max and SKIP LOCKED hands each a different queued row — the node
// ends up over capacity. Two store connections stand in for separate server
// processes; repeated rounds make the interleave likely on an unfixed store.
it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)('Postgres lease capacity: concurrent polls never exceed max_concurrency', async () => {
  const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL!;
  const first = await PgStore.connect(url); const second = await PgStore.connect(url);
  const stores = [first, second];
  const nodes: string[] = [];
  const policy = { allowed_task_types: ['run-script'] as const, workspace_ids: [] };
  const enroll = async (name: string, maxConcurrency?: number) => {
    const secret = nodeSecret();
    const e: any = await first.createNodeEnrollment({ version: 1, name, platform: 'test', arch: 'test', device_secret_hash: nodeHash(secret) });
    const approved: any = await first.approveNodeEnrollment(e.id, e.code, policy, 'test');
    nodes.push(approved.node_id);
    const issued: any = await first.exchangeNodeEnrollment(e.id, secret);
    const session: any = await first.startNodeSession(issued.token);
    if (maxConcurrency !== undefined) {
      const caps = await first.putNodeCapabilities(issued.token, session.session_id, 1, { supported_operation_kinds: ['run-script'], max_concurrency: maxConcurrency });
      expect(caps.error).toBeUndefined();
    }
    return { token: issued.token as string, session_id: session.session_id as string, node_id: approved.node_id as string };
  };
  const queue = async (nodeId: string, n: number) => {
    for (let i = 0; i < n; i++) {
      const job: any = await first.submitNodeTask({ target_node_id: nodeId, node_spec: { version: 1, kind: 'run-script', payload: { argv: ['true'] } } });
      expect(job.error).toBeUndefined();
    }
  };
  try {
    // Race probe at max_concurrency=1 (the default): 2 queued jobs, 6
    // concurrent polls — exactly one job may ever be leased.
    for (let round = 0; round < 6; round++) {
      const n = await enroll(`race-${round}`);
      await queue(n.node_id, 2);
      const polls: any[] = await Promise.all(Array.from({ length: 6 }, (_, i) =>
        stores[i % 2].pollNodeJob(n.token, n.session_id, 0)));
      const leased = new Set(polls.filter(p => p.id).map(p => p.id));
      expect(polls.every(p => p.id || p.empty)).toBe(true);
      expect(leased.size).toBe(1);
    }
    // Positive: max_concurrency=2, 3 queued jobs, 6 concurrent polls — the
    // node leases up to max and no further.
    const n = await enroll('race-max2', 2);
    await queue(n.node_id, 3);
    const polls: any[] = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      stores[i % 2].pollNodeJob(n.token, n.session_id, 0)));
    const leased = [...new Set(polls.filter(p => p.id).map(p => p.id))] as string[];
    expect(leased).toHaveLength(2);
    // Negative: at capacity a poll holding both jobs (exclude) gets 204 and
    // no third lease.
    const held = polls.filter(p => p.id).map(p => ({ id: p.id, lease_token: p.lease_token }));
    const over: any = await first.pollNodeJob(n.token, n.session_id, 0, undefined, held.map(h => h.id));
    expect(over.empty).toBe(true);
    expect(over.status_code).toBe(204);
    for (const h of held) await first.finishNodeJob(n.token, n.session_id, h.id, h.lease_token, 'done', 'ok');
  } finally { for (const id of nodes) await first.revokeNode(id, 'test-cleanup'); await first.close(); await second.close(); }
}, 120000);


// gh-348: dispatch formation is fleet-global. Two nodes polling the same
// eligible task may serialize capacity per-node and still race the live-job
// check; the active dispatch partial unique index is the final arbiter.
it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)('Postgres dispatch formation: concurrent polls on disjoint nodes form at most one job for a task', async () => {
  const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL!;
  const dir = mkdtempSync(join(tmpdir(), 'uw-gh348-policy-'));
  const priorPolicy = process.env.UNDERWRIGHT_POLICY;
  const policyPath = join(dir, 'policy.json');
  writeFileSync(policyPath, JSON.stringify({
    dispatch: {
      enabled: true,
      default_workspace: 'underwright',
      workspaces: { 'underwright/underwright': 'underwright' },
      harness_order: ['claude'],
    },
    model_routing: { enabled: false },
  }));
  process.env.UNDERWRIGHT_POLICY = policyPath;
  const first = await PgStore.connect(url);
  const second = await PgStore.connect(url);
  const nodes: string[] = [];
  const enroll = async (name: string) => {
    const secret = nodeSecret();
    const e: any = await first.createNodeEnrollment({ version: 1, name, platform: 'test', arch: 'test', device_secret_hash: nodeHash(secret) });
    const approved: any = await first.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['launch-agent'], workspace_ids: ['underwright'], repository_ids: [] }, 'test');
    nodes.push(approved.node_id);
    const issued: any = await first.exchangeNodeEnrollment(e.id, secret);
    const session: any = await first.startNodeSession(issued.token);
    const caps = await first.putNodeCapabilities(issued.token, session.session_id, 1, {
      protocol_version: 1,
      max_concurrency: 1,
      supported_operation_kinds: ['launch-agent'],
      features: ['launch-model-flag'],
      harnesses: [{ id: 'claude', installed: true, auth_status: 'ready', quota: { state: 'available' } }],
    });
    expect(caps.error).toBeUndefined();
    return { token: issued.token as string, session_id: session.session_id as string, node_id: approved.node_id as string };
  };
  try {
    const a = await enroll('dispatch-a');
    const b = await enroll('dispatch-b');
    const t: any = await first.createTask({
      title: 'gh-348 concurrent dispatch probe',
      estimate: 'M',
      ac_ids: ['ac-1'],
      spec_ref: 'https://github.com/underwright/underwright/issues/348',
    });
    const polls: any[] = await Promise.all([
      first.pollNodeJob(a.token, a.session_id, 0),
      second.pollNodeJob(b.token, b.session_id, 0),
    ]);
    expect(polls.every(p => p.id || p.empty)).toBe(true);
    const rows = await (first as any).nodeQuery(
      "SELECT id,target_node_id FROM jobs WHERE type='node' AND task_id=? AND dedupe_key LIKE 'dispatch:%' AND status IN ('queued','running')",
      [t.id],
    );
    expect(rows).toHaveLength(1);
    expect(new Set(polls.filter(p => p.id).map(p => p.id)).size).toBeLessThanOrEqual(1);
  } finally {
    for (const id of nodes) await first.revokeNode(id, 'test-cleanup');
    await first.close();
    await second.close();
    if (priorPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
    else process.env.UNDERWRIGHT_POLICY = priorPolicy;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

// gh-248: Postgres must persist the same capacity classification as SQLite —
// a rate-limit/quota result is quota_exhausted even when the executor reports
// the process exit as nonzero.
it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)('Postgres quota finish: result classification overrides generic executor outcome', async () => {
  const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL!;
  const store = await PgStore.connect(url);
  let nodeId: string | undefined;
  try {
    const secret = nodeSecret();
    const enrollment: any = await store.createNodeEnrollment({ version: 1, name: 'quota-outcome', platform: 'test', arch: 'test', device_secret_hash: nodeHash(secret) });
    const approved: any = await store.approveNodeEnrollment(enrollment.id, enrollment.code, { allowed_task_types: ['run-script'], workspace_ids: [] }, 'test');
    nodeId = approved.node_id;
    const issued: any = await store.exchangeNodeEnrollment(enrollment.id, secret);
    const session: any = await store.startNodeSession(issued.token);
    const queued: any = await store.submitNodeTask({ target_node_id: nodeId, node_spec: { version: 1, kind: 'run-script', payload: { argv: ['true'] } } });
    const leased: any = await store.pollNodeJob(issued.token, session.session_id, 0);
    expect(leased.id).toBe(queued.id);
    await store.finishNodeJob(issued.token, session.session_id, leased.id, leased.lease_token, 'failed',
      'Reached free model rate limit. Upgrade to Max for higher limits',
      { outcome_reason: 'exit_nonzero', exit_code: 1 });
    const row = (await (store as any).nodeQuery('SELECT outcome_reason FROM jobs WHERE id=?', [leased.id]))[0];
    expect(row.outcome_reason).toBe('quota_exhausted');
  } finally { if (nodeId) await store.revokeNode(nodeId, 'test-cleanup'); await store.close(); }
}, 30000);

// gh-470 parity: credential rotation issues a fresh 30-day token, revokes the
// old one atomically, and refuses non-approved/expired credentials.
it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)('Postgres credential rotation parity', async () => {
  const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL!;
  const store = await PgStore.connect(url);
  let nodeId: string | undefined;
  try {
    const secret = nodeSecret();
    const e: any = await store.createNodeEnrollment({ version: 1, name: 'rotate-parity', platform: 'test', arch: 'test', device_secret_hash: nodeHash(secret) });
    const approved: any = await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['run-script'], workspace_ids: [] }, 'test');
    nodeId = approved.node_id;
    const issued: any = await store.exchangeNodeEnrollment(e.id, secret);
    const rotated: any = await store.rotateNodeCredential(issued.token);
    expect(rotated.error).toBeUndefined();
    expect(rotated.token).toMatch(/^uw_node_/);
    expect(rotated.token).not.toBe(issued.token);
    expect(Date.parse(rotated.expires_at)).toBeGreaterThan(Date.now() + 29 * 86400 * 1000);
    expect((await store.authenticateNode(issued.token) as any).error).toBeTruthy();
    expect((await store.startNodeSession(rotated.token)).session_id).toBeTruthy();
    const audit = JSON.stringify(await store.auditLog(1000));
    expect(audit).toContain('credential_rotated');
    expect(audit).not.toContain(rotated.token);
    expect((await store.rotateNodeCredential('uw_node_' + '0'.repeat(64)) as any).error).toBeTruthy();
  } finally { if (nodeId) await store.revokeNode(nodeId, 'test-cleanup'); await store.close(); }
}, 30000);

// gh-669: lane cap parity — PgStore.matchForNode honors dispatch.lanes the
// same way SqliteStore.dispatchToNode does.
it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)('Postgres lane cap: max_inflight 1 holds a cluster sibling back (gh-669)', async () => {
  const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL!;
  const lane = `lane-${Date.now()}`;
  const dir = mkdtempSync(join(tmpdir(), 'uw-gh669-policy-'));
  const priorPolicy = process.env.UNDERWRIGHT_POLICY;
  const policyPath = join(dir, 'policy.json');
  writeFileSync(policyPath, JSON.stringify({
    dispatch: {
      enabled: true, default_workspace: 'underwright',
      workspaces: { 'underwright/underwright': 'underwright' }, harness_order: ['claude'],
      lanes: { [lane]: { max_inflight: 1 } },
    },
    model_routing: { enabled: false },
  }));
  process.env.UNDERWRIGHT_POLICY = policyPath;
  const store = await PgStore.connect(url);
  let nodeId = '';
  try {
    const secret = nodeSecret();
    const e: any = await store.createNodeEnrollment({ version: 1, name: 'lane-node', platform: 'test', arch: 'test', device_secret_hash: nodeHash(secret) });
    const approved: any = await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['launch-agent'], workspace_ids: ['underwright'], repository_ids: [] }, 'test');
    nodeId = approved.node_id;
    const issued: any = await store.exchangeNodeEnrollment(e.id, secret);
    const session: any = await store.startNodeSession(issued.token);
    await store.putNodeCapabilities(issued.token, session.session_id, 1, {
      protocol_version: 1, max_concurrency: 2, supported_operation_kinds: ['launch-agent'], features: ['launch-model-flag'],
      harnesses: [{ id: 'claude', installed: true, auth_status: 'ready', quota: { state: 'available' } }],
    });
    const mk = (title: string) => store.createTask({ title, estimate: 'M', ac_ids: ['ac-1'], priority: 0, cluster: lane,
      spec_ref: 'https://github.com/underwright/underwright/issues/669' });
    const a: any = await mk('lane a');
    const b: any = await mk('lane b');
    const j1: any = await store.pollNodeJob(issued.token, session.session_id, 0);
    const j2: any = await store.pollNodeJob(issued.token, session.session_id, 0, undefined, j1.id ? [j1.id] : []);
    const live = await (store as any).nodeQuery(
      "SELECT DISTINCT task_id FROM jobs WHERE task_id IN (?,?) AND status IN ('queued','running')", [a.id, b.id]);
    expect(live).toHaveLength(1);
    if (j2.empty) expect(j2.match?.skipped?.lane_cap ?? 0).toBeGreaterThanOrEqual(1);
    const rollup = (await store.board()).lanes.find((l: any) => l.cluster === lane);
    expect(rollup).toMatchObject({ total: 2, in_flight: 1, max_inflight: 1 });
  } finally {
    if (nodeId) await store.revokeNode(nodeId, 'test-cleanup');
    await store.close();
    if (priorPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
    else process.env.UNDERWRIGHT_POLICY = priorPolicy;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
