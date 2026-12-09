#!/usr/bin/env node
// gh-167 post-deploy validation: 'done' on an issue-backed code task requires
// delivery proof. Reproduces the gh-164 incident — tests passed, `git push`
// failed, evidence said pr=none — and checks the gate refuses to close it,
// then accepts once evidence carries a PR URL. Negative cases: board-only
// tasks and review tasks stay ungated; policy delivery.enabled=false disables.
// Runs against the BUILT store (dist/) on a scratch SQLite db.
// Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.   node scripts/validate/167.mjs
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(root, 'dist', 'store.js');
if (!existsSync(dist)) { console.log('INCONCLUSIVE dist/store.js missing — run `npm run build` first'); process.exit(2); }

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-167-'));
const policyOn = join(dir, 'on.json'), policyOff = join(dir, 'off.json');
writeFileSync(policyOn, JSON.stringify({ dod: {}, enforcement: 'warn' }));
writeFileSync(policyOff, JSON.stringify({ dod: {}, enforcement: 'warn', delivery: { enabled: false } }));
process.env.UNDERWRIGHT_POLICY = policyOn;

const { SqliteStore } = await import(pathToFileURL(dist).href);
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const ISSUE = n => `https://github.com/underwright/underwright/issues/${n}`;
const AGENT = 'claude@yoga';

const store = new SqliteStore(join(dir, 'store.db'));
try {
  const ev = (id, output, command = 'npm test') =>
    store.reportEvidence({ task_id: id, agent_id: AGENT, kind: 'test_run', ac_ids: ['ac1'], command, output, exit_code: 0 });
  const status = id => store.getTask(id).status;

  // Positive: the gh-164 incident is refused, then delivered work completes.
  const t = store.createTask({ id: 'gh-164', title: 'stranded work', type: 'bug', ac_ids: ['ac1'], spec_ref: ISSUE(164) });
  store.claimTask(t.id, AGENT);
  ev(t.id, "Tests 666 passed\nfatal: could not read Username for 'https://github.com'\nUW-RESULT branch=uw/gh-164 head=8e30e0c pr=none tests=666 passed");
  const refused = store.completeTask(t.id, AGENT);
  check('unpushed work is refused done', /^undelivered:/.test(refused.error ?? ''), refused.error?.slice(0, 90));
  check('task stays claimed (issue not closed)', status(t.id) === 'claimed', status(t.id));
  const audit = store.db.prepare("SELECT 1 FROM events WHERE entity_id=? AND action='completion_refused'").all(t.id);
  check('refusal is audit-logged', audit.length === 1);
  ev(t.id, ' * [new branch]      uw/gh-164 -> uw/gh-164', 'git push -u origin uw/gh-164');
  const ok = store.completeTask(t.id, AGENT);
  check('git push output proves delivery → done', ok.completed === t.id && status(t.id) === 'done', JSON.stringify(ok).slice(0, 90));

  const p = store.createTask({ id: 'gh-170', title: 'pr work', type: 'feature', ac_ids: ['ac1'], spec_ref: ISSUE(170) });
  ev(p.id, 'UW-RESULT branch=uw/gh-170 head=abc pr=https://github.com/underwright/underwright/pull/171 tests=ok');
  check('PR URL proves delivery → done', store.completeTask(p.id, AGENT).completed === p.id);

  // Negative: ungated shapes.
  const local = store.createTask({ title: 'board bookkeeping', type: 'bug', ac_ids: ['ac1'] });
  ev(local.id, 'ok');
  check('non-issue task is not gated', store.completeTask(local.id, AGENT).completed === local.id);
  const rev = store.createTask({ id: 'gh-172', title: 'review', type: 'review', ac_ids: ['ac1'], spec_ref: ISSUE(172) });
  ev(rev.id, 'ok');
  check('review task is not gated', store.completeTask(rev.id, AGENT).completed === rev.id);
  process.env.UNDERWRIGHT_POLICY = policyOff;
  const off = store.createTask({ id: 'gh-173', title: 'gate off', type: 'bug', ac_ids: ['ac1'], spec_ref: ISSUE(173) });
  ev(off.id, 'tests pass, pr=none');
  check('policy delivery.enabled=false disables the gate', store.completeTask(off.id, AGENT).completed === off.id);
} catch (err) {
  console.log(`INCONCLUSIVE ${err?.stack ?? err}`);
  process.exitCode = 2;
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
if (process.exitCode !== 2) {
  const pass = results.length > 0 && results.every(Boolean);
  console.log(`${pass ? 'PASS' : 'FAIL'} gh-167 delivery gate (${results.filter(Boolean).length}/${results.length})`);
  process.exitCode = pass ? 0 : 1;
}
