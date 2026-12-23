#!/usr/bin/env node
// gh-527 post-deploy validation: a dispatch job that finishes 'done' with no
// board close-out gets exactly one re-dispatch — the worker's output is pinned
// on the task as a 'draft-evidence' note — and a second silent finish blocks.
// A worker that already escalated via a kind=blocked artifact still blocks
// immediately (no quota-burning grace for a real judgment call).
// Runs against the BUILT store (dist/) on a scratch SQLite db, so it validates
// exactly what ships. Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   node scripts/validate/527.mjs            # run positive + negative cases
//   node scripts/validate/527.mjs --selftest # same; alias for CI wiring
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

async function enroll(store) {
  const secret = randomBytes(32).toString('hex');
  const e = await store.createNodeEnrollment({ version: 1, name: 'validate-527', device_secret_hash: hash(secret), platform: 'linux', arch: 'x64' });
  await store.approveNodeEnrollment(e.id, e.code,
    { allowed_task_types: ['launch-agent'], workspace_ids: ['underwright'], repository_ids: [] }, 'validate');
  const node = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(node.token);
  await store.putNodeCapabilities(node.token, session.session_id, 1, READY_CAPS);
  return { node, session };
}

const backdate = (store, jobId, minutes) =>
  store.db.prepare('UPDATE jobs SET finished_at=? WHERE id=?')
    .run(new Date(Date.now() - minutes * 60_000).toISOString(), jobId);
const statusOf = (store, taskId) =>
  store.db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId).status;
const draft = (store, taskId) =>
  store.db.prepare("SELECT content FROM artifacts WHERE task_id=? AND kind='note' AND title='draft-evidence'").get(taskId);

async function main() {
  const why = preflight();
  if (why) { console.log(`INCONCLUSIVE: ${why}`); return 2; }
  const dir = mkdtempSync(join(tmpdir(), 'uw-validate-527-'));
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
    const { node, session } = await enroll(store);
    const poll = () => store.pollNodeJob(node.token, session.session_id, 0);
    const finish = (j, result) =>
      store.finishNodeJob(node.token, session.session_id, j.id, j.lease_token, 'done', result);
    const mkTask = () => store.createTask({ title: 'v527', estimate: 'M', ac_ids: ['ac-1'],
      spec_ref: 'https://github.com/underwright/underwright/issues/527' });

    // --- positive: first silent finish → open + draft-evidence, re-dispatch --
    const t1 = await mkTask();
    const j1 = await poll();
    check('case 1: task dispatched to node', j1.task_id === t1.id, JSON.stringify(j1).slice(0, 200));
    await finish(j1, 'exited clean, never called report_evidence');
    check('case 1: first silent finish leaves task open (grace)', statusOf(store, t1.id) === 'open', statusOf(store, t1.id));
    const d1 = draft(store, t1.id);
    check('case 1: draft-evidence note pinned with worker output',
      !!d1 && d1.content.includes('never called report_evidence'), JSON.stringify(d1).slice(0, 120));
    backdate(store, j1.id, 10);
    const j1b = await poll();
    check('case 1: task re-dispatches after the finished-job window', j1b.task_id === t1.id, JSON.stringify(j1b).slice(0, 200));

    // --- negative-guard: a second silent finish still blocks -----------------
    await finish(j1b, 'silent again');
    check('case 2: second silent finish blocks the task', statusOf(store, t1.id) === 'blocked', statusOf(store, t1.id));
    backdate(store, j1b.id, 10);
    const after = await poll();
    check('case 2: blocked task stays out of the dispatch pool', after.empty === true || after.task_id !== t1.id,
      JSON.stringify(after).slice(0, 200));

    // --- negative: explicit blocked artifact gets no grace -------------------
    const t2 = await mkTask();
    const j2 = await poll();
    check('case 3: second task dispatched', j2.task_id === t2.id, JSON.stringify(j2).slice(0, 200));
    if (j2.task_id === t2.id) {
      store.claimTask(t2.id, j2.agent_id);
      store.postArtifact({ task_id: t2.id, agent_id: j2.agent_id, kind: 'blocked', content: 'needs-stronger-model' });
      store.releaseTask(t2.id, j2.agent_id, true);
      await finish(j2, 'blocked');
      check('case 3: real escalation still blocks immediately (no grace)', statusOf(store, t2.id) === 'blocked', statusOf(store, t2.id));
    }

    // --- positive: delivered work still goes to in_review --------------------
    const t3 = await mkTask();
    const j3 = await poll();
    store.reportEvidence({ task_id: t3.id, agent_id: j3.agent_id, kind: 'test_run', output: 'ok', ac_ids: ['ac-1'] });
    await finish(j3, 'delivered');
    check('case 4: delivered work still parks in_review', statusOf(store, t3.id) === 'in_review', statusOf(store, t3.id));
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
