#!/usr/bin/env node
// gh-727 validation: PR sync / automerge / close-gate survive an old `gh`
// (e.g. 2.4.0) that rejects `--json headRefOid`, resolve the exact PR head
// through a supported fallback, and fail closed when no trustworthy head
// exists. Runs against the BUILT code (dist/) on scratch SQLite stores with
// injected fake gh runners — no network, auth, or GitHub writes.
//
// Requirements: Node 18+, `npm run build` first. No fixtures beyond a temp dir
// (created and removed here).
//
// Cases:
//   fixture  old-gh runner reproduces the original `Unknown JSON field` failure
//   +  old gh: sync completes, head resolved via API, exact-head review merges
//   +  old gh: close-gate lists PRs without a headRefOid error
//   -  old gh, no resolvable head: no merge, explicit error + audit (fail closed)
//   -  old gh, API returns a different head: review at old sha does NOT merge
//   -  autoMergePR direct, unresolvable head: reason=head_sha_unresolved
//   +  control: new gh keeps the single bulk query, no extra head lookups
//
// Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   npm run build && node scripts/validate/727.mjs
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
for (const f of ['store.js', 'github.js', 'close-gate.js']) {
  if (!existsSync(join(root, 'dist', f))) {
    console.log(`INCONCLUSIVE: dist/${f} missing — run \`npm run build\` first`);
    process.exit(2);
}
}
const { SqliteStore } = await import(pathToFileURL(join(root, 'dist', 'store.js')).href);
const { syncPRs, autoMergePR } = await import(pathToFileURL(join(root, 'dist', 'github.js')).href);
const { closeEligibility } = await import(pathToFileURL(join(root, 'dist', 'close-gate.js')).href);

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

const REPO = 'org/repo';
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const policy = { automerge: { [REPO]: true } };
const green = { statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] };

const pr = (n, over = {}) => ({
  number: n, title: `PR ${n}`, body: 'uw:gh-9001', url: `https://github.com/${REPO}/pull/${n}`,
  state: 'OPEN', labels: [], headRefName: 'feat/gh-9001', baseRefName: 'main', mergedAt: null, ...over,
});

/** Fake gh. `oldGh` rejects any `--json` list containing headRefOid exactly as
 *  gh 2.4.0 does (execSync error message shape). */
function fakeGh({ oldGh, prs, apiHead = HEAD, commitsHead = HEAD }) {
  const cmds = [];
  const runner = (cmd) => {
    cmds.push(cmd);
    const json = cmd.match(/--json (\S+)/)?.[1]?.split(',') ?? [];
    if (oldGh && json.includes('headRefOid')) {
      throw new Error(`Command failed: gh ${cmd}\nUnknown JSON field: "headRefOid"`);
    }
    if (cmd.startsWith('pr list')) {
      return prs.map((p) => (oldGh ? p : { ...p, headRefOid: p.headRefOid ?? HEAD }));
    }
    if (cmd.startsWith(`api repos/${REPO}/pulls/`)) {
      if (apiHead === null) throw new Error('Command failed: gh api\nHTTP 502');
      return `${apiHead}\n`;
    }
    if (/^pr view \d+ .*--json commits$/.test(cmd)) {
      if (commitsHead === null) throw new Error('Command failed: gh pr view\nHTTP 502');
      return { commits: [{ oid: OTHER.replace(/b/g, 'c') }, { oid: commitsHead }] };
    }
    if (/^pr view \d+ .*--json statusCheckRollup$/.test(cmd)) return green;
    if (/^pr view \d+ .*--json headRefOid$/.test(cmd)) return { headRefOid: HEAD };
    if (cmd.startsWith('pr merge') || cmd.startsWith('pr comment')) return '';
    if (cmd.includes('/timeline')) return [];
    if (cmd.startsWith(`api repos/${REPO} --jq .default_branch`)) return 'main';
    if (cmd.startsWith(`api repos/${REPO}/compare/`)) return 'ahead';
    return '';
  };
  return { runner, cmds };
}

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-727-'));
let n = 0;
function store(reviewSha = HEAD) {
  const s = new SqliteStore(join(dir, `s${n++}.db`));
  s.createTask({ id: 'gh-9001', title: 'validate 727' });
  s.claimTask('gh-9001', 'impl@x');
  s.reportEvidence({ task_id: 'gh-9001', agent_id: 'impl@x', kind: 'test_run', command: 'npm test', exit_code: 0 });
  s.reportEvidence({ task_id: 'gh-9001', agent_id: 'reviewer@y', kind: 'review', output: `head_sha: ${reviewSha}\nPASS`, exit_code: 0 });
  return s;
}
// A case that throws (e.g. the unpatched sync pass dying on headRefOid) is a
// FAIL of that case, not an inconclusive run.
const step = async (fn) => {
  try { await fn(); } catch (e) { check('case threw', false, String(e?.message ?? e).split('\n').pop()); }
};
const audit = (s, action) => s.auditLog(500).filter((e) => e.action === action);

try {
  // Fixture fidelity: the old-gh runner rejects the pre-fix bulk command.
  await step(async () => {
    const f = fakeGh({ oldGh: true, prs: [pr(1)] });
    let msg = '';
    try {
      f.runner(`pr list --repo ${REPO} --state all --limit 1000 --json number,title,body,url,state,labels,headRefName,headRefOid,baseRefName,mergedAt`);
    } catch (e) { msg = e.message; }
    check('fixture: old-gh runner rejects the pre-fix headRefOid list', /Unknown JSON field: "headRefOid"/.test(msg), msg.split('\n').pop());
  });

  // + old gh: sync completes and merges at the exact head resolved via API.
  await step(async () => {
    const s = store(HEAD);
    const f = fakeGh({ oldGh: true, prs: [pr(1)] });
    let res, err = '';
    try { res = await syncPRs(s, REPO, 'pr-sync', { runner: f.runner, policy }); } catch (e) { err = e.message; }
    check('old gh: syncPRs does not fail the pass', !!res && !err, err.split('\n').pop());
    check('old gh: no per-PR errors', res?.errors?.length === 0, JSON.stringify(res?.errors));
    const fb = res?.head_sha_fallback?.[0];
    check('old gh: head resolved through supported fallback', fb?.sha === HEAD && fb?.source === 'api-pulls-head', JSON.stringify(res?.head_sha_fallback));
    check('old gh: retried list without headRefOid', f.cmds.some((c) => c.startsWith('pr list') && !c.includes('headRefOid')));
    check('old gh: exact-head review satisfied the gate → merged', res?.merged?.length === 1 && f.cmds.some((c) => c.startsWith('pr merge 1 ')), JSON.stringify(res?.merged));
    s.close();
  });

  // + old gh: close-gate inventory has no headRefOid errors.
  await step(async () => {
    const f = fakeGh({
      oldGh: true,
      prs: [pr(5, { state: 'MERGED', headRefName: 'fix/42', mergedAt: '2026-12-01T00:00:00Z', mergeCommit: { oid: HEAD } })],
    });
    const v = await closeEligibility(REPO, 42, 'main', f.runner);
    check('old gh: close-gate lists PRs without Unknown JSON field errors', !v.errors.some((e) => /headRefOid/.test(e)), JSON.stringify(v.errors));
    check('old gh: close-gate still proves merged delivery', v.eligible === true && v.reason === 'merged_on_base', v.reason);
  });

  // - old gh, no trustworthy head anywhere: fail closed, visibly.
  await step(async () => {
    const s = store(HEAD);
    const f = fakeGh({ oldGh: true, prs: [pr(2)], apiHead: null, commitsHead: null });
    const res = await syncPRs(s, REPO, 'pr-sync', { runner: f.runner, policy });
    check('unresolved head: no merge issued', !f.cmds.some((c) => c.startsWith('pr merge')) && res.merged.length === 0);
    check('unresolved head: explicit sync error recorded', res.errors.some((e) => /head sha unresolved/.test(e.error)), JSON.stringify(res.errors));
    check('unresolved head: pr_head_unresolved audit event', audit(s, 'pr_head_unresolved').length === 1);
    check('unresolved head: no review spawned against an unknown head', res.reviews_requested.length === 0);
    s.close();
  });

  // - old gh, fallback reports a different head: old-sha review must not merge.
  await step(async () => {
    const s = store(HEAD);
    const f = fakeGh({ oldGh: true, prs: [pr(3)], apiHead: OTHER });
    const res = await syncPRs(s, REPO, 'pr-sync', { runner: f.runner, policy });
    check('moved head: review of the old sha does not merge', res.merged.length === 0 && !f.cmds.some((c) => c.startsWith('pr merge')));
    check('moved head: fresh review requested at the new head', res.reviews_requested.length === 1 &&
      audit(s, 'review_spawned').some((e) => JSON.stringify(e).includes(OTHER)));
    s.close();
  });

  // - autoMergePR direct with old gh and unresolvable head.
  await step(async () => {
    const s = store(HEAD);
    s.linkTask('gh-9001', `https://github.com/${REPO}/pull/4`);
    const f = fakeGh({ oldGh: true, prs: [], apiHead: 'not-a-sha', commitsHead: null });
    const r = await autoMergePR(s, REPO, 'gh-9001', { runner: f.runner, policy, actor: 'automerge-bot' });
    check('autoMergePR: unresolvable head fails closed', r.merged === false && r.reason === 'head_sha_unresolved', r.reason);
    check('autoMergePR: automerge_head_unresolved audit event', audit(s, 'automerge_head_unresolved').length === 1);
    s.close();
  });

  // + control: new gh — single bulk query, no fallback lookups.
  await step(async () => {
    const s = store(HEAD);
    const f = fakeGh({ oldGh: false, prs: [pr(6)] });
    const res = await syncPRs(s, REPO, 'pr-sync', { runner: f.runner, policy });
    const lists = f.cmds.filter((c) => c.startsWith('pr list'));
    check('new gh: exactly one pr list call, with headRefOid', lists.length === 1 && lists[0].includes('headRefOid'), JSON.stringify(lists));
    check('new gh: no fallback head lookups', !f.cmds.some((c) => c.startsWith(`api repos/${REPO}/pulls/`) || c.endsWith('--json commits')) && res.head_sha_fallback.length === 0);
    check('new gh: merged at the listed head', res.merged.length === 1);
    s.close();
  });
} catch (e) {
  console.log(`INCONCLUSIVE: ${e?.stack ?? e}`);
  rmSync(dir, { recursive: true, force: true });
  process.exit(2);
}
rmSync(dir, { recursive: true, force: true });
console.log(failures ? `FAIL (${failures})` : 'PASS');
process.exit(failures ? 1 : 0);
