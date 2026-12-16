#!/usr/bin/env node
// Branch/worktree hygiene inventory (gh-87).
//
// Classifies every local branch, remote branch, and worktree in a repo:
//   merged      — tip reachable from a base ref (main/origin/main) or all commits
//                 patch-equivalent upstream (git cherry): no unique work, safe to delete
//   in-flight   — worktree has a live process, dirty files, or was touched recently
//   stale       — has unique commits not in any base ref: needs a decision
//   abandoned   — clean worktree whose branch is merged and nothing is running in it
//
// Read-only by default. `--apply` deletes ONLY merged local branches that are not
// checked out anywhere, and removes ONLY clean, idle worktrees whose branch is
// merged. Every deletion is printed with its SHA so it can be restored with
// `git branch <name> <sha>` (objects stay in the reflog/odb until gc).
//
// Usage: node scripts/branch-hygiene.mjs [--repo <path>] [--json] [--apply]
//        [--recent-minutes 120] [--base main --base origin/main]
import { execFileSync } from 'node:child_process';
import { readdirSync, readlinkSync, statSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const repo = opt('--repo', process.cwd());
const asJson = args.includes('--json');
const apply = args.includes('--apply');
const recentMin = Number(opt('--recent-minutes', '120'));
const bases = args.flatMap((a, i) => (a === '--base' ? [args[i + 1]] : []));
if (bases.length === 0) bases.push('main', 'origin/main');

const git = (a, cwd = repo) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryGit = (a, cwd) => { try { return git(a, cwd); } catch { return null; } };
const lines = (s) => (s ? s.split('\n').filter(Boolean) : []);

const liveBases = bases.filter((b) => tryGit(['rev-parse', '--verify', '-q', b]) !== null);
const primary = liveBases.includes('origin/main') ? 'origin/main' : liveBases[0];

// Directories with a live process cwd inside them (Linux /proc; empty elsewhere).
const liveCwds = [];
try {
  for (const p of readdirSync('/proc')) {
    if (!/^\d+$/.test(p)) continue;
    try { liveCwds.push(readlinkSync(`/proc/${p}/cwd`)); } catch { /* gone or not ours */ }
  }
} catch { /* no /proc */ }

function worktrees() {
  const out = []; let cur = null;
  for (const l of git(['worktree', 'list', '--porcelain']).split('\n')) {
    if (l.startsWith('worktree ')) { cur = { path: l.slice(9) }; out.push(cur); }
    else if (l.startsWith('HEAD ')) cur.head = l.slice(5);
    else if (l.startsWith('branch ')) cur.branch = l.slice(7).replace('refs/heads/', '');
    else if (l === 'detached') cur.detached = true;
    else if (l.startsWith('prunable')) cur.prunable = true;
  }
  return out;
}

const mergedInto = (sha) => liveBases.find((b) => tryGit(['merge-base', '--is-ancestor', sha, b]) !== null);
function uniqueCommits(sha) {
  // commits on sha not in any base and not patch-equivalent to one in primary
  const notIn = lines(tryGit(['rev-list', sha, ...liveBases.map((b) => `^${b}`)]));
  if (notIn.length === 0) return 0;
  const cherry = lines(tryGit(['cherry', primary, sha]));
  return Math.min(notIn.length, cherry.filter((l) => l.startsWith('+')).length);
}

function classifyRef(ref, sha) {
  const [ahead, behind] = (tryGit(['rev-list', '--left-right', '--count', `${ref}...${primary}`]) || '0 0').split(/\s+/).map(Number);
  const [date, author, subject] = (tryGit(['log', '-1', '--format=%cI%x1f%an%x1f%s', sha]) || '').split('\x1f');
  const base = mergedInto(sha);
  const unique = base ? 0 : uniqueCommits(sha);
  return { ahead, behind, last_commit: date, author, subject, merged_into: base || (unique === 0 ? `${primary} (patch-equivalent)` : null), unique };
}

const wts = worktrees();
const wtByBranch = new Map();
const now = Date.now();
const wtRows = wts.slice(1).map((w) => {
  let exists = true; let mtime = 0;
  try { mtime = statSync(w.path).mtimeMs; } catch { exists = false; }
  const status = exists ? tryGit(['status', '--porcelain', '--untracked-files=all'], w.path) : null;
  const dirty = status === null ? null : lines(status).length;
  const live = liveCwds.some((c) => c === w.path || c.startsWith(w.path + '/'));
  const recent = exists && now - mtime < recentMin * 60_000;
  const info = w.head ? classifyRef(w.head, w.head) : {};
  const row = { path: w.path, branch: w.branch || null, head: w.head?.slice(0, 7), exists, dirty, live, recent, prunable: !!w.prunable, ...info };
  row.verdict = !exists || w.prunable ? 'abandoned'
    : live || recent || dirty ? 'in-flight'
    : info.merged_into ? 'abandoned' : 'stale';
  if (w.branch) (wtByBranch.get(w.branch) || wtByBranch.set(w.branch, []).get(w.branch)).push(row);
  return row;
});

const ownerGuess = (name, wtsFor, author) => {
  const m = name.match(/(gh-\d+|task-[0-9a-f]{8}|groom-[\w-]+)/);
  const jobs = (wtsFor || []).map((r) => r.path.match(/job-[0-9a-f]+/)?.[0]).filter(Boolean);
  return [m?.[1], jobs.length ? jobs.join(',') : null, author].filter(Boolean).join(' / ');
};

const localRows = lines(git(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'])).map((l) => {
  const [name, sha] = l.split(' ');
  const info = classifyRef(name, sha);
  const wtsFor = wtByBranch.get(name);
  const checkedOut = name === git(['rev-parse', '--abbrev-ref', 'HEAD'], wts[0].path) || !!wtsFor;
  const inFlight = (wtsFor || []).some((r) => r.verdict === 'in-flight');
  const verdict = liveBases.includes(name) ? 'base'
    : inFlight ? 'in-flight'
    : info.merged_into ? 'merged' : 'stale';
  return { name, sha: sha.slice(0, 12), checked_out: checkedOut, worktrees: (wtsFor || []).map((r) => r.path), owner: ownerGuess(name, wtsFor, info.author), ...info, verdict };
});

const remoteRows = lines(git(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/remotes'])).filter((l) => !l.endsWith('/HEAD') && !/^origin /.test(l)).map((l) => {
  const [name, sha] = l.split(' ');
  const info = classifyRef(name, sha);
  return { name, sha: sha.slice(0, 12), owner: ownerGuess(name, null, info.author), ...info, verdict: liveBases.includes(name) ? 'base' : info.merged_into ? 'merged' : 'stale' };
});

const actions = [];
if (apply) {
  for (const w of wtRows.filter((r) => r.verdict === 'abandoned')) {
    if (w.exists && (w.dirty !== 0 || w.live)) continue; // belt and braces
    tryGit(['worktree', 'remove', ...(w.exists ? [] : ['--force']), w.path]);
    actions.push({ op: 'worktree-remove', path: w.path, branch: w.branch, head: w.head });
  }
  tryGit(['worktree', 'prune']);
  const stillOut = new Set(worktrees().map((w) => w.branch).filter(Boolean));
  for (const b of localRows.filter((r) => r.verdict === 'merged' && !stillOut.has(r.name))) {
    const full = git(['rev-parse', b.name]);
    if (tryGit(['branch', '-D', b.name]) !== null) actions.push({ op: 'branch-delete', name: b.name, sha: full, restore: `git branch ${b.name} ${full}` });
  }
}

const report = { repo, generated_at: new Date().toISOString(), bases: liveBases, primary, worktrees: wtRows, local: localRows, remote: remoteRows, actions };
if (asJson) { console.log(JSON.stringify(report, null, 2)); process.exit(0); }

const count = (rows) => rows.reduce((m, r) => ((m[r.verdict] = (m[r.verdict] || 0) + 1), m), {});
console.log(`# Branch/worktree inventory — ${report.generated_at}\nbases: ${liveBases.join(', ')} (ahead/behind vs ${primary})\n`);
console.log(`local: ${JSON.stringify(count(localRows))}  remote: ${JSON.stringify(count(remoteRows))}  worktrees: ${JSON.stringify(count(wtRows))}\n`);
const table = (title, head, rows) => { console.log(`## ${title}\n| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|`); for (const r of rows) console.log(`| ${r.join(' | ')} |`); console.log(''); };
const d = (s) => (s || '').slice(0, 10);
table('Local branches', ['name', 'ahead/behind', 'unique', 'last commit', 'owner guess', 'verdict'],
  localRows.map((r) => [r.name, `${r.ahead}/${r.behind}`, r.unique, d(r.last_commit), r.owner, r.verdict]));
table('Remote branches', ['name', 'ahead/behind', 'unique', 'last commit', 'owner guess', 'verdict'],
  remoteRows.map((r) => [r.name, `${r.ahead}/${r.behind}`, r.unique, d(r.last_commit), r.owner, r.verdict]));
table('Worktrees', ['path', 'branch', 'head', 'dirty', 'live', 'last commit', 'verdict'],
  wtRows.map((r) => [r.path, r.branch || '(detached)', r.head, r.dirty, r.live ? 'yes' : '', d(r.last_commit), r.verdict]));
if (actions.length) table('Actions taken', ['op', 'target', 'sha / restore'], actions.map((a) => [a.op, a.name || a.path, a.restore || a.head]));
