#!/usr/bin/env node
// gh-558 validation: reuse library — harvest → curate → expose.
// Runs against the BUILT store + harvest sweep (dist/) on a scratch SQLite db
// and a scratch git repo, so it validates exactly what ships.
//  positive: register + get_helper round trip (source + metadata, curated vs
//            candidate distinguishable); a fixture job's commit is harvested
//            by the sweep into a candidate with no human prompt.
//  negative: duplicate content (any path, CRLF variant) is rejected as new;
//            a deprecated helper is not served, searched, listed, or revived.
// Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   node scripts/validate/558.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = (f) => join(root, 'dist', f);

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixtureRepo(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'validate@example.invalid');
  git(dir, 'config', 'user.name', 'validate');
  const put = (p, c) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); };
  put('README.md', 'fixture\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'uw/fx-1');
  put('scripts/wait-for-port.mjs', '// Wait until a TCP port accepts connections.\nexport async function waitForPort(port) { return port; }\n');
  put('src/app.ts', 'export const app = 1;\n'); // not a helper location
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'fixture job work');
  const head = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', 'main');
  return head;
}

async function main() {
  for (const f of ['store.js', 'helper-harvest.js']) {
    if (!existsSync(dist(f))) { console.log(`INCONCLUSIVE: dist/${f} missing — run \`npm run build\` first`); return 2; }
  }
  try { git(root, '--version'); } catch { console.log('INCONCLUSIVE: git not available'); return 2; }
  const { SqliteStore } = await import(pathToFileURL(dist('store.js')).href);
  const { sweepHelperHarvest } = await import(pathToFileURL(dist('helper-harvest.js')).href);
  const dir = mkdtempSync(join(tmpdir(), 'uw-validate-558-'));
  const store = new SqliteStore(join(dir, 'store.db'));
  try {
    // ---- positive: register + retrieve round trip
    const SRC = '// Parse a UW-RESULT trailer.\nexport function parseTrailer(s) { return s.split(" "); }\n';
    // gh-729: candidate/curated require the quality fields.
    const QUALITY = { usage: 'parseTrailer(line)', why: 'job trailers everywhere', tests: 'test/trailer.test.ts', test_evidence: 'vitest PASS' };
    const reg = store.registerHelper({ agent_id: 'validate', path: 'src/utils/trailer.ts', symbol: 'parseTrailer', kind: 'util', summary: 'parse UW-RESULT trailer', content: SRC, ...QUALITY });
    const got = store.getHelper({ id: reg.id });
    check('register_helper stores + auto-reviews (gh-767)', ['candidate', 'curated'].includes(reg.status) && !!reg.content_hash, JSON.stringify(reg));
    check('get_helper returns source + metadata', got.content === SRC && got.usage === 'parseTrailer(line)' && got.path === 'src/utils/trailer.ts' && got.module === `underwright:helper/${reg.id}`, `status=${got.status} module=${got.module}`);
    store.curateHelper({ id: reg.id, status: 'curated', agent_id: 'validate', reason: 'reviewed' });
    const curated = store.listHelpers({ status: 'curated' }).map((h) => h.id);
    const candidates = store.listHelpers({ status: 'candidate' }).map((h) => h.id);
    check('curated distinguishable from candidates', store.getHelper({ id: reg.id }).status === 'curated' && curated.includes(reg.id) && !candidates.includes(reg.id));

    // ---- positive: fixture job → harvest sweep proposes a candidate
    const repo = join(dir, 'repo'); mkdirSync(repo);
    const head = fixtureRepo(repo);
    store.createTask({ id: 'fx-1', title: 'fixture job task' });
    store.db.prepare("INSERT INTO jobs (id, task_id, agent_id, type, command, status, result, finished_at) VALUES (?,?,?,?,?,?,?,?)")
      .run('job-fx1', 'fx-1', 'claude@validate', 'agent', '', 'done', `work done\nUW-RESULT branch=uw/fx-1 head=${head} pr=none tests=ok`, new Date().toISOString());
    const swept = await sweepHelperHarvest(store, repo, new Date(Date.now() - 3600_000).toISOString());
    const proposed = swept.flatMap((r) => r.proposed ?? []);
    // gh-729/767: harvested helpers have content but no quality fields → the
    // auto review routes them to needs_revision until rework.
    const cand = proposed.length ? store.getHelper({ id: proposed[0].id, include_unlisted: true }) : null;
    check('sweep harvested exactly the helper file from the fixture job', proposed.length === 1 && proposed[0].path === 'scripts/wait-for-port.mjs', JSON.stringify(proposed));
    check('harvested helper is an attributed needs_revision', cand?.status === 'needs_revision' && cand?.source_job_id === 'job-fx1' && cand?.symbol === 'waitForPort' && /Wait until a TCP port/.test(cand?.summary ?? ''), JSON.stringify(cand && { status: cand.status, source_job_id: cand.source_job_id, symbol: cand.symbol }));
    const harvestEvent = store.db.prepare("SELECT COUNT(*) n FROM events WHERE entity_type='helper' AND action='harvested' AND entity_id='job-fx1'").get().n;
    check('harvest is audit-logged', harvestEvent === 1);

    // ---- negative: duplicate content rejected as new
    const dup = store.registerHelper({ agent_id: 'other', path: 'scripts/copy.mjs', kind: 'util', summary: 'copy', content: SRC.replace(/\n/g, '\r\n') + '   \n' });
    check('duplicate content (CRLF/trailing ws variant) rejected', dup.duplicate_of === reg.id && /duplicate content/.test(dup.error ?? ''), JSON.stringify(dup));
    const resweep = await sweepHelperHarvest(store, repo, new Date(Date.now() - 3600_000).toISOString());
    check('re-sweep proposes nothing new (dedupe)', resweep.flatMap((r) => r.proposed ?? []).length === 0 && resweep.flatMap((r) => r.duplicates ?? []).length === 1);

    // ---- negative: deprecated helper not served as fresh
    store.curateHelper({ id: reg.id, status: 'deprecated', agent_id: 'validate', reason: 'superseded' });
    const dep = store.getHelper({ id: reg.id });
    check('get_helper refuses deprecated', !!dep.error && dep.status === 'deprecated' && dep.content === undefined, JSON.stringify(dep));
    check('search_context omits deprecated', !store.searchContext('trailer', ['helper']).some((r) => r.entity_id === reg.id));
    check('list_helpers omits deprecated', !store.listHelpers().some((h) => h.id === reg.id));
    const revive = store.registerHelper({ agent_id: 'other', path: 'scripts/revive.mjs', kind: 'util', summary: 'revive', content: SRC });
    check('re-registering deprecated content is rejected', revive.duplicate_of === reg.id && revive.status === 'deprecated', JSON.stringify(revive));
    const count = store.db.prepare('SELECT COUNT(*) n FROM helpers').get().n;
    check('library holds exactly 2 helpers', count === 2, `count=${count}`);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures ? `FAIL: ${failures} check(s) failed` : 'PASS: gh-558 reuse library validated');
  return failures ? 1 : 0;
}

main().then((c) => process.exit(c), (e) => { console.error('FAIL:', e); process.exit(1); });
