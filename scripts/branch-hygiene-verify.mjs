#!/usr/bin/env node
// Verify a branch-hygiene sweep lost nothing (gh-87).
//
// Reads restore files (lines of `git branch <name> <sha>`) and checks, for each
// deleted branch: the commit object still exists (restorable), and its work is
// reachable from a base ref, patch-equivalent upstream (git cherry), or only the runner's
// `.mcp.json` untrack chore. Exits non-zero on any branch that fails.
//
// Usage: node scripts/branch-hygiene-verify.mjs [--repo <path>] [--base main ...] <restore-file>...
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
let repo = process.cwd(); const bases = []; const files = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--repo') repo = argv[++i];
  else if (argv[i] === '--base') bases.push(argv[++i]);
  else files.push(argv[i]);
}
if (bases.length === 0) bases.push('main', 'origin/main');
const ok = (a) => { try { execFileSync('git', a, { cwd: repo, stdio: 'ignore' }); return true; } catch { return false; } };
const out = (a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();

let fail = 0; const tally = { reachable: 0, 'chore-only': 0 };
for (const f of files) {
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^git branch (\S+) ([0-9a-f]{40})$/);
    if (!m) continue;
    const [, name, sha] = m;
    if (!ok(['cat-file', '-e', `${sha}^{commit}`])) { console.log(`MISSING  ${name} ${sha}`); fail++; continue; }
    if (bases.some((b) => ok(['merge-base', '--is-ancestor', sha, b]))) { tally.reachable++; continue; }
    const primary = bases.find((b) => ok(['rev-parse', '--verify', '-q', b]) && b.includes('/')) || bases[0];
    const cherry = out(['cherry', primary, sha]).split('\n').filter(Boolean);
    if (cherry.length && cherry.every((l) => l.startsWith('-'))) { tally['patch-equivalent'] = (tally['patch-equivalent'] || 0) + 1; continue; }
    const unique = out(['rev-list', sha, ...bases.map((b) => `^${b}`)]).split('\n').filter(Boolean);
    const files = new Set(unique.flatMap((c) => out(['diff-tree', '--no-commit-id', '--name-only', '-r', c]).split('\n').filter(Boolean)));
    if (files.size === 1 && files.has('.mcp.json')) { tally['chore-only']++; continue; }
    console.log(`UNIQUE   ${name} ${sha} (${unique.length} commits; ${[...files].slice(0, 5).join(',')})`); fail++;
  }
}
console.log(`verified: ${JSON.stringify(tally)} failures: ${fail}`);
process.exit(fail ? 1 : 0);
