#!/usr/bin/env node
// gh-729 validation: reuse-library review lifecycle, quality gate,
// read telemetry, and cache-hit metrics.
// Runs against the BUILT store (dist/) on a scratch SQLite db — validates
// exactly what ships. Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   npm run build && node scripts/validate/729.mjs
//
//  positive: incomplete → (fill quality fields) → candidate → in_review →
//            curated; needs_revision requires a note and blocks serving;
//            rework (unchanged source) re-enters review and can be curated;
//            every search_context/get_helper writes a helper_reads row and
//            helper_metrics reports hits, misses, top helpers, funnel.
//  negative: curated refused without all of usage/why/tests/test_evidence,
//            refused when test_status=failing; incomplete/needs_revision
//            helpers are not served or searched; needs_revision without a
//            note is refused.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = (f) => join(root, 'dist', f);
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

const SRC = '// Retry a promise-returning fn with backoff.\nexport async function retry(fn, n = 3) { return fn(); }\n';
const QUALITY = { usage: 'await retry(() => f())', why: 'flake-prone IO calls', tests: 'test/utils/retry.test.ts', test_evidence: 'vitest PASS 2026-12-27' };

async function main() {
  if (!existsSync(dist('store.js'))) { console.log('INCONCLUSIVE: dist/store.js missing — run `npm run build` first'); return 2; }
  const { SqliteStore } = await import(pathToFileURL(dist('store.js')).href);
  const dir = mkdtempSync(join(tmpdir(), 'uw-validate-729-'));
  const store = new SqliteStore(join(dir, 'store.db'));
  try {
    // ---- lifecycle + quality gate (gh-767: registrations are auto-reviewed)
    const meta = store.registerHelper({ agent_id: 'validate', path: 'docs/pattern.md', kind: 'pattern', summary: 'a pattern' });
    check('metadata-only registration lands incomplete', meta.status === 'incomplete', JSON.stringify(meta));
    const reg = store.registerHelper({ agent_id: 'validate', path: 'src/utils/retry.ts', symbol: 'retry', kind: 'util', summary: 'x', content: SRC });
    check('registration without quality fields → auto-review needs_revision', reg.status === 'needs_revision', JSON.stringify(reg));
    check('unservable status refused by get_helper', !!store.getHelper({ id: reg.id }).error);
    check('served with include_unlisted', store.getHelper({ id: reg.id, include_unlisted: true }).content === SRC);
    check('invisible to search_context', !store.searchContext('backoff', ['helper']).length);
    const earlyCurate = store.curateHelper({ id: reg.id, status: 'curated', agent_id: 'rev' });
    check('curated refused while quality fields missing', !!earlyCurate.error && /missing/.test(earlyCurate.error), earlyCurate.error);

    const promoted = store.registerHelper({ agent_id: 'validate', path: 'src/utils/retry.ts', symbol: 'retry', kind: 'util', summary: 'retry with backoff', content: SRC, ...QUALITY });
    check('rework re-scores → auto-approved curated', promoted.id === reg.id && promoted.status === 'curated', JSON.stringify(promoted));
    check('curated is served', store.getHelper({ id: reg.id }).content === SRC);

    check('curated → in_review', store.curateHelper({ id: reg.id, status: 'in_review', agent_id: 'rev' }).status === 'in_review');
    const noNote = store.curateHelper({ id: reg.id, status: 'needs_revision', agent_id: 'rev' });
    check('needs_revision without a note is refused', !!noNote.error && /note/.test(noNote.error), noNote.error);
    check('needs_revision with a note transitions', store.curateHelper({ id: reg.id, status: 'needs_revision', agent_id: 'rev', note: 'add usage example' }).status === 'needs_revision');
    check('needs_revision is not served', !!store.getHelper({ id: reg.id }).error);
    check('needs_revision is invisible to search_context', !store.searchContext('backoff', ['helper']).length);

    // ---- rework flow: same source, fields still attached, back through review
    const rework = store.registerHelper({ agent_id: 'validate', path: 'src/utils/retry.ts', symbol: 'retry', kind: 'util', summary: 'retry with backoff', content: SRC, ...QUALITY });
    check('rework with unchanged source updates in place and auto-approves', rework.id === reg.id && rework.status === 'curated' && !rework.duplicate_of, JSON.stringify(rework));
    const notes = store.helperReviews(reg.id);
    check('review thread records auto + human transitions with notes',
      notes.some((n) => n.agent_id === 'auto-reviewer' && n.status === 'needs_revision')
        && notes.some((n) => n.note === 'add usage example')
        && notes.some((n) => n.agent_id === 'auto-reviewer' && n.status === 'curated'),
      JSON.stringify(notes.map((n) => [n.agent_id, n.status])));

    // ---- negative: failing tests can never be curated
    const bad = store.registerHelper({ agent_id: 'validate', path: 'src/utils/bad.ts', kind: 'util', summary: 'x', content: SRC + '// v2\n', ...QUALITY, test_status: 'failing' });
    check('test_status=failing auto-routes to needs_revision', bad.status === 'needs_revision', JSON.stringify(bad));
    const badCurate = store.curateHelper({ id: bad.id, status: 'curated', agent_id: 'rev' });
    check('test_status=failing refused at curated gate', !!badCurate.error && /failing/.test(badCurate.error), badCurate.error);

    // ---- telemetry + metrics
    const reads0 = store.db.prepare('SELECT COUNT(*) n FROM helper_reads').get().n;
    store.searchContext('backoff', ['helper'], { agent_id: 'w1', job_id: 'j1', task_id: 't1' });
    store.searchContext('zzznomatch', ['helper'], { agent_id: 'w2' });
    store.getHelper({ id: reg.id }, { agent_id: 'w1', job_id: 'j1', task_id: 't1' });
    store.getHelper({ id: 'hlp-nope' });
    const reads = store.db.prepare('SELECT * FROM helper_reads ORDER BY id DESC LIMIT 4').all();
    check('every read wrote a telemetry row', reads.length === 4 && store.db.prepare('SELECT COUNT(*) n FROM helper_reads').get().n === reads0 + 4);
    check('hits and misses recorded correctly',
      reads[0].hit === 0 && reads[1].hit === 1 && reads[2].hit === 0 && reads[3].hit === 1,
      JSON.stringify(reads.map((r) => [r.tool, r.hit])));
    check('caller attribution recorded', reads[1].agent_id === 'w1' && reads[1].job_id === 'j1' && reads[1].task_id === 't1');
    check('surfaced helper ids recorded', JSON.parse(reads[1].helper_ids)[0] === reg.id || JSON.parse(reads[3].helper_ids)[0] === reg.id);
    const m = store.helperMetrics();
    check('helper_metrics reports reads by tool/outcome', m.reads.some((r) => r.tool === 'search_context' && r.hit === 1) && m.reads.some((r) => r.hit === 0));
    check('helper_metrics reports top-reused helpers', m.top_helpers.some((r) => r.helper_id === reg.id), JSON.stringify(m.top_helpers));
    check('helper_metrics reports the curation funnel', m.statuses.some((r) => r.status === 'curated') && m.reviews.some((r) => r.status === 'needs_revision'));
    check('helper_metrics reports per-agent reads',
      m.reads_by_agent.filter((r) => r.agent_id === 'w1').reduce((n, r) => n + r.hits, 0) === 2,
      JSON.stringify(m.reads_by_agent));

    // ---- gh-766: GitHub-issue human review flow (mock runner, no real GH)
    const { enqueueHelperReview, syncHelperReviews, helperReviewQueue, parseHelperVerdicts } =
      await import(pathToFileURL(dist('helper-review.js')).href);
    const q = store.registerHelper({ agent_id: 'w2', path: 'scripts/reviewme.mjs', kind: 'util', summary: 'helper queued for human review', content: SRC + '// reviewme\n', ...QUALITY });
    store.curateHelper({ id: q.id, status: 'in_review', agent_id: 'ops' });
    check('helper_review_queue lists in_review helpers', (await helperReviewQueue(store)).some((h) => h.id === q.id));
    let issueBody = '';
    const enqRunner = (cmd, input) => { if (cmd.startsWith('issue create')) { issueBody = input; return 'https://gh.example/issues/9\n'; } return ''; };
    const enq = await enqueueHelperReview(store, { repo: 'o/r', runner: enqRunner });
    check('enqueue_helper_review files an issue listing the queue', enq.issue_url?.includes('issues/9') && enq.helpers.includes(q.id) && issueBody.includes(`\`${q.id}\``));
    check('verdict parser extracts approve/revise/reject with reasons',
      JSON.stringify(parseHelperVerdicts(`helper-review: approve ${q.id}\nhelper-review: revise hlp-x99 missing docs`)) ===
      JSON.stringify([{ action: 'approve', id: q.id, reason: undefined }, { action: 'revise', id: 'hlp-x99', reason: 'missing docs' }]));
    const syncRunner = (cmd) => cmd.startsWith('issue list')
      ? [{ number: 9, title: 'Review helper candidates', url: enq.issue_url }]
      : [{ body: `helper-review: revise ${q.id} needs better tests`, user: 'reviewer1' }];
    const sync1 = await syncHelperReviews(store, { repo: 'o/r', runner: syncRunner });
    check('sync applies human revise verdict → needs_revision + note',
      sync1.applied.some((x) => x.id === q.id && x.to === 'needs_revision') &&
      store.getHelper({ id: q.id, include_unlisted: true }).status === 'needs_revision' &&
      store.helperReviews(q.id).at(-1).note === 'needs better tests',
      JSON.stringify(sync1));
    const sync2 = await syncHelperReviews(store, { repo: 'o/r', runner: (cmd) => cmd.startsWith('issue list')
      ? [{ number: 9, title: 'x', url: 'u' }] : [{ body: `helper-review: approve ${q.id}`, user: 'reviewer1' }] });
    check('sync applies approve → curated (human is authoritative)', sync2.applied.some((x) => x.id === q.id && x.to === 'curated'));
    const sync3 = await syncHelperReviews(store, { repo: 'o/r', runner: (cmd) => cmd.startsWith('issue list') ? [] : [] });
    check('sync is a no-op when no review issues are open', sync3.applied.length === 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures ? `FAIL: ${failures} check(s) failed` : 'PASS: gh-729 review lifecycle + telemetry validated');
  return failures ? 1 : 0;
}

main().then((c) => process.exit(c), (e) => { console.error('FAIL:', e); process.exit(1); });
