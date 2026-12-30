#!/usr/bin/env node
// gh-645 audit: every task in `blocked` state whose linked GitHub issue is
// still OPEN must be dispositioned — a dep edge (`blocked_by`) or a `blocked`
// artifact recorded at/after `--since`. Flags any task with neither.
//
// Modes:
//   --self-test            seed a scratch SQLite store: positive case (edged
//                          task is skipped) + negative case (un-edged task is
//                          flagged). No board access needed.
//   --db <path>            audit a local SQLite board store.
//   --endpoint <url>       audit a live board via MCP (needs --token or
//                          $UNDERWRIGHT_TOKEN; uses list_tasks + get_task).
//   --since <iso>          only artifacts at/after this timestamp count as a
//                          fresh disposition (default: start of this run).
//   --resolve-issues       also check each spec_ref issue's GitHub state via
//                          `gh api` — tasks whose issue is CLOSED/MERGED are
//                          reported as `issue-closed` and do NOT count as
//                          violations (the watcher unblocks them).
//
// Exit 0 = no undispositioned blocked-open tasks; 1 = violations found;
// 2 = INCONCLUSIVE (could not reach the board).
//
// Requires `npm run build` first (uses dist/store.js for --self-test/--db).
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; };
const SELF_TEST = args.includes('--self-test');
const DB = opt('db');
const ENDPOINT = opt('endpoint');
const SINCE = opt('since') ?? new Date().toISOString();
const RESOLVE = args.includes('--resolve-issues');

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

async function audit(tasks, resolveIssues) {
  const flagged = [];
  let skippedEdged = 0, skippedArtifact = 0, skippedClosed = 0;
  for (const t of tasks) {
    const deps = t.blocked_by ?? t.dependencies ?? [];
    if (deps.length) { skippedEdged++; continue; }
    const arts = t.artifacts ?? [];
    const sinceMs = Math.floor(new Date(SINCE).getTime() / 1000) * 1000;
    const fresh = arts.find((a) => {
      if (a.kind !== 'blocked') return false;
      if (!a.created_at) return true;
      const s = String(a.created_at).replace(' ', 'T');
      return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z').getTime() >= sinceMs;
    });
    if (fresh) { skippedArtifact++; continue; }
    const ref = t.spec_ref ?? '';
    const m = ref.match(/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)/);
    if (resolveIssues && m) {
      try {
        const out = execFileSync('gh', ['api', `repos/${m[1]}/issues/${m[3]}`, '-q', '.state'], { encoding: 'utf8' }).trim();
        if (out !== 'open') { skippedClosed++; continue; }
      } catch { /* can't resolve → treat as open, flag it */ }
    }
    flagged.push(t.id);
  }
  return { flagged, skippedEdged, skippedArtifact, skippedClosed };
}

if (SELF_TEST) {
  if (!existsSync(join(root, 'dist', 'store.js'))) {
    console.log('INCONCLUSIVE: dist/store.js missing — run `npm run build` first');
    process.exit(2);
  }
  const { SqliteStore } = await import(pathToFileURL(join(root, 'dist', 'store.js')).href);
  const dir = mkdtempSync(join(tmpdir(), 'uw-audit645-'));
  const store = new SqliteStore(join(dir, 't.db'));
  try {
    // negative: blocked, open issue, no deps, no fresh blocked artifact → flag
    const bad = store.createTask({ title: 'audit645-negative', description: 'x', actor: 'audit' });
    store.db.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(bad.id);
    store.db.prepare("UPDATE tasks SET spec_ref='https://github.com/o/r/issues/1' WHERE id=?").run(bad.id);
    // positive A: blocked but has a dep edge → skipped
    const blocker = store.createTask({ title: 'audit645-blocker', description: 'x', actor: 'audit' });
    const good = store.createTask({ title: 'audit645-edged', description: 'x', actor: 'audit', blocked_by: [blocker.id] });
    store.db.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(good.id);
    // positive B: blocked, no deps, but a fresh blocked artifact → skipped
    const good2 = store.createTask({ title: 'audit645-artifacted', description: 'x', actor: 'audit' });
    store.db.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(good2.id);
    store.postArtifact({ task_id: good2.id, agent_id: 'audit', kind: 'blocked', title: 'classified', content: 'blocked class recorded' });
    const tasks = store.listTasks('blocked').map((t) => store.getTask(t.id));
    const r = await audit(tasks, false);
    check('negative: un-edged blocked task is flagged', r.flagged.includes(bad.id), `flagged=${r.flagged.join(',')}`);
    check('positive: dep-edged blocked task is skipped', !r.flagged.includes(good.id));
    check('positive: blocked task with fresh blocked artifact is skipped', !r.flagged.includes(good2.id));
    check('self-test flags exactly the un-dispositioned task', r.flagged.length === 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures ? `FAIL: ${failures} check(s)` : 'PASS: audit-blocked-open self-test');
  process.exit(failures ? 1 : 0);
}

let tasks = null;
if (DB) {
  const { SqliteStore } = await import(pathToFileURL(join(root, 'dist', 'store.js')).href);
  const store = new SqliteStore(DB);
  tasks = store.listTasks('blocked').map((t) => store.getTask(t.id));
  store.close();
} else if (ENDPOINT) {
  const token = opt('token') ?? process.env.UNDERWRIGHT_TOKEN;
  const call = async (method, params) => {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: method, arguments: params } }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const data = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))).at(-1)
      ?? JSON.parse(text);
    return JSON.parse(data.result.content[0].text);
  };
  try {
    const blocked = await call('list_tasks', { status: 'blocked' });
    const list = Array.isArray(blocked) ? blocked : blocked.tasks;
    tasks = [];
    for (const t of list) tasks.push(await call('get_task', { task_id: t.id }));
  } catch (e) {
    console.log(`INCONCLUSIVE: board unreachable — ${e.message}`);
    process.exit(2);
  }
} else {
  console.log('usage: --self-test | --db <path> | --endpoint <mcp-url> [--since iso] [--resolve-issues]');
  process.exit(2);
}

const r = await audit(tasks, RESOLVE);
console.log(`blocked tasks audited: ${tasks.length} (since ${SINCE})`);
console.log(`  dispositioned: dep-edged=${r.skippedEdged} blocked-artifact=${r.skippedArtifact} issue-closed=${r.skippedClosed}`);
if (r.flagged.length) {
  console.log(`  UNDISPOSITIONED (${r.flagged.length}):`);
  for (const id of r.flagged) console.log(`    ${id}`);
}
check('no blocked task lacks both a dep edge and a fresh blocked artifact', r.flagged.length === 0, `${r.flagged.length} flagged`);
process.exit(failures ? 1 : 0);
