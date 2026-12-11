/** gh-299: reconciliation matrix — executor exit, node restart, control-plane
 *  restart, orphaned sessions, pid-reuse protection, hung escalation, and
 *  cleanup after normal completion. All process/board/signal interactions are
 *  faked; classification is pure and the reaper is dry-run by default. */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AttemptJournal, type AttemptRecord } from '../src/node-journal.js';
import { classify, Reconciler, reconcileMetrics, DEFAULT_RECONCILE, type ReconcileOptions, type ReapEvent } from '../src/node-reconcile.js';

const NOW = Date.parse('2026-12-03T22:00:00Z');
const iso = (msBeforeNow: number) => new Date(NOW - msBeforeNow).toISOString();

function harness(overrides: {
  records?: Partial<AttemptRecord>[];
  proc?: { alive?: boolean; zombie?: boolean; starttime?: string };
  board?: 'active' | 'finished' | 'failed' | 'expired' | 'unknown' | undefined;
  opts?: Partial<ReconcileOptions>;
  active?: string[];
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'uw-reconcile-'));
  const journal = new AttemptJournal(dir);
  const events: ReapEvent[] = [];
  const signals: { pid: number; sig: string }[] = [];
  const records = (overrides.records ?? [{}]).map((r, i) => ({
    job_id: `job-${i}`, attempt_id: `att-${i}`, phase: 'finished' as const,
    pid: 1000 + i, process_start: '99999', executor: 'claude', kind: 'launch-agent',
    ...r,
  })) as AttemptRecord[];
  for (const r of records) journal.write(r);
  const inspect = () => ({ alive: true, zombie: false, starttime: '99999', state: 'S', ...(overrides.proc ?? {}) });
  const probeBoard = async () => overrides.board;
  const opts: ReconcileOptions = { ...DEFAULT_RECONCILE, now: () => NOW, ...(overrides.opts ?? {}) };
  const rec = new Reconciler(journal, opts, {
    inspect, probeBoard,
    signal: (pid, sig) => signals.push({ pid, sig }),
    emit: e => events.push(e),
  });
  return { journal, rec, events, signals, records };
}

describe('classify (pure)', () => {
  const base: AttemptRecord = { job_id: 'j', attempt_id: 'a', phase: 'finished', pid: 1, process_start: '100' };
  const opts = { ...DEFAULT_RECONCILE };
  it('active when the daemon is executing the job now', () => {
    expect(classify({ ...base, phase: 'started' }, { alive: true, zombie: false, starttime: '100' }, 'finished', new Set(['j']), NOW, opts).classification).toBe('active');
  });
  it('orphaned when process outlives a finished job', () => {
    expect(classify(base, { alive: true, zombie: false, starttime: '100' }, undefined, new Set(), NOW, opts).classification).toBe('orphaned');
  });
  it('unknown when the board is unreachable — never reaped', () => {
    expect(classify({ ...base, phase: 'started' }, { alive: true, zombie: false, starttime: '100' }, undefined, new Set(), NOW, opts).classification).toBe('unknown');
  });
  it('orphaned when the board says the job is finished/failed/expired/unknown', () => {
    for (const board of ['finished', 'failed', 'expired', 'unknown'] as const)
      expect(classify({ ...base, phase: 'started' }, { alive: true, zombie: false, starttime: '100' }, board, new Set(), NOW, opts).classification).toBe('orphaned');
  });
  it('active when the board still holds the job live', () => {
    expect(classify({ ...base, phase: 'started' }, { alive: true, zombie: false, starttime: '100' }, 'active', new Set(), NOW, opts).classification).toBe('active');
  });
  it('zombie for defunct processes', () => {
    expect(classify(base, { alive: true, zombie: true, starttime: '100' }, undefined, new Set(), NOW, opts).classification).toBe('zombie');
  });
  it('dead when the process is gone or the pid was reused', () => {
    expect(classify(base, { alive: false, zombie: false }, undefined, new Set(), NOW, opts).classification).toBe('dead');
    expect(classify(base, { alive: true, zombie: false, starttime: 'DIFFERENT' }, undefined, new Set(), NOW, opts).classification).toBe('dead');
  });
  it('hung when still alive past hungMs after SIGTERM', () => {
    const rec = { ...base, reap: { state: 'term-sent' as const, signaled_at: iso(120_000) } };
    expect(classify(rec, { alive: true, zombie: false, starttime: '100' }, undefined, new Set(), NOW, opts).classification).toBe('hung');
  });
  it('reaped when a term-sent process is gone', () => {
    const rec = { ...base, reap: { state: 'term-sent' as const, signaled_at: iso(2_000) } };
    expect(classify(rec, { alive: false, zombie: false }, undefined, new Set(), NOW, opts).classification).toBe('reaped');
  });
});

describe('reaper passes', () => {
  it('normal completion: dead process of a finished job needs no action', async () => {
    const h = harness({ proc: { alive: false } });
    const entries = await h.rec.pass(new Set());
    expect(entries[0].classification).toBe('dead');
    expect(h.signals).toEqual([]);
  });

  it('orphan grace: young orphans are marked pending but not signaled', async () => {
    const h = harness({ opts: { mode: 'enforce' } });
    await h.rec.pass(new Set());
    expect(h.signals).toEqual([]);
    const stored = h.journal.read('job-0', 'att-0')!;
    expect(stored.classification).toBe('orphaned');
    expect(stored.reap?.state).toBe('pending');
    expect(h.events.map(e => e.event)).toContain('reap.orphan_detected');
  });

  it('dry-run: expired-grace orphans are reported, never signaled', async () => {
    const h = harness({
      records: [{ reap: { state: 'pending', first_seen: iso(20 * 60_000), attempts: 0 } }],
      opts: { mode: 'dry-run' },
    });
    await h.rec.pass(new Set());
    expect(h.signals).toEqual([]);
    expect(h.events.map(e => e.event)).toContain('reap.dry_run');
  });

  it('enforce: expired-grace orphans get SIGTERM after identity re-validation', async () => {
    const h = harness({
      records: [{ reap: { state: 'pending', first_seen: iso(20 * 60_000), attempts: 0 } }],
      opts: { mode: 'enforce' },
    });
    await h.rec.pass(new Set());
    expect(h.signals).toEqual([{ pid: 1000, sig: 'SIGTERM' }]);
    expect(h.journal.read('job-0', 'att-0')!.reap?.state).toBe('term-sent');
    expect(h.events.map(e => e.event)).toContain('reap.term');
  });

  it('pid reuse protection: no signal when the starttime no longer matches', async () => {
    const h = harness({
      records: [{ reap: { state: 'pending', first_seen: iso(20 * 60_000), attempts: 0 } }],
      proc: { starttime: 'REUSED-PID' },
      opts: { mode: 'enforce' },
    });
    await h.rec.pass(new Set());
    expect(h.signals).toEqual([]);
    // classified dead (pid reused), and no reap was attempted
    expect(h.events.filter(e => e.event === 'reap.term')).toEqual([]);
  });

  it('term-sent escalation: SIGKILL after killGraceMs, hung escalation after hungMs', async () => {
    const h = harness({
      records: [{ reap: { state: 'term-sent', signaled_at: iso(30_000), first_seen: iso(40_000), attempts: 0 } }],
      opts: { mode: 'enforce', killGraceMs: 5_000, hungMs: 60_000 },
    });
    await h.rec.pass(new Set());
    expect(h.signals).toEqual([{ pid: 1000, sig: 'SIGKILL' }]);
    // hung: past hungMs, still alive
    const h2 = harness({
      records: [{ reap: { state: 'term-sent', signaled_at: iso(120_000), first_seen: iso(130_000), attempts: 0 } }],
      opts: { mode: 'enforce', killGraceMs: 5_000, hungMs: 60_000 },
    });
    await h2.rec.pass(new Set());
    expect(h2.events.map(e => e.event)).toContain('reap.hung_escalated');
    expect(h2.journal.read('job-0', 'att-0')!.classification).toBe('hung');
    expect(h2.journal.read('job-0', 'att-0')!.reap?.escalated).toBe(true);
  });

  it('reaped: process gone after term-sent closes the loop with an audit event', async () => {
    const h = harness({
      records: [{ reap: { state: 'term-sent', signaled_at: iso(10_000), first_seen: iso(20_000), attempts: 0 } }],
      proc: { alive: false },
    });
    await h.rec.pass(new Set());
    expect(h.events.map(e => e.event)).toContain('reap.reaped');
    expect(h.journal.read('job-0', 'att-0')!.reap?.state).toBe('reaped');
  });

  it('control-plane restart: board unreachable means no reaping, retried visibly', async () => {
    const h = harness({
      records: [{ phase: 'started', reap: { state: 'pending', first_seen: iso(20 * 60_000), attempts: 0 } }],
      board: undefined,
      opts: { mode: 'enforce' },
    });
    const entries = await h.rec.pass(new Set());
    expect(entries[0].classification).toBe('unknown');
    expect(h.signals).toEqual([]);
  });

  it('executor exit/node restart: started phase + dead process is not an orphan', async () => {
    const h = harness({ records: [{ phase: 'started' }], proc: { alive: false } });
    const entries = await h.rec.pass(new Set());
    expect(entries[0].classification).toBe('dead');
    expect(h.signals).toEqual([]);
  });

  it('inspect failure is recorded on the entry and retried — never dropped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uw-reconcile-'));
    const journal = new AttemptJournal(dir);
    journal.write({ job_id: 'j', attempt_id: 'a', phase: 'finished', pid: 42, process_start: '1' });
    const events: ReapEvent[] = [];
    const rec = new Reconciler(journal, { ...DEFAULT_RECONCILE, now: () => NOW }, {
      inspect: () => { throw new Error('proc read failed'); },
      probeBoard: async () => 'finished',
      signal: () => {},
      emit: e => events.push(e),
    });
    const entries = await rec.pass(new Set());
    expect(entries[0].classification).toBe('unknown');
    const stored = journal.read('j', 'a')!;
    expect(stored.reap?.attempts).toBe(1);
    expect(stored.reap?.last_error).toContain('proc read failed');
    expect(events.map(e => e.event)).toContain('reap.error');
    // second pass retries and increments
    await rec.pass(new Set());
    expect(journal.read('j', 'a')!.reap?.attempts).toBe(2);
  });

  it('metrics: counts by classification and executor with job ids', async () => {
    const h = harness({
      records: [
        { job_id: 'job-a', attempt_id: 'att-a', pid: 2000, executor: 'claude' },
        { job_id: 'job-b', attempt_id: 'att-b', pid: 2001, executor: 'codex', reap: { state: 'term-sent', signaled_at: iso(120_000), first_seen: iso(130_000) } },
      ],
    });
    const entries = await h.rec.pass(new Set());
    const m = reconcileMetrics(entries);
    expect(m.orphaned).toBeGreaterThanOrEqual(1);
    expect(m.hung).toBe(1);
    expect(m.by_executor.claude).toBe(1);
    expect(m.by_executor.codex).toBe(1);
    expect(m.processes).toBe(2);
  });

  it('entries without a pid are skipped (provision/configure jobs)', async () => {
    const h = harness({ records: [{ pid: undefined, process_start: undefined }] });
    const entries = await h.rec.pass(new Set());
    expect(entries).toEqual([]);
  });
});

// gh-299: board-side job status endpoint backing the reconciliation probe.
describe('nodeJobStatus (board state probe)', () => {
  it('maps job state for the owning node; other nodes see unknown', async () => {
    const { SqliteStore } = await import('../src/store.js');
    const { createHash, randomBytes } = await import('node:crypto');
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    const dir = mkdtempSync(join(tmpdir(), 'uw-299-store-'));
    const store: any = new SqliteStore(join(dir, 'store.db'));
    const enroll = async (name: string) => {
      const secret = randomBytes(32).toString('hex');
      const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: 'linux', arch: 'x64' });
      await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ['run-script'], workspace_ids: ['ws-1'] }, 'admin');
      const issued = await store.exchangeNodeEnrollment(e.id, secret);
      const session = await store.startNodeSession(issued.token);
      return { ...issued, session };
    };
    const a = await enroll('a'), b = await enroll('b');
    const job = await store.submitNodeTask({ target_node_id: a.node_id, node_spec: { version: 1, kind: 'run-script', workspace_id: 'ws-1', payload: { argv: ['true'] } }, agent_id: 'test' });

    // queued job → expired (not yet running — nothing is actively executing)
    expect((await store.nodeJobStatus(a.token, job.id)).state).toBe('expired');
    // other node's view: unknown (no cross-node leakage)
    expect((await store.nodeJobStatus(b.token, job.id)).state).toBe('unknown');
    // missing job: unknown
    expect((await store.nodeJobStatus(a.token, 'job-00000000')).state).toBe('unknown');

    // leased running job with a live lease → active
    const leased = await store.pollNodeJob(a.token, a.session.session_id, 0);
    expect((await store.nodeJobStatus(a.token, leased.id)).state).toBe('active');

    // finished → finished; failed → failed
    await store.finishNodeJob(a.token, a.session.session_id, leased.id, leased.lease_token, 'done', 'ok');
    expect((await store.nodeJobStatus(a.token, leased.id)).state).toBe('finished');

    const job2 = await store.submitNodeTask({ target_node_id: a.node_id, node_spec: { version: 1, kind: 'run-script', workspace_id: 'ws-1', payload: { argv: ['true'] } }, agent_id: 'test' });
    const leased2 = await store.pollNodeJob(a.token, a.session.session_id, 0);
    await store.finishNodeJob(a.token, a.session.session_id, leased2.id, leased2.lease_token, 'failed', 'no');
    expect((await store.nodeJobStatus(a.token, leased2.id)).state).toBe('failed');
    expect(job2.id).toBeTruthy();

    // malformed credential → error, not a state
    expect((await store.nodeJobStatus('not-a-token', job.id)).error).toBeTruthy();
    store.close();
  });
});
