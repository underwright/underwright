#!/usr/bin/env node
// gh-765 validation: helper quality rubric — deterministic scoring dimensions,
// gating threshold, rework criteria.
// Runs against the BUILT code (dist/) on a scratch SQLite db.
//  positive: a complete helper scores 100 → approve at the threshold; the
//            score is identical when computed twice (deterministic); every
//            check carries a rework criterion (`fix`).
//  negative: missing source, secret-shaped content, failing tests and
//            missing quality fields each fail the gate — hard checks veto
//            even a high score.
// Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   npm run build && node scripts/validate/765.mjs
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
const GOOD = { content: SRC, summary: 'retry with backoff', usage: 'await retry(() => f())', why: 'flake-prone IO', tests: 'test/utils/retry.test.ts', test_evidence: 'vitest PASS', path: 'src/utils/retry.ts', symbol: 'retry', kind: 'util' };

async function main() {
  if (!existsSync(dist('helper-library.js')) || !existsSync(dist('store.js'))) {
    console.log('INCONCLUSIVE: dist missing — run `npm run build` first'); return 2;
  }
  const { helperRubric, HELPER_RUBRIC_THRESHOLD } = await import(pathToFileURL(dist('helper-library.js')).href);
  const { SqliteStore } = await import(pathToFileURL(dist('store.js')).href);
  const dir = mkdtempSync(join(tmpdir(), 'uw-validate-765-'));
  const store = new SqliteStore(join(dir, 'store.db'));
  try {
    // ---- positive: complete helper approves
    const good = helperRubric(GOOD);
    check('complete helper approves', good.decision === 'approve' && good.score === 100, `score=${good.score} decision=${good.decision}`);
    check('gate threshold is declared', HELPER_RUBRIC_THRESHOLD >= 50 && HELPER_RUBRIC_THRESHOLD <= 100, `threshold=${HELPER_RUBRIC_THRESHOLD}`);
    check('weights sum to 100', good.checks.reduce((n, c) => n + c.weight, 0) === 100);
    check('scoring is deterministic', JSON.stringify(helperRubric(GOOD)) === JSON.stringify(good));
    check('every check carries a rework criterion', good.checks.every((c) => c.fix && c.id));

    // ---- negative: hard gates veto high scores
    const noSrc = helperRubric({ ...GOOD, content: '' });
    check('no source → rework (hard gate)', noSrc.decision === 'rework' && noSrc.checks.find((c) => c.id === 'has_source').hard === true);
    const secret = helperRubric({ ...GOOD, content: 'const KEY = "AKIAIOSFODNN7EXAMPLE";\n' });
    check('secret-shaped source → rework', secret.decision === 'rework' && secret.checks.find((c) => c.id === 'safe_content').passed === false);
    const failing = helperRubric({ ...GOOD, test_status: 'failing' });
    check('failing tests → rework', failing.decision === 'rework' && failing.checks.find((c) => c.id === 'test_evidence').passed === false);
    const bare = helperRubric({ content: SRC });
    check('missing quality fields → rework with named criteria', bare.decision === 'rework' && bare.missing.length >= 3, JSON.stringify(bare.missing));
    check('missing criteria name the failing dimension ids', bare.missing.every((m) => /^[a-z_]+: /.test(m)));

    // ---- gate agrees with the lifecycle: only a curated helper approves
    const reg = store.registerHelper({ agent_id: 'validate', path: 'src/utils/retry.ts', symbol: 'retry', kind: 'util', summary: GOOD.summary, content: SRC });
    const before = helperRubric(store.getHelper({ id: reg.id, include_unlisted: true }));
    check('incomplete helper does not approve', before.decision === 'rework', `decision=${before.decision}`);
    store.registerHelper({ agent_id: 'validate', path: 'src/utils/retry.ts', symbol: 'retry', kind: 'util', summary: GOOD.summary, content: SRC, usage: GOOD.usage, why: GOOD.why, tests: GOOD.tests, test_evidence: GOOD.test_evidence });
    const after = helperRubric(store.getHelper({ id: reg.id }));
    check('quality-complete helper approves after rework', after.decision === 'approve' && after.score === 100, `score=${after.score}`);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures ? `FAIL: ${failures} check(s) failed` : 'PASS: gh-765 quality rubric validated');
  return failures ? 1 : 0;
}

main().then((c) => process.exit(c), (e) => { console.error('FAIL:', e); process.exit(1); });
