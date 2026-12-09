#!/usr/bin/env node
// gh-530 post-deploy validation: unclassifiable instant failures on a harness seat
// trigger quarantine after N consecutive identical failures.
// - positive: 3 consecutive instant `other` failures with same error → seat broken, skipped
// - negative: 1 instant `other` failure → seat not broken
// - negative: long-running (>60s) `other` failure → seat not broken
// Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   node scripts/validate/530.mjs            # run positive + negative cases
//   node scripts/validate/530.mjs --selftest # same; alias for CI wiring
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Import classifyFailure for debugging
const getClassifyFailure = async (store) => {
  try {
    const mod = await import(pathToFileURL(join(root, 'dist', 'provider-health.js')).href);
    return mod.classifyFailure;
  } catch (e) {
    return null;
  }
};

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(root, 'dist', 'store.js');
process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = '0'; // poll back-to-back

function preflight() {
  if (!existsSync(dist)) return 'dist/store.js missing — run `npm run build` first';
  return null;
}

const hash = s => createHash('sha256').update(s).digest('hex');
const READY_CAPS = {
  protocol_version: 1,
  max_concurrency: 4,
  supported_operation_kinds: ['launch-agent'],
  features: ['launch-model-flag'],
  harnesses: [{ id: 'claude', installed: true, auth_status: 'ready', quota: { state: 'available' } }],
};

async function enroll(store, name) {
  const secret = randomBytes(32).toString('hex');
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: 'linux', arch: 'x64' });
  await store.approveNodeEnrollment(e.id, e.code,
    { allowed_task_types: ['launch-agent'], workspace_ids: ['underwright'], repository_ids: [] }, 'validate');
  const node = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(node.token);
  await store.putNodeCapabilities(node.token, session.session_id, 1, READY_CAPS);
  return { node, session };
}

const getHarnessHealth = (store, nodeId, harness) =>
  store.db.prepare('SELECT state, other_strikes, last_error FROM harness_health WHERE node_id=? AND harness=?').get(nodeId, harness);

const getAllHarnessHealth = (store) =>
  store.db.prepare('SELECT node_id, harness, state, other_strikes, last_error FROM harness_health').all();

const getJob = (store, jobId) =>
  store.db.prepare('SELECT started_at, finished_at, status, result, outcome_reason FROM jobs WHERE id=?').get(jobId);

const statusOf = (store, taskId) =>
  store.db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId).status;

async function main() {
  const why = preflight();
  if (why) { console.log(`INCONCLUSIVE: ${why}`); return 2; }
  const dir = mkdtempSync(join(tmpdir(), 'uw-validate-530-'));
  // dispatch needs a policy file: enabled, one workspace, claude harness
  process.env.UNDERWRIGHT_POLICY = join(dir, 'policy.json');
  writeFileSync(process.env.UNDERWRIGHT_POLICY, JSON.stringify({
    dod: {}, enforcement: 'observe',
    dispatch: { enabled: true, default_workspace: 'underwright',
      workspaces: { 'underwright/underwright': 'underwright' }, harness_order: ['claude'] },
    dispatcher: { enabled: false, idle_minutes: 60 },
  }));
  let SqliteStore;
  try { ({ SqliteStore } = await import(pathToFileURL(dist).href)); }
  catch (e) { console.log(`INCONCLUSIVE: cannot load store: ${e.message}`); return 2; }
  const results = [];
  const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${detail}`}`); };
  const store = new SqliteStore(join(dir, 'store.db'));
  try {
    const { node, session } = await enroll(store, 'validate-530');
    const poll = () => store.pollNodeJob(node.token, session.session_id, 0);
    const mkTask = () => store.createTask({ title: 'v530', estimate: 'M', ac_ids: ['ac-1'],
      spec_ref: 'https://github.com/underwright/underwright/issues/530' });

    // --- positive: 3 instant identical `other` failures quarantine the seat ----
    const sameLongError = 'Prompt turn ended with reason: failed';
    const startTime = new Date();
    const times = [0, 60000, 120000];

    for (let i = 0; i < 3; i++) {
      const t = await mkTask();
      const j = await poll();
      const nodeId = j.target_node_id;
      check(`case 1.${i+1}: task ${i+1} dispatched to node`, j.task_id === t.id, JSON.stringify(j).slice(0, 200));

      const start = new Date(startTime.getTime() + times[i] - 5000).toISOString();
      const end = new Date(startTime.getTime() + times[i]).toISOString();
      store.db.prepare('UPDATE jobs SET started_at=?, finished_at=? WHERE id=?').run(start, end, j.id);
      await store.finishNodeJob(node.token, session.session_id, j.id, j.lease_token, 'failed', sameLongError);

      const h = getHarnessHealth(store, nodeId, 'claude');
      const expectedStrikes = i + 1;
      check(`case 1.${i+1}: other_strikes incremented to ${expectedStrikes}`, h?.other_strikes === expectedStrikes, JSON.stringify(h));

      if (expectedStrikes < 3) {
        check(`case 1.${i+1}: seat not broken yet`, h?.state !== 'broken', JSON.stringify(h));
      } else {
        check(`case 1.${i+1}: seat marked broken after 3 identical failures`, h?.state === 'broken', JSON.stringify(h));
        const jSkipped = await poll();
        check('case 1.4: broken seat skipped in dispatch', jSkipped?.empty === true || jSkipped?.status_code === 204, JSON.stringify(jSkipped).slice(0, 200));
      }
    }

    // --- negative: single instant `other` failure does not quarantine ----------
    const { node: node2, session: session2 } = await enroll(store, 'validate-530-neg1');
    const poll2 = () => store.pollNodeJob(node2.token, session2.session_id, 0);

    const t2 = await mkTask();
    const j2 = await poll2();
    check('case 2: task dispatched to second node', j2.task_id === t2.id, JSON.stringify(j2).slice(0, 200));

    const start2 = new Date(startTime.getTime() + 180000 - 5000).toISOString();
    store.db.prepare('UPDATE jobs SET started_at=?, finished_at=? WHERE id=?')
      .run(start2, new Date(startTime.getTime() + 180000).toISOString(), j2.id);
    await store.finishNodeJob(node2.token, session2.session_id, j2.id, j2.lease_token, 'failed', 'some error');

    const h2 = getHarnessHealth(store, node2.id, 'claude');
    check('case 2: single instant `other` failure does not quarantine', h2?.state !== 'broken', JSON.stringify(h2));

    // --- negative: long-running `other` failure never quarantines --------
    const { node: node3, session: session3 } = await enroll(store, 'validate-530-neg2');
    const poll3 = () => store.pollNodeJob(node3.token, session3.session_id, 0);

    const t3 = await mkTask();
    const j3 = await poll3();
    check('case 3: task dispatched to third node', j3.task_id === t3.id, JSON.stringify(j3).slice(0, 200));

    const start3 = new Date(startTime.getTime() + 240000).toISOString();
    const end3 = new Date(startTime.getTime() + 240000 + 90000).toISOString(); // 90 seconds runtime
    store.db.prepare('UPDATE jobs SET started_at=?, finished_at=? WHERE id=?')
      .run(start3, end3, j3.id);
    await store.finishNodeJob(node3.token, session3.session_id, j3.id, j3.lease_token, 'failed', 'long running error');

    const h3 = getHarnessHealth(store, node3.id, 'claude');
    check('case 3: long-running (>60s) `other` failure does not update harness_health', h3 === undefined, JSON.stringify(h3));

  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.UNDERWRIGHT_POLICY;
  }
  const failed = results.filter(r => !r).length;
  console.log(`${results.length - failed}/${results.length} checks passed`);
  return failed ? 1 : 0;
}

process.exit(await main());
