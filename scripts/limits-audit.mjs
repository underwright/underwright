#!/usr/bin/env node
// limits-audit.mjs — classify operational-limit signatures in a node's local state (gh-273).
//
// Reads <dir>/telemetry.jsonl and <dir>/attempts/*.json for one node state dir
// (default ~/.local/state/underwright/node) and prints counts per limit class plus
// one excerpt each. Read-only. Needs no board credentials, so any node operator can
// run it against any node enrolled to any board.
//
//   node scripts/limits-audit.mjs [--json] [--since 2026-11-20] <node-state-dir>...
//   node scripts/limits-audit.mjs --self-test     # positive/negative classifier checks
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

// Order matters: the first matching class wins.
export const CLASSES = [
  ['quota-exhausted', /usage (balance|quota)[^\n]{0,40}exhausted|quota (has been )?exhausted|402 Payment Required|out of (credits|usage)|usage limit reached|hit your (\d+-hour |usage )?limit|out of credits/i],
  ['rate-limited', /\b429\b|rate[ -]?limit(ed)?\b|too many requests/i],
  ['harness-argv', /cannot be used with|unexpected argument|unknown option|unrecognized (option|argument)|Usage: \S+ /],
  ['local-allowlist-denied', /denied: (workspace|script|harness) \S+ not (configured|approved) locally/i],
  ['harness-missing-dep', /requires the '[^']+' package|ModuleNotFoundError|spawn \S+ ENOENT|command not found/i],
  ['harness-noninteractive', /rejected a tool call that requires confirmation|requires confirmation|not running in a TTY|stdin is not a terminal/i],
  ['timeout', /\btimed out\b|ETIMEDOUT|CONNECT_TIMEOUT|operation was aborted/i],
  ['control-plane-unreachable', /fetch failed|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|socket hang up|MCP server .* (failed|timed out)/i],
  ['harness-launch', /Failed to (launch|start|connect)|runner tunnel rejection|Could not start a session/i],
  ['auth', /\b401\b|unauthori[sz]ed|not logged in|login required|invalid api key|credential denied/i],
  ['invalid-task-params', /invalid task parameters/i],
  ['aborted', /^\s*aborted( before start)?\s*$|outcome_unknown/i],
];

export function classify(text) {
  if (!text) return 'empty-output';
  for (const [name, re] of CLASSES) if (re.test(text)) return name;
  return 'other';
}

function excerpt(s, n = 220) {
  return String(s).replace(/\s+/g, ' ').trim().slice(0, n);
}

async function auditDir(dir, since) {
  const out = { dir, window: { first: null, last: null }, telemetry: {}, attempts: { total: 0, failed: 0, done: 0, running: 0 }, failures: {}, excerpts: {}, seen: {} };
  const tpath = path.join(dir, 'telemetry.jsonl');
  if (fs.existsSync(tpath)) {
    const rl = readline.createInterface({ input: fs.createReadStream(tpath), crlfDelay: Infinity });
    for await (const line of rl) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (since && e.ts < since) continue;
      out.window.first ??= e.ts;
      out.window.last = e.ts;
      const key = `${e.name}:${e.outcome ?? e.phase ?? e.status ?? ''}`;
      out.telemetry[key] = (out.telemetry[key] ?? 0) + 1;
    }
  }
  const adir = path.join(dir, 'attempts');
  if (fs.existsSync(adir)) {
    for (const f of fs.readdirSync(adir)) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(adir, f);
      const mtime = fs.statSync(fp).mtime.toISOString();
      if (since && mtime < since) continue;
      let j;
      try { j = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
      out.attempts.total++;
      const st = j.outcome?.status;
      if (!st) { out.attempts.running++; continue; }
      if (st !== 'failed') { out.attempts.done++; continue; }
      out.attempts.failed++;
      const cls = classify(j.outcome.result);
      out.failures[cls] = (out.failures[cls] ?? 0) + 1;
      out.excerpts[cls] ??= { job_id: j.job_id, text: excerpt(j.outcome.result) };
      const seen = (out.seen[cls] ??= { first: mtime, last: mtime });
      if (mtime < seen.first) seen.first = mtime;
      if (mtime > seen.last) seen.last = mtime;
    }
  }
  return out;
}

function selfTest() {
  const cases = [
    // positive: each known limit signature lands in its class
    ['Error: Agent error: Your daily usage quota has been exhausted. Visit https://app.devin.ai', 'quota-exhausted'],
    ['API error (status 402 Payment Required): Grok Build usage balance exhausted', 'quota-exhausted'],
    ["error: the argument '--print [<PROMPT>]' cannot be used with '[PATH]...'", 'harness-argv'],
    ['warning: rejected a tool call that requires confirmation. Running in non-interactive', 'harness-noninteractive'],
    ['\ntimed out\n', 'timeout'],
    ['fetch failed', 'control-plane-unreachable'],
    ['HTTP 429 Too Many Requests', 'rate-limited'],
    ["You've hit your 5-hour limit · resets 4:10am (America/New_York)", 'quota-exhausted'],
    ['Your workspace is out of credits. Add credits to continue.', 'quota-exhausted'],
    ["error: unknown option '--exec'", 'harness-argv'],
    ['denied: workspace aura4 not configured locally', 'local-allowlist-denied'],
    ["AntigravityExecutor requires the 'google-antigravity' package.", 'harness-missing-dep'],
    ['Not logged in · Please run /login', 'auth'],
    // negative: ordinary failures must not be counted as limits
    ['AssertionError: expected 3 to equal 4', 'other'],
    ['', 'empty-output'],
    ['the rate of change was computed', 'other'],
  ];
  let fail = 0;
  for (const [text, want] of cases) {
    const got = classify(text);
    const ok = got === want;
    if (!ok) fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${want.padEnd(26)} <- ${JSON.stringify(text.slice(0, 60))}${ok ? '' : ` (got ${got})`}`);
  }
  process.exit(fail ? 1 : 0);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--self-test')) return selfTest();
  const json = argv.includes('--json');
  const si = argv.indexOf('--since');
  const since = si >= 0 ? argv[si + 1] : null;
  const dirs = argv.filter((a, i) => !a.startsWith('--') && (si < 0 || i !== si + 1));
  if (!dirs.length) dirs.push(path.join(os.homedir(), '.local/state/underwright/node'));
  const results = [];
  for (const d of dirs) {
    if (!fs.existsSync(d)) { console.error(`FAIL no such node dir: ${d}`); process.exit(2); }
    results.push(await auditDir(d, since));
  }
  if (json) { console.log(JSON.stringify(results, null, 2)); return; }
  for (const r of results) {
    console.log(`== ${r.dir}  (${r.window.first ?? '?'} -> ${r.window.last ?? '?'})`);
    const t = r.telemetry;
    console.log(`telemetry: polls=${(t['node.poll:empty'] ?? 0) + (t['node.poll:job'] ?? 0)} jobs=${t['node.poll:job'] ?? 0} reauth401=${t['session.reauth:401'] ?? 0} loop.exit=${Object.entries(t).filter(([k]) => k.startsWith('loop.exit')).reduce((a, [, v]) => a + v, 0)}`);
    console.log(`attempts: total=${r.attempts.total} done=${r.attempts.done} failed=${r.attempts.failed} running=${r.attempts.running}`);
    for (const [cls, n] of Object.entries(r.failures).sort((a, b) => b[1] - a[1])) {
      const sn = r.seen[cls];
      console.log(`  ${String(n).padStart(5)}  ${cls.padEnd(26)} ${sn.first.slice(5, 10)}..${sn.last.slice(5, 10)}  e.g. ${r.excerpts[cls].job_id}: ${r.excerpts[cls].text}`);
    }
  }
}

main();
