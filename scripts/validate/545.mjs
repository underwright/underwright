#!/usr/bin/env node
// gh-545 validation: two open PRs linked to the same task produce a
// `duplicate_pr` note naming both within one syncPRs cycle; a single PR emits
// nothing. Runs against the BUILT code (dist/) on a scratch SQLite db with a
// stubbed `gh` runner. Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const distStore = join(root, 'dist', 'store.js');
const distGh = join(root, 'dist', 'github.js');

async function main() {
  if (!existsSync(distStore) || !existsSync(distGh)) {
    console.log('INCONCLUSIVE: dist/ missing — run `npm run build` first');
    return 2;
  }
  const dir = mkdtempSync(join(tmpdir(), 'uw-validate-545-'));
  process.env.UNDERWRIGHT_POLICY = join(dir, 'no-policy.json');
  const { SqliteStore } = await import(pathToFileURL(distStore).href);
  const { syncPRs, DUPLICATE_PR_TITLE } = await import(pathToFileURL(distGh).href);
  const store = new SqliteStore(join(dir, 'uw.db'));
  const pr = (n, ref) => ({ number: n, title: `attempt ${n}`, body: '', url: `https://github.com/org/repo/pull/${n}`, state: 'OPEN', labels: [], headRefName: ref });
  const run = prs => syncPRs(store, 'org/repo', 'validate-545', { runner: cmd => { if (cmd.startsWith('pr list')) return prs; throw new Error(cmd); } });
  const notes = id => store.listArtifacts(id).filter(a => a.title === DUPLICATE_PR_TITLE);
  let fail = 0;
  try {
    store.createTask({ id: 'gh-9001', title: 'positive' });
    await run([pr(1, 'uw/gh-9001'), pr(2, 'feat/gh-9001-retry')]);
    const pos = notes('gh-9001');
    const ok = pos.length === 1 && pos[0].content.includes('#1') && pos[0].content.includes('#2');
    console.log(`${ok ? 'PASS' : 'FAIL'} positive: duplicate_pr notes=${pos.length}${pos[0] ? `\n${pos[0].content}` : ''}`);
    if (!ok) fail++;

    store.createTask({ id: 'gh-9002', title: 'negative' });
    await run([pr(3, 'uw/gh-9002')]);
    const neg = notes('gh-9002');
    console.log(`${neg.length === 0 ? 'PASS' : 'FAIL'} negative: single PR duplicate_pr notes=${neg.length}`);
    if (neg.length !== 0) fail++;
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return fail ? 1 : 0;
}

main().then(code => process.exit(code), e => { console.log(`INCONCLUSIVE: ${e?.stack ?? e}`); process.exit(2); });
