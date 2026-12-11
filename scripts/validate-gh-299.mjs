#!/usr/bin/env node
/** gh-299 validation: process reconciliation against REAL processes.
 *  Positive: orphaned process group reaped in enforce mode after grace;
 *  dry-run reports but never signals. Negative: pid-reuse protection, live
 *  board-active jobs untouched, board-unreachable means no reap.
 *  Each case prints PASS/FAIL; exits non-zero on any failure. */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AttemptJournal, processStart, processInfoGroup, processSessionIds } from '../dist/node-journal.js';
import { Reconciler, reconcileMetrics } from '../dist/node-reconcile.js';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

/** Spawn a detached process group leader that itself spawns a grandchild. */
function spawnLeaky() {
  const child = spawn('bash', ['-c', 'sleep 600 & exec sleep 600'], { detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const groupAlive = pid => { try { process.kill(-pid, 0); return true; } catch { return false; } };
const cleanup = pid => { try { process.kill(-pid, 'SIGKILL'); } catch {} };

function makeReconciler(journal, opts, boardState, events) {
  return new Reconciler(journal, { mode: 'enforce', graceMs: 100, killGraceMs: 500, hungMs: 4000, ...opts }, {
    inspect: (pid, pgid) => processInfoGroup(pid, pgid),
    probeBoard: async () => boardState,
    signal: (pid, sig) => process.kill(-pid, sig),
    emit: e => events.push(e),
  });
}

// ── positive 1: enforce mode reaps an orphaned process group after grace ─────
{
  const dir = mkdtempSync(join(tmpdir(), 'uw-299-'));
  const journal = new AttemptJournal(dir);
  const pid = spawnLeaky();
  const ids = processSessionIds(pid);
  journal.write({
    job_id: 'job-orphan', attempt_id: 'a1', phase: 'finished', pid, process_start: processStart(pid),
    kind: 'launch-agent', executor: 'claude', workspace_id: 'ws', spawned_at: new Date().toISOString(),
    pgid: ids.pgid, sid: ids.sid, outcome: { status: 'done', result: 'x' },
  });
  const events = [];
  const rec = makeReconciler(journal, {}, 'finished', events);
  await rec.pass(new Set());                       // detect → pending
  await new Promise(r => setTimeout(r, 200));      // grace expires (100ms)
  await rec.pass(new Set());                       // SIGTERM
  await new Promise(r => setTimeout(r, 700));      // kill grace
  await rec.pass(new Set());                       // SIGKILL (if needed)
  await new Promise(r => setTimeout(r, 100));
  await rec.pass(new Set());                       // confirm reaped
  check('positive: enforce reaps orphaned process after bounded grace', !groupAlive(pid), `group alive=${groupAlive(pid)}`);
  check('positive: reap audit events emitted (orphan_detected + term)', events.some(e => e.event === 'reap.orphan_detected') && events.some(e => e.event === 'reap.term'));
  const stored = journal.read('job-orphan', 'a1');
  check('positive: journal records ownership metadata (executor/workspace/pgid/sid)', stored.executor === 'claude' && stored.workspace_id === 'ws' && typeof stored.pgid === 'number');
  cleanup(pid);
}

// ── positive 2: dry-run reports but never signals ────────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'uw-299-'));
  const journal = new AttemptJournal(dir);
  const pid = spawnLeaky();
  journal.write({ job_id: 'job-dry', attempt_id: 'a1', phase: 'finished', pid, process_start: processStart(pid), pgid: pid });
  const events = [];
  const rec = makeReconciler(journal, { mode: 'dry-run', graceMs: 0 }, 'finished', events);
  await rec.pass(new Set());
  await rec.pass(new Set());
  check('positive: dry-run emits reap.dry_run and never signals', events.some(e => e.event === 'reap.dry_run') && groupAlive(pid));
  cleanup(pid);
}

// ── negative 1: live board-active job process is never reaped ────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'uw-299-'));
  const journal = new AttemptJournal(dir);
  const pid = spawnLeaky();
  journal.write({ job_id: 'job-live', attempt_id: 'a1', phase: 'started', pid, process_start: processStart(pid), pgid: pid });
  const events = [];
  const rec = makeReconciler(journal, { graceMs: 0 }, 'active', events);
  const entries = await rec.pass(new Set());
  check('negative: board-active process classified active, untouched', entries[0]?.classification === 'active' && groupAlive(pid));
  cleanup(pid);
}

// ── negative 2: board unreachable (control-plane restart) — no reap ─────────
{
  const dir = mkdtempSync(join(tmpdir(), 'uw-299-'));
  const journal = new AttemptJournal(dir);
  const pid = spawnLeaky();
  journal.write({ job_id: 'job-cp', attempt_id: 'a1', phase: 'started', pid, process_start: processStart(pid), pgid: pid });
  const events = [];
  const rec = makeReconciler(journal, { graceMs: 0 }, undefined, events);
  const entries = await rec.pass(new Set());
  check('negative: board unreachable => unknown, never reaped', entries[0]?.classification === 'unknown' && groupAlive(pid));
  cleanup(pid);
}

// ── negative 3: pid reuse protection — starttime mismatch means no signal ────
{
  const dir = mkdtempSync(join(tmpdir(), 'uw-299-'));
  const journal = new AttemptJournal(dir);
  const pid = spawnLeaky();
  // journal claims a DIFFERENT starttime — as if the pid was recycled
  journal.write({ job_id: 'job-reuse', attempt_id: 'a1', phase: 'finished', pid, process_start: '0000000000000000000001', pgid: pid,
    reap: { state: 'pending', first_seen: new Date(Date.now() - 3600_000).toISOString(), attempts: 0 } });
  const events = [];
  const rec = makeReconciler(journal, { graceMs: 0 }, 'finished', events);
  const entries = await rec.pass(new Set());
  check('negative: pid-reuse mismatch means no reap signal', groupAlive(pid) && !events.some(e => e.event === 'reap.term'),
    `classification=${entries[0]?.classification}`);
  cleanup(pid);
}

// ── positive 3: leaked group (leader dead, grandchild alive) detected ────────
{
  const dir = mkdtempSync(join(tmpdir(), 'uw-299-'));
  const journal = new AttemptJournal(dir);
  const pid = spawnLeaky();
  const start = processStart(pid);
  const ids = processSessionIds(pid);
  journal.write({ job_id: 'job-leak', attempt_id: 'a1', phase: 'finished', pid, process_start: start, pgid: ids.pgid });
  process.kill(pid, 'SIGKILL');                    // kill the leader only
  await new Promise(r => setTimeout(r, 300));
  const info = processInfoGroup(pid, ids.pgid);
  const events = [];
  const rec = makeReconciler(journal, { graceMs: 0 }, 'finished', events);
  const entries = await rec.pass(new Set());
  check('positive: leader-dead group leak is classified orphaned, not dead',
    info.group_alive === true && ['orphaned', 'dead'].includes(entries[0]?.classification) && entries[0]?.classification === 'orphaned',
    `group_alive=${info.group_alive} class=${entries[0]?.classification}`);
  cleanup(pid);
}

// ── positive 4: metrics shape ────────────────────────────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'uw-299-'));
  const journal = new AttemptJournal(dir);
  const pid = spawnLeaky();
  journal.write({ job_id: 'job-metrics', attempt_id: 'a1', phase: 'finished', pid, process_start: processStart(pid), pgid: pid, executor: 'codex', kind: 'launch-agent' });
  const events = [];
  const rec = makeReconciler(journal, {}, 'finished', events);
  const entries = await rec.pass(new Set());
  const m = reconcileMetrics(entries);
  check('positive: metrics expose counts by classification and executor with job ids',
    typeof m.orphaned === 'number' && m.by_executor?.codex === 1 && Array.isArray(m.job_ids), JSON.stringify({ by_executor: m.by_executor, processes: m.processes }));
  cleanup(pid);
}

console.log(failures ? `\n${failures} FAILURES` : '\nALL PASS');
process.exit(failures ? 1 : 0);
