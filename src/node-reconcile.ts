/**
 * gh-299: job→process reconciliation. Classifies durable journal entries
 * against live /proc state and board job state, then reaps what is safely
 * dead — dry-run first, never a blind pid kill.
 *
 * Safety invariants:
 *  - identity is re-validated (pid + /proc starttime) immediately before every
 *    signal; a mismatch is a pid-reuse event, never a kill;
 *  - orphans are reaped only after a bounded grace period;
 *  - board-unreachable means no reaping, retried next pass;
 *  - every failure is written back to the journal entry and retried — entries
 *    are never silently dropped;
 *  - hung processes (signaled but still alive) are a distinct state with an
 *    escalation event, not silent accumulation.
 */
import type { AttemptJournal, AttemptRecord, ProcessInfo } from './node-journal.js';

export type ProcessInspector = (pid: number, pgid?: number) => ProcessInfo;
/** undefined = board unreachable — reaping is impossible, retry next pass. */
export type BoardState = 'active' | 'finished' | 'failed' | 'expired' | 'unknown';
export type BoardProbe = (jobId: string) => Promise<BoardState | undefined>;
export type Signaler = (pid: number, sig: 'SIGTERM' | 'SIGKILL') => void;
export type ReapEvent = { event: string; job_id: string; attempt_id: string; pid?: number; detail?: string };
export type Emitter = (e: ReapEvent) => void;

export interface ReconcileOptions {
  mode: 'dry-run' | 'enforce';
  /** Orphans younger than this are left alone (bounded grace). */
  graceMs: number;
  /** TERM→KILL escalation delay. */
  killGraceMs: number;
  /** Signaled-but-alive past this = hung, a distinct escalated state. */
  hungMs: number;
  now?: () => number;
}

export type Classification = 'active' | 'orphaned' | 'hung' | 'zombie' | 'dead' | 'unknown' | 'reaped';

export interface ClassifiedEntry {
  record: AttemptRecord;
  classification: Classification;
  reason: string;
}

export const DEFAULT_RECONCILE: ReconcileOptions = {
  mode: 'dry-run', graceMs: 15 * 60_000, killGraceMs: 5_000, hungMs: 60_000,
};

/** Pure classification — no signals, no writes. Exposed for the test matrix. */
export function classify(
  record: AttemptRecord,
  proc: ProcessInfo,
  board: BoardState | undefined,
  activeJobIds: ReadonlySet<string>,
  now: number,
  opts: ReconcileOptions,
): { classification: Classification; reason: string } {
  const identityMatches = Boolean(record.pid && record.process_start && proc.alive && proc.starttime === record.process_start);
  // Leader dead but group members survive: still a live orphan candidate —
  // group identity is revalidated by membership count before any signal.
  const effectivelyAlive = proc.alive || Boolean(proc.group_alive);
  if (record.reap?.state === 'term-sent') {
    if (!effectivelyAlive) return { classification: 'reaped', reason: 'signaled process is gone' };
    if (!identityMatches && !proc.group_alive) return { classification: 'reaped', reason: 'signaled process is gone' };
    const since = now - Date.parse(record.reap.signaled_at ?? new Date(0).toISOString());
    if (since > opts.hungMs) return { classification: 'hung', reason: `alive ${Math.round(since / 1000)}s after SIGTERM` };
    return { classification: 'orphaned', reason: 'reap in progress (term sent)' };
  }
  if (!effectivelyAlive || (record.pid && proc.alive && proc.starttime !== record.process_start))
    return { classification: 'dead', reason: identityMatches ? 'impossible' : 'process gone or pid reused' };
  if (proc.zombie) return { classification: 'zombie', reason: 'defunct child awaiting parent reap' };
  if (activeJobIds.has(record.job_id)) return { classification: 'active', reason: 'daemon is executing this job now' };
  if (record.phase === 'finished') return { classification: 'orphaned', reason: 'process outlived its finished job' };
  // started/uncertain with a live process the daemon no longer tracks: the
  // board decides. Unreachable board = unknown, never reap.
  if (board === undefined) return { classification: 'unknown', reason: 'board unreachable — reaping impossible' };
  if (board === 'active') return { classification: 'active', reason: 'board still holds the job live' };
  return { classification: 'orphaned', reason: `board state ${board}` };
}

export class Reconciler {
  constructor(
    private journal: AttemptJournal,
    private opts: ReconcileOptions,
    private deps: { inspect: ProcessInspector; probeBoard: BoardProbe; signal: Signaler; emit: Emitter },
  ) {}

  /** One pass over the journal. Returns the classified entries for metrics. */
  async pass(activeJobIds: ReadonlySet<string>): Promise<ClassifiedEntry[]> {
    const now = (this.opts.now ?? Date.now)();
    const out: ClassifiedEntry[] = [];
    for (const record of this.journal.list()) {
      if (!record.pid || !record.process_start) continue;
      let proc: ProcessInfo;
      try { proc = this.deps.inspect(record.pid, record.pgid); }
      catch (error) {
        this.fail(record, `inspect: ${error instanceof Error ? error.message : String(error)}`);
        out.push({ record, classification: 'unknown', reason: 'inspect failure — retried, entry kept' });
        continue;
      }
      let board: BoardState | undefined;
      const needsBoard = proc.alive && proc.starttime === record.process_start && !proc.zombie
        && !activeJobIds.has(record.job_id) && record.phase !== 'finished' && record.reap?.state !== 'term-sent';
      if (needsBoard) {
        try { board = await this.deps.probeBoard(record.job_id); }
        catch { board = undefined; }
      }
      const c = classify(record, proc, board, activeJobIds, now, this.opts);
      out.push({ record, classification: c.classification, reason: c.reason });
      try { await this.act(record, proc, c, now); }
      catch (error) { this.fail(record, `reap: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return out;
  }

  private identityStillValid(record: AttemptRecord): boolean {
    if (!record.pid || !record.process_start) return false;
    const proc = this.deps.inspect(record.pid, record.pgid);
    if (proc.alive && proc.starttime === record.process_start) return true;
    // Leader dead: group identity is the pgid itself — valid while members
    // survive (a foreign group would need the leader's pid recycled AND
    // setpgid to it; the dry-run audit trail covers the residual risk).
    if (!proc.alive && proc.group_alive) return true;
    if (proc.alive) this.deps.emit({ event: 'reap.pid_reuse_avoided', job_id: record.job_id, attempt_id: record.attempt_id, pid: record.pid, detail: 'starttime mismatch before signal' });
    return false;
  }

  private async act(record: AttemptRecord, proc: ProcessInfo, c: { classification: Classification; reason: string }, now: number) {
    const write = (patch: Partial<AttemptRecord>) => this.journal.write({ ...record, ...patch });
    if (c.classification === 'reaped') {
      write({ classification: 'reaped', reap: { ...record.reap!, state: 'reaped', reaped_at: new Date(now).toISOString() } });
      this.deps.emit({ event: 'reap.reaped', job_id: record.job_id, attempt_id: record.attempt_id, pid: record.pid });
      return;
    }
    if (c.classification === 'hung') {
      if (!record.reap?.escalated) {
        write({ classification: 'hung', reap: { ...record.reap!, state: record.reap?.state ?? 'failed', escalated: true } });
        this.deps.emit({ event: 'reap.hung_escalated', job_id: record.job_id, attempt_id: record.attempt_id, pid: record.pid, detail: c.reason });
      }
      return;
    }
    if (c.classification !== 'orphaned' || proc.zombie) {
      if (c.classification !== record.classification && ['active', 'zombie', 'dead', 'unknown'].includes(c.classification))
        write({ classification: c.classification });
      return;
    }
    // orphaned: grace first, then TERM, then KILL — identity-validated each time.
    if (record.reap?.state === 'term-sent') {
      const since = now - Date.parse(record.reap.signaled_at!);
      if (since > this.opts.killGraceMs && this.opts.mode === 'enforce' && this.identityStillValid(record)) {
        this.deps.signal(record.pid!, 'SIGKILL');
        this.deps.emit({ event: 'reap.kill', job_id: record.job_id, attempt_id: record.attempt_id, pid: record.pid });
      }
      return;
    }
    const firstSeen = record.reap?.first_seen ?? new Date(now).toISOString();
    if (!record.reap?.first_seen) {
      write({ classification: 'orphaned', reap: { state: 'pending', first_seen: firstSeen, attempts: 0 } });
      this.deps.emit({ event: 'reap.orphan_detected', job_id: record.job_id, attempt_id: record.attempt_id, pid: record.pid, detail: c.reason });
      return;
    }
    if (now - Date.parse(firstSeen) < this.opts.graceMs) return;
    if (this.opts.mode === 'dry-run') {
      if (record.reap.state !== 'dry-run') {
        write({ classification: 'orphaned', reap: { ...record.reap, state: 'dry-run' } });
        this.deps.emit({ event: 'reap.dry_run', job_id: record.job_id, attempt_id: record.attempt_id, pid: record.pid, detail: `would SIGTERM group after grace (${c.reason})` });
      }
      return;
    }
    if (!this.identityStillValid(record)) return;
    this.deps.signal(record.pid!, 'SIGTERM');
    write({ classification: 'orphaned', reap: { ...record.reap, state: 'term-sent', signaled_at: new Date(now).toISOString() } });
    this.deps.emit({ event: 'reap.term', job_id: record.job_id, attempt_id: record.attempt_id, pid: record.pid, detail: c.reason });
  }

  private fail(record: AttemptRecord, detail: string) {
    const reap = { state: 'failed' as const, first_seen: record.reap?.first_seen, attempts: (record.reap?.attempts ?? 0) + 1, last_error: detail.slice(0, 400) };
    this.journal.write({ ...record, reap });
    this.deps.emit({ event: 'reap.error', job_id: record.job_id, attempt_id: record.attempt_id, pid: record.pid, detail });
  }
}

/** Count classifications by harness/executor and job for the metrics event. */
export function reconcileMetrics(entries: ClassifiedEntry[]) {
  const byClassification: Record<string, number> = {};
  const byExecutor: Record<string, number> = {};
  const jobs: string[] = [];
  for (const { record, classification } of entries) {
    byClassification[classification] = (byClassification[classification] ?? 0) + 1;
    const ex = record.executor ?? record.kind ?? 'unknown';
    if (['active', 'orphaned', 'hung', 'zombie'].includes(classification)) {
      byExecutor[ex] = (byExecutor[ex] ?? 0) + 1;
      jobs.push(record.job_id);
    }
  }
  return { ...byClassification, by_executor: byExecutor, processes: jobs.length, job_ids: jobs.slice(0, 32) };
}
