#!/usr/bin/env node
// gh-544 post-deploy validation: with automerge off, a green + independently
// reviewed PR halts at the awaiting-acceptance stage (label, artifact, audit
// event, human message) and NO merge is issued; an explicit accept merges and
// is audit-logged `accepted` with the actor. With automerge on, the stage is
// bypassed. Runs against the BUILT code (dist/) on a scratch SQLite db with a
// fake gh runner. Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   node scripts/validate/544.mjs
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const distStore = join(root, 'dist', 'store.js');
const distGh = join(root, 'dist', 'github.js');
if (!existsSync(distStore) || !existsSync(distGh)) {
  console.log('INCONCLUSIVE: dist/ missing — run `npm run build` first');
  process.exit(2);
}
const { SqliteStore } = await import(pathToFileURL(distStore).href);
const { syncPRs, acceptPR, AWAITING_ACCEPTANCE } = await import(pathToFileURL(distGh).href);

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-544-'));
const fails = [];
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fails.push(msg); };

const green = { statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] };
const pr = n => ({ number: n, title: `PR ${n}`, body: 'uw:gh-9001', url: `https://github.com/org/repo/pull/${n}`,
  state: 'OPEN', labels: [], headRefName: 'feat/gh-9001', headRefOid: 'abc123' });
function fake(prs) {
  const cmds = [];
  const runner = cmd => {
    cmds.push(cmd);
    if (cmd.startsWith('pr list')) return prs;
    if (cmd.startsWith('pr view')) return green;
    return '';
  };
  return { runner, cmds };
}
const merges = cmds => cmds.filter(c => c.startsWith('pr merge'));

async function scenario(name, policy) {
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(policy));
  process.env.UNDERWRIGHT_POLICY = join(dir, `${name}.json`);
  const store = new SqliteStore(join(dir, `${name}.db`));
  store.createTask({ id: 'gh-9001', title: 'validate 544' });
  store.claimTask('gh-9001', 'impl@x');
  store.reportEvidence({ task_id: 'gh-9001', agent_id: 'impl@x', kind: 'test_run', command: 'npm test', exit_code: 0 });
  store.reportEvidence({ task_id: 'gh-9001', agent_id: 'reviewer@y', kind: 'review', output: 'PASS', exit_code: 0 });
  return store;
}

try {
  // Negative + stage: automerge unset.
  let store = await scenario('off', {});
  let f = fake([pr(1)]);
  let res = await syncPRs(store, 'org/repo', 'pr-sync', { runner: f.runner });
  check(res.awaiting_acceptance.length === 1, 'automerge unset: green+reviewed PR enters awaiting_acceptance');
  check(merges(f.cmds).length === 0, `automerge unset: zero gh pr merge invocations (saw ${merges(f.cmds).length})`);
  check(f.cmds.some(c => c.includes(`--add-label ${AWAITING_ACCEPTANCE}`)), 'awaiting-acceptance label applied to PR');
  check(store.auditLog(100).some(e => e.entity_id === 'gh-9001' && e.action === 'awaiting_acceptance'), 'awaiting_acceptance audit event');
  check(store.inbox('human').some(m => /awaiting acceptance/.test(m.body)), 'operator (human) notified');
  check(store.getTask('gh-9001').status !== 'done', 'task not closed while awaiting acceptance');
  f = fake([pr(1)]);
  await syncPRs(store, 'org/repo', 'pr-sync', { runner: f.runner });
  check(merges(f.cmds).length === 0, 'second sync without accept: still zero merges');

  // Accept action.
  f = fake([]);
  res = await acceptPR(store, 'org/repo', 'gh-9001', { actor: 'operator', runner: f.runner });
  check(res.merged === true && merges(f.cmds).length === 1, 'explicit accept issues exactly one merge');
  const acc = store.auditLog(100).find(e => e.entity_id === 'gh-9001' && e.action === 'accepted');
  check(acc?.actor === 'operator', 'accepted audit event carries the actor');
  check(store.getTask('gh-9001').status === 'done', 'task done after accept');
  store.close();

  // automerge true: stage bypassed.
  store = await scenario('on', { automerge: { 'org/repo': true } });
  f = fake([pr(2)]);
  res = await syncPRs(store, 'org/repo', 'pr-sync', { runner: f.runner });
  check(res.merged.length === 1 && res.awaiting_acceptance.length === 0, 'automerge true: merges without the stage');
  check(!f.cmds.some(c => c.includes(AWAITING_ACCEPTANCE)), 'automerge true: no acceptance label');
  store.close();
} catch (e) {
  console.log(`INCONCLUSIVE: ${e?.stack ?? e}`);
  rmSync(dir, { recursive: true, force: true });
  process.exit(2);
}
rmSync(dir, { recursive: true, force: true });
console.log(fails.length ? `FAIL (${fails.length})` : 'PASS');
process.exit(fails.length ? 1 : 0);
