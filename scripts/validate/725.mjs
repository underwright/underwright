#!/usr/bin/env node
// gh-725 validation: issue close/label writes require merged-on-base delivery.
// Runs against the BUILT code (dist/) on scratch SQLite stores with injected
// fake gh runners — no network, auth, or real GitHub writes. Positive fixtures
// prove default close-once and covasant/Aura label-only/comment-once behavior;
// negative fixtures reproduce the #8908/#7866/#8925 incident shapes plus wrong
// base/unreachable and closed-unmerged completion attempts.
// Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   npm run build && node scripts/validate/725.mjs
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const need = ['store.js', 'github.js', 'close-gate.js'];
for (const f of need) {
  if (!existsSync(join(root, 'dist', f))) {
    console.log(`INCONCLUSIVE: dist/${f} missing — run \`npm run build\` first`);
    process.exit(2);
  }
}
const { SqliteStore } = await import(pathToFileURL(join(root, 'dist', 'store.js')).href);
const { syncIssues, syncPRs, linkPR } = await import(pathToFileURL(join(root, 'dist', 'github.js')).href);
const { closeEligibility } = await import(pathToFileURL(join(root, 'dist', 'close-gate.js')).href);

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

const SHA = '8969abcdef0123456789abcdef0123456789abcd';
const pr = (n, over = {}) => ({
  number: n,
  title: `pr ${n}`,
  body: '',
  url: `https://github.com/covasant/Aura/pull/${n}`,
  state: 'OPEN',
  labels: [],
  headRefName: `fix/${n}`,
  headRefOid: 'abc1234',
  baseRefName: 'develop',
  mergedAt: null,
  mergeCommit: null,
  ...over,
});
const issue = (n, repo = 'covasant/Aura', labels = []) => ({
  number: n,
  title: `issue ${n}`,
  body: '',
  state: 'OPEN',
  url: `https://github.com/${repo}/issues/${n}`,
  labels: labels.map((name) => ({ name })),
});

function fake(opts = {}) {
  const repo = opts.repo ?? 'covasant/Aura';
  const calls = [];
  const runner = (cmd, input) => {
    calls.push({ cmd, input });
    if (cmd.startsWith('issue list') && cmd.includes('--state open')) return opts.openIssues ?? [];
    if (cmd.startsWith('issue list') && cmd.includes('--state closed')) return opts.closedIssues ?? [];
    if (cmd.startsWith('pr list') && cmd.includes('--search')) return opts.searchPrs ?? opts.prs ?? [];
    if (cmd.startsWith('pr list')) return opts.prs ?? [];
    if (cmd.includes('/issues/') && cmd.includes('/timeline')) return opts.timeline ?? [];
    if (cmd.startsWith(`api repos/${repo}/compare/`)) return opts.compareStatus ?? 'ahead';
    if (cmd === `api repos/${repo} --jq .default_branch`) return opts.defaultBranch ?? (repo === 'covasant/Aura' ? 'develop' : 'main');
    const view = cmd.match(/^pr view (\d+) /);
    if (view) return opts.prDetails?.[Number(view[1])] ?? opts.prs?.find((p) => p.number === Number(view[1]));
    if (/^issue (edit|comment|close) /.test(cmd)) return '';
    throw new Error(`unexpected gh command: ${cmd}`);
  };
  return { runner, calls };
}

const auraPolicy = {
  dod: {}, enforcement: 'observe',
  github_sync: {
    enabled: true,
    repos: ['covasant/Aura'],
    issue_close: { 'covasant/Aura': { mode: 'label_only', label: 'pending-deploy', base: 'develop' } },
  },
};

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-725-'));
let seq = 0;
async function doneStore(id, specRef) {
  const store = new SqliteStore(join(dir, `case-${seq++}.db`));
  await store.createTask({ id, title: `validate ${id}`, spec_ref: specRef });
  await store.setTaskStatus(id, 'done', 'validate');
  return store;
}
const count = (calls, prefix) => calls.filter((c) => c.cmd.startsWith(prefix)).length;
const dataHas = (e, s) => JSON.stringify(e.data ?? '').includes(s);
const auditHas = (store, action, reason) => store.auditLog(300).some((e) => e.action === action && dataHas(e, reason));

async function main() {
  try {
    // POS1 — default mode: merged fixing PR reachable from its base closes once.
    {
      const repo = 'org/repo';
      const store = await doneStore('gh-50', `https://github.com/${repo}/issues/50`);
      const merged = {
        ...pr(51, {
          state: 'MERGED', mergedAt: '2026-12-18T17:06:00Z', mergeCommit: { oid: SHA },
          title: 'fix(#50): default close', body: '', baseRefName: 'main',
        }),
        url: `https://github.com/${repo}/pull/51`,
      };
      const f = fake({ repo, openIssues: [issue(50, repo)], prs: [merged], compareStatus: 'identical' });
      const res = await syncIssues(store, repo, 'validate-sync', { runner: f.runner });
      check('POS default merged-on-base closes the issue', res.closed_issues.join(',') === '50', JSON.stringify(res.closed_issues));
      check('POS default close command carries evidence + signature', count(f.calls, 'issue close 50 ') === 1 && f.calls.find((c) => c.cmd.startsWith('issue close 50 '))?.cmd.includes('Completed via underwright evidence gate.') && f.calls.find((c) => c.cmd.startsWith('issue close 50 '))?.cmd.includes('— validate-sync'));
      await syncIssues(store, repo, 'validate-sync', { runner: f.runner });
      check('POS default close is idempotent while GitHub still reads OPEN', count(f.calls, 'issue close 50 ') === 1, `closes=${count(f.calls, 'issue close 50 ')}`);
      check('POS compare verified exact merge SHA against base', f.calls.some((c) => c.cmd.includes(`compare/${SHA}...main`)));
      check('POS audit records merged_on_base', auditHas(store, 'close_gate', 'merged_on_base'));
      store.close();
    }

    // POS2 — covasant/Aura label-only: one label + one signed comment, zero closes, repeat-safe.
    {
      const store = await doneStore('gh-8925', 'https://github.com/covasant/Aura/issues/8925');
      const merged = pr(8969, {
        state: 'MERGED', mergedAt: '2026-12-18T17:06:00Z', mergeCommit: { oid: SHA },
        title: 'fix(#8925): orphan tables', headRefName: 'fix/8925-orphan-cannot-confirm', body: '',
      });
      const f = fake({ openIssues: [issue(8925)], prs: [merged], compareStatus: 'ahead' });
      const res = await syncIssues(store, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check('POS Aura label-only does not close', res.closed_issues.length === 0 && count(f.calls, 'issue close') === 0, JSON.stringify(res.closed_issues));
      check('POS Aura adds pending-deploy exactly once', count(f.calls, 'issue edit 8925 --repo covasant/Aura --add-label pending-deploy') === 1);
      const comments = f.calls.filter((c) => c.cmd.startsWith('issue comment 8925 '));
      check('POS Aura posts one marker comment with PR + merge SHA + open-pending-validation', comments.length === 1 && comments[0].input.includes('<!-- underwright:merged-fix -->') && comments[0].input.includes('#8969') && comments[0].input.includes(SHA) && comments[0].input.includes('left OPEN pending deployed validation') && comments[0].input.includes('— validate-sync'));
      const discoveryBeforeRepeat = f.calls.filter((c) => c.cmd.startsWith('pr list') || c.cmd.includes('/timeline')).length;
      await syncIssues(store, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check('POS Aura repeated sync does not duplicate label/comment', count(f.calls, 'issue edit') === 1 && count(f.calls, 'issue comment') === 1, `edits=${count(f.calls, 'issue edit')} comments=${count(f.calls, 'issue comment')}`);
      const discoveryAfterRepeat = f.calls.filter((c) => c.cmd.startsWith('pr list') || c.cmd.includes('/timeline')).length;
      check('POS Aura completed handoff short-circuits repeated PR/timeline discovery', discoveryAfterRepeat === discoveryBeforeRepeat, `before=${discoveryBeforeRepeat} after=${discoveryAfterRepeat}`);
      check('POS label_only_action audit records merged_on_base', auditHas(store, 'label_only_action', 'merged_on_base'));
      store.close();
    }

    // POS2c — GitHub repository slugs are case-insensitive: invoking sync as
    // covasant/aura must still use the covasant/Aura label-only override.
    {
      const repo = 'covasant/aura';
      const store = await doneStore('gh-8925', `https://github.com/${repo}/issues/8925`);
      const merged = {
        ...pr(8969, {
          state: 'MERGED', mergedAt: '2026-12-18T17:06:00Z', mergeCommit: { oid: SHA },
          title: 'fix(#8925): orphan tables', headRefName: 'fix/8925-orphan-cannot-confirm', body: '',
        }),
        url: `https://github.com/${repo}/pull/8969`,
      };
      const f = fake({ repo, openIssues: [issue(8925, repo)], prs: [merged], compareStatus: 'ahead' });
      await syncIssues(store, repo, 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check('POS lowercase covasant/aura keeps label-only policy', count(f.calls, 'issue close') === 0 && count(f.calls, 'issue edit 8925 --repo covasant/aura --add-label pending-deploy') === 1 && count(f.calls, 'issue comment 8925 ') === 1, `closes=${count(f.calls, 'issue close')} edits=${count(f.calls, 'issue edit')} comments=${count(f.calls, 'issue comment')}`);
      store.close();
    }

    // POS2b — convergence: either half of the label/comment handoff may already
    // exist externally; sync fills only the missing half and does not duplicate
    // the half already present.
    for (const preset of ['label', 'comment']) {
      const store = await doneStore('gh-8925', 'https://github.com/covasant/Aura/issues/8925');
      const merged = pr(8969, {
        state: 'MERGED', mergedAt: '2026-12-18T17:06:00Z', mergeCommit: { oid: SHA },
        title: 'fix(#8925): orphan tables', headRefName: 'fix/8925-orphan-cannot-confirm', body: '',
      });
      const f = fake({
        openIssues: [issue(8925, 'covasant/Aura', preset === 'label' ? ['pending-deploy'] : [])],
        prs: [merged],
        timeline: preset === 'comment' ? [{ event: 'commented', body: '<!-- underwright:merged-fix -->\npreexisting evidence' }] : [],
      });
      await syncIssues(store, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check(`POS convergence with preexisting ${preset} fills only the missing half`,
        count(f.calls, 'issue close') === 0 &&
        count(f.calls, 'issue edit') === (preset === 'label' ? 0 : 1) &&
        count(f.calls, 'issue comment') === (preset === 'comment' ? 0 : 1),
        `edits=${count(f.calls, 'issue edit')} comments=${count(f.calls, 'issue comment')}`);
      check(`POS convergence with preexisting ${preset} records the same action artifact`,
        store.listArtifacts('gh-8925').some((a) => a.title === 'close_gate_action' && String(a.content).includes(SHA)));
      store.close();
    }

    // NEG1 — #8908 incident shape: task done, issue open, only PR #8917 open.
    {
      const store = await doneStore('gh-8908', 'https://github.com/covasant/Aura/issues/8908');
      const open = pr(8917, { state: 'OPEN', title: 'fix(#8908): run lakebase sql', body: 'Addresses #8908' });
      const f = fake({ openIssues: [issue(8908)], prs: [open] });
      const res = await syncIssues(store, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check('NEG #8908 open PR produces zero closes/labels/comments', count(f.calls, 'issue close') === 0 && count(f.calls, 'issue edit') === 0 && count(f.calls, 'issue comment') === 0);
      check('NEG #8908 audit refusal reason is pr_open', res.close_refusals.some((x) => x.issue === 8908) && auditHas(store, 'close_refused', 'pr_open'));
      store.close();
    }

    // NEG1b — marker path: an already imported uw:<task> issue follows the
    // first syncIssues close site and is likewise refused while its PR is open.
    {
      const store = await doneStore('gh-8908', 'https://github.com/covasant/Aura/issues/8908');
      const open = pr(8917, { state: 'OPEN', title: 'fix(#8908): run lakebase sql', body: 'Addresses #8908' });
      const markerIssue = { ...issue(8908), body: 'Tracked as uw:gh-8908' };
      const f = fake({ openIssues: [markerIssue], prs: [open] });
      await syncIssues(store, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check('NEG #8908 marker-path open PR produces zero writes', count(f.calls, 'issue close') === 0 && count(f.calls, 'issue edit') === 0 && count(f.calls, 'issue comment') === 0, `closes=${count(f.calls, 'issue close')} edits=${count(f.calls, 'issue edit')} comments=${count(f.calls, 'issue comment')}`);
      check('NEG #8908 marker path audits pr_open', auditHas(store, 'close_refused', 'pr_open'));
      store.close();
    }

    // NEG2 — #7866 incident shape: fixing PR #8921 open; unrelated merged mention is not delivery.
    {
      const store = await doneStore('gh-7866', 'https://github.com/covasant/Aura/issues/7866');
      const open = pr(8921, { state: 'OPEN', title: 'fix(#7866): validators', body: 'Addresses #7866' });
      const unrelated = pr(8948, {
        state: 'MERGED', mergedAt: '2026-12-18T17:01:00Z', mergeCommit: { oid: SHA },
        title: 'docs(#8736): adjacent documentation', body: 'Mentions #7866 only as adjacent context.',
      });
      const f = fake({ openIssues: [issue(7866)], prs: [open, unrelated] });
      await syncIssues(store, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check('NEG #7866 open PR plus unrelated merge produces zero writes', count(f.calls, 'issue close') === 0 && count(f.calls, 'issue edit') === 0 && count(f.calls, 'issue comment') === 0);
      check('NEG #7866 audit refusal reason is pr_open', auditHas(store, 'close_refused', 'pr_open'));
      store.close();
    }

    // NEG3 — #8925 initial incident shape: superseded PR closed unmerged.
    {
      const store = await doneStore('gh-8925', 'https://github.com/covasant/Aura/issues/8925');
      const closed = pr(8949, {
        state: 'CLOSED', mergedAt: null, mergeCommit: null,
        title: 'groom-gh-aura-8925: orphan tables', headRefName: 'uw/groom-gh-aura-8925-c67460', body: 'This groom task fixes #8925.',
      });
      const f = fake({ openIssues: [issue(8925)], prs: [closed] });
      await syncIssues(store, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check('NEG #8925 closed-unmerged candidate produces zero writes', count(f.calls, 'issue close') === 0 && count(f.calls, 'issue edit') === 0 && count(f.calls, 'issue comment') === 0);
      check('NEG #8925 audit refusal reason is pr_closed_unmerged', auditHas(store, 'close_refused', 'pr_closed_unmerged'));
      store.close();
    }

    // NEG3b — write-path no-candidate and wrong-base fixtures also refuse before
    // any close/label/comment, not merely in the pure decision helper.
    {
      const noCandidateStore = await doneStore('gh-9000', 'https://github.com/covasant/Aura/issues/9000');
      let f = fake({ openIssues: [issue(9000)], prs: [] });
      await syncIssues(noCandidateStore, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check('NEG no candidate write path produces zero writes', count(f.calls, 'issue close') === 0 && count(f.calls, 'issue edit') === 0 && count(f.calls, 'issue comment') === 0);
      check('NEG no candidate write path audits no_pr', auditHas(noCandidateStore, 'close_refused', 'no_pr'));
      noCandidateStore.close();

      const wrongBaseStore = await doneStore('gh-9001', 'https://github.com/covasant/Aura/issues/9001');
      const wrongBase = pr(9002, {
        state: 'MERGED', mergedAt: '2026-12-18T17:06:00Z', mergeCommit: { oid: SHA },
        title: 'fix(#9001): wrong base', headRefName: 'fix/9001-wrong-base', baseRefName: 'feature-branch', body: '',
      });
      f = fake({ openIssues: [issue(9001)], prs: [wrongBase] });
      await syncIssues(wrongBaseStore, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: auraPolicy });
      check('NEG wrong-base write path produces zero writes', count(f.calls, 'issue close') === 0 && count(f.calls, 'issue edit') === 0 && count(f.calls, 'issue comment') === 0);
      check('NEG wrong-base write path audits not_on_base', auditHas(wrongBaseStore, 'close_refused', 'not_on_base'));
      wrongBaseStore.close();
    }

    // NEG4 — wrong base and unreachable compare both refuse as not_on_base.
    {
      const wrongBase = pr(8969, {
        state: 'MERGED', mergedAt: '2026-12-18T17:06:00Z', mergeCommit: { oid: SHA },
        title: 'fix(#8925): orphan tables', baseRefName: 'feature-branch', body: '',
      });
      let f = fake({ prs: [wrongBase] });
      let verdict = await closeEligibility('covasant/Aura', 8925, 'develop', f.runner);
      check('NEG merged PR on wrong base refuses as not_on_base', verdict.eligible === false && verdict.reason === 'not_on_base' && verdict.pr === 8969, JSON.stringify(verdict));
      const unreachable = pr(8969, {
        state: 'MERGED', mergedAt: '2026-12-18T17:06:00Z', mergeCommit: { oid: SHA },
        title: 'fix(#8925): orphan tables', body: '',
      });
      f = fake({ prs: [unreachable], compareStatus: 'diverged' });
      verdict = await closeEligibility('covasant/Aura', 8925, 'develop', f.runner);
      check('NEG merged PR unreachable from base refuses as not_on_base', verdict.eligible === false && verdict.reason === 'not_on_base' && verdict.compare === 'diverged', JSON.stringify(verdict));
      f = fake({ prs: [] });
      verdict = await closeEligibility('covasant/Aura', 8925, 'develop', f.runner);
      check('NEG no candidate refuses as no_pr', verdict.eligible === false && verdict.reason === 'no_pr', JSON.stringify(verdict));
    }

    // NEG5 — closed-unmerged syncPRs blocks rather than completes; open pr-link is not delivery.
    {
      const store = new SqliteStore(join(dir, `case-${seq++}.db`));
      await store.createTask({ id: 'gh-99', title: 'closed PR fixture', ac_ids: ['pr-link'] });
      const closed = {
        number: 100, title: 'withdrawn fix', body: '', state: 'CLOSED', mergedAt: null,
        url: 'https://github.com/org/repo/pull/100', labels: [], headRefName: 'feat/gh-99', headRefOid: 'abc1234', baseRefName: 'main',
      };
      const f = fake({ repo: 'org/repo', prs: [closed] });
      const res = await syncPRs(store, 'org/repo', 'validate-pr-sync', { runner: f.runner });
      check('NEG syncPRs closed-unmerged does not close task', res.closed_tasks.length === 0 && store.getTask('gh-99').status !== 'done', `status=${store.getTask('gh-99').status}`);
      check('NEG syncPRs closed-unmerged blocks with artifact + audit', res.blocked_tasks.includes('gh-99') && store.getTask('gh-99').status === 'blocked' && store.listArtifacts('gh-99').some((a) => String(a.content).includes('closed without merging')) && auditHas(store, 'pr_closed_unmerged', 'pr_closed_unmerged'));
      check('NEG closed-unmerged supplies no pr-link evidence', store.getEvidence('gh-99').length === 0);
      const reopened = store.reopenTask('gh-99', 'validate-human', 'replacement work is being prepared');
      check('NEG fixture can reopen the closed-unmerged block', !reopened.error, JSON.stringify(reopened));
      await syncPRs(store, 'org/repo', 'validate-pr-sync', { runner: f.runner });
      check('NEG repeated sync does not re-block a human reopen for the same closed PR', store.getTask('gh-99').status === 'open', `status=${store.getTask('gh-99').status}`);
      store.close();
    }

    // NEG5a — a closed-unmerged PR with an open replacement sibling does not
    // park the task at all: the live PR is the active delivery path.
    {
      const store = new SqliteStore(join(dir, `case-${seq++}.db`));
      await store.createTask({ id: 'gh-99', title: 'closed PR fixture' });
      const closed = {
        number: 100, title: 'withdrawn fix', body: '', state: 'CLOSED', mergedAt: null,
        url: 'https://github.com/org/repo/pull/100', labels: [], headRefName: 'feat/gh-99', headRefOid: 'abc1234', baseRefName: 'main',
      };
      const open = {
        number: 101, title: 'replacement fix', body: '', state: 'OPEN', mergedAt: null,
        url: 'https://github.com/org/repo/pull/101', labels: [], headRefName: 'feat/gh-99-v2', headRefOid: 'def4567', baseRefName: 'main',
      };
      const f = fake({ repo: 'org/repo', prs: [closed, open] });
      const res = await syncPRs(store, 'org/repo', 'validate-pr-sync', { runner: f.runner });
      check('NEG closed-unmerged with open sibling does not block the task', res.blocked_tasks.length === 0 && store.getTask('gh-99').status !== 'blocked', `status=${store.getTask('gh-99').status} blocked=${res.blocked_tasks.join(',')}`);
      store.close();
    }

    // NEG5b/POS3 — direct links are relations, not delivery proof: an open PR
    // withholds pr-link evidence while an already merged PR reports it.
    {
      const store = new SqliteStore(join(dir, `case-${seq++}.db`));
      await store.createTask({ id: 'task-direct-open', title: 'direct open PR', ac_ids: ['pr-link'] });
      await store.createTask({ id: 'task-direct-merged', title: 'direct merged PR', ac_ids: ['pr-link'] });
      const openDetail = { number: 99, url: 'https://github.com/org/repo/pull/99', state: 'OPEN', mergedAt: null, mergeCommit: null };
      const mergedDetail = { ...openDetail, state: 'MERGED', mergedAt: '2026-12-18T17:06:00Z', mergeCommit: { oid: SHA } };
      const f = fake({ repo: 'org/repo', prDetails: { 99: openDetail } });
      const openRes = await linkPR(store, 'task-direct-open', 99, 'org/repo', { actor: 'validate-link', runner: f.runner });
      check('NEG direct link to open PR withholds pr-link evidence', openRes.pr_link_evidence === 'withheld_not_merged' && store.getEvidence('task-direct-open').length === 0 && auditHas(store, 'pr_link_evidence_withheld', 'pr_not_merged'));
      const fm = fake({ repo: 'org/repo', prDetails: { 99: mergedDetail } });
      const mergedRes = await linkPR(store, 'task-direct-merged', 99, 'org/repo', { actor: 'validate-link', runner: fm.runner });
      check('POS direct link to merged PR reports pr-link evidence', mergedRes.pr_link_evidence === 'reported' && store.getEvidence('task-direct-merged').some((e) => JSON.parse(e.ac_ids ?? '[]').includes('pr-link')));
      store.close();
    }

    // NEG6 — never mode performs no GitHub write and does not even need PR discovery.
    {
      const neverPolicy = {
        dod: {}, enforcement: 'observe',
        github_sync: { enabled: true, repos: ['covasant/Aura'], issue_close: { 'covasant/Aura': { mode: 'never' } } },
      };
      const store = await doneStore('gh-8925', 'https://github.com/covasant/Aura/issues/8925');
      const merged = pr(8969, { state: 'MERGED', mergedAt: '2026-12-18T17:06:00Z', mergeCommit: { oid: SHA }, title: 'fix(#8925): orphan tables' });
      const f = fake({ openIssues: [issue(8925)], prs: [merged] });
      await syncIssues(store, 'covasant/Aura', 'validate-sync', { runner: f.runner, policy: neverPolicy });
      check('NEG never mode emits zero close/label/comment and zero PR discovery', count(f.calls, 'issue close') === 0 && count(f.calls, 'issue edit') === 0 && count(f.calls, 'issue comment') === 0 && count(f.calls, 'pr list') === 0);
      check('NEG never mode audit is an explicit refusal', auditHas(store, 'close_refused', 'policy_never'));
      store.close();
    }
  } catch (error) {
    console.log(`INCONCLUSIVE: ${error?.stack ?? error}`);
    rmSync(dir, { recursive: true, force: true });
    process.exit(2);
  }
  rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `FAIL: ${failures} check(s) failed` : 'PASS: gh-725 merged-on-base close gate validated');
  process.exit(failures ? 1 : 0);
}

await main();
