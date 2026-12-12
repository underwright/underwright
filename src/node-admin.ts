/**
 * gh-252: failsafe remote-control channel for node daemons.
 *
 * A `daemon-admin` job is an op the daemon executes against itself — not a
 * spawned child — so it works even when the executor config, harnesses,
 * workspaces or quota are the broken thing. Shared by both stores (submit
 * gate) and the daemon (payload schema, lock liveness, report collection).
 */
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { executorConfigSchema } from './node-executors.js';
import { NODE_ADMIN_DEDUPE_PREFIX, NODE_ADMIN_OPS, type NodeAdminOp } from './node-protocol.js';
import { processStart } from './node-journal.js';
import { secureDirectory } from './node-client.js';

export const adminPayloadSchema = z.discriminatedUnion('op', [
  /** Write + hot-reload a new node-executors.json (same path as configure-node). */
  z.object({ op: z.literal('update-config'), config: z.lazy(() => executorConfigSchema) }).strict(),
  /** Exit and come back: systemd restarts the unit; otherwise the CLI re-execs. */
  z.object({ op: z.literal('restart-self') }).strict(),
  /** Rotate the credential now and/or repoint the daemon at a new control-plane
   *  origin. The credential itself never travels in the payload. */
  z.object({
    op: z.literal('re-enroll'),
    rotate: z.boolean().default(false),
    url: z.string().url().max(2048).optional(),
  }).strict().refine(v => v.rotate || v.url, { message: 're-enroll needs rotate:true and/or url' }),
  /** Verify daemon.lock ownership/liveness; reap a lock not owned by a live daemon. */
  z.object({ op: z.literal('clear-lock') }).strict(),
  /** Dump version, config hash, unit, journal tail and capability state. */
  z.object({ op: z.literal('report'), journal_lines: z.number().int().min(0).max(200).default(50) }).strict(),
]);
export type AdminPayload = z.output<typeof adminPayloadSchema>;

/** Submit-side gate shared by both stores: admin scope, explicit target, a
 *  well-formed payload. Policy (allowed_admin_ops) is checked separately by
 *  nodeSpecAllowed at submit and again at lease time. */
export function checkAdminOp(spec: { kind: string; payload?: Record<string, unknown> }, targetNodeId: string | undefined, agentId: string | undefined):
  { error: string; status_code: number; issues?: { path: string; message: string }[] } | { op: NodeAdminOp; summary: Record<string, unknown> } {
  if ((agentId ?? 'admin') !== 'admin') return { error: 'daemon-admin requires admin scope', status_code: 403 };
  if (!targetNodeId) return { error: 'daemon-admin requires an explicit target_node_id', status_code: 400 };
  const parsed = adminPayloadSchema.safeParse(spec.payload);
  if (!parsed.success) return { error: 'invalid daemon-admin payload', status_code: 400, issues: parsed.error.issues.slice(0, 20).map(i => ({ path: i.path.join('.'), message: i.message })) };
  const p = parsed.data;
  const summary: Record<string, unknown> =
    p.op === 'update-config' ? { sections: Object.keys(p.config).sort() }
    : p.op === 're-enroll' ? { rotate: p.rotate, url: p.url ?? null }
    : p.op === 'report' ? { journal_lines: p.journal_lines } : {};
  return { op: p.op, summary };
}

/** Audit payload for a finished admin op: the op plus the scalar receipt
 *  fields (bounded — the receipt itself already lives on the job row). */
export function adminFinishAudit(jobId: string, spec: any, meta: Record<string, unknown> | undefined): Record<string, unknown> {
  const scalars = Object.fromEntries(Object.entries(meta ?? {})
    .filter(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
    .slice(0, 16).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 256) : v]));
  return { job_id: jobId, op: typeof spec?.payload?.op === 'string' ? spec.payload.op : null, ...scalars };
}

/** The dedupe key that marks (and dedupes) a queued admin op. */
export const adminDedupeKey = (key: string) => NODE_ADMIN_DEDUPE_PREFIX + key;
export const isAdminOp = (op: unknown): op is NodeAdminOp => typeof op === 'string' && (NODE_ADMIN_OPS as readonly string[]).includes(op);

// ── daemon.lock liveness ────────────────────────────────────────────────────

export interface DaemonLockOwner { pid: number; process_start?: string; started_at?: string }
export interface LockInspection { path: string; exists: boolean; owner?: DaemonLockOwner; alive: boolean; reason: string }

function readLockOwner(path: string): DaemonLockOwner | undefined {
  let raw: string;
  try { raw = readFileSync(path, 'utf8').trim(); } catch { return undefined; }
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === 'object' && Number.isInteger(j.pid) && j.pid > 0) return { pid: j.pid, process_start: typeof j.process_start === 'string' ? j.process_start : undefined, started_at: j.started_at };
    if (Number.isInteger(j) && j > 0) return { pid: j }; // legacy: bare pid
  } catch { /* unparseable */ }
  return undefined;
}

/** Is the recorded owner a live process — and the same process that wrote the
 *  lock? A bare PID check is not enough: after a reboot or container restart
 *  the PID is recycled (in a container the daemon is often PID 1 every time),
 *  so the lock would refuse to start forever. */
export function lockOwnerAlive(owner: DaemonLockOwner | undefined, self = process.pid): { alive: boolean; reason: string } {
  if (!owner) return { alive: false, reason: 'unreadable' };
  if (owner.pid === self) return { alive: false, reason: 'own_pid_recycled' };
  try { process.kill(owner.pid, 0); }
  catch (e: any) { if (e?.code === 'ESRCH') return { alive: false, reason: 'pid_dead' }; /* EPERM: exists, other user */ }
  if (owner.process_start) {
    const current = processStart(owner.pid);
    if (current !== undefined && current !== owner.process_start) return { alive: false, reason: 'pid_recycled' };
  }
  return { alive: true, reason: 'live' };
}

/** Lock paths this process currently holds. A lock carrying our own PID that
 *  is NOT in here was written by a previous incarnation (recycled PID). */
const heldLocks = new Set<string>();

export function inspectDaemonLock(dir: string, self = process.pid): LockInspection {
  const path = join(dir, 'daemon.lock');
  if (!existsSync(path)) return { path, exists: false, alive: false, reason: 'absent' };
  const owner = readLockOwner(path);
  if (owner?.pid === self && self === process.pid && heldLocks.has(path)) return { path, exists: true, owner, alive: true, reason: 'held_by_self' };
  return { path, exists: true, owner, ...lockOwnerAlive(owner, self) };
}

function writeLock(path: string) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify({ pid: process.pid, process_start: processStart(process.pid), started_at: new Date().toISOString() })); }
  finally { closeSync(fd); }
}

/** Take daemon.lock, reaping it when its owner is dead or recycled. Returns
 *  the release function; throws when a live daemon holds it. */
export function acquireDaemonLock(dir: string, log: (msg: string) => void = m => console.error(m)): () => void {
  secureDirectory(dir);
  const path = join(dir, 'daemon.lock');
  const seen = inspectDaemonLock(dir);
  if (seen.exists) {
    if (seen.alive) throw new Error(`node daemon already running (pid ${seen.owner?.pid})`);
    log(`[underwright-node] reaping stale daemon.lock (pid ${seen.owner?.pid ?? '?'}: ${seen.reason})`);
    try { unlinkSync(path); } catch { /* raced */ }
  }
  try { writeLock(path); }
  catch (e: any) { if (e?.code === 'EEXIST') throw new Error('node daemon already running (lock raced)'); throw e; }
  heldLocks.add(path);
  return () => {
    heldLocks.delete(path);
    // Only remove a lock we still own — never another daemon's.
    if (readLockOwner(path)?.pid === process.pid) { try { unlinkSync(path); } catch { /* shutdown */ } }
  };
}

/** clear-lock admin op, run by the live daemon: confirm it owns daemon.lock;
 *  if the file is missing, clobbered or owned by a dead/recycled PID, reap it
 *  and re-take it so a second daemon cannot start against this state dir. */
export function clearDaemonLock(dir: string): { action: 'kept' | 'reclaimed' | 'refused'; before: LockInspection; after: LockInspection } {
  const before = inspectDaemonLock(dir);
  if (before.reason === 'held_by_self') return { action: 'kept', before, after: before };
  if (before.exists && before.alive) return { action: 'refused', before, after: before };
  if (before.exists) { try { unlinkSync(before.path); } catch { /* raced */ } }
  try { writeLock(before.path); heldLocks.add(before.path); } catch { /* raced by another starter */ }
  return { action: 'reclaimed', before, after: inspectDaemonLock(dir) };
}

// ── report ───────────────────────────────────────────────────────────────────

/** The systemd unit this process runs under, if any (cgroup v1/v2). */
export function systemdUnit(): string | null {
  try {
    const m = readFileSync('/proc/self/cgroup', 'utf8').match(/\/([^/\s]+\.service)\s*$/m);
    if (m) return m[1];
  } catch { /* not linux */ }
  return null;
}

/** Last n log lines: journald for a systemd unit, else the daemon telemetry file. */
export function recentLogLines(unit: string | null, telemetryFile: string, n: number, userUnit = Boolean(process.env.XDG_RUNTIME_DIR)): { source: string; lines: string[] } {
  if (n <= 0) return { source: 'none', lines: [] };
  if (unit) {
    for (const scope of userUnit ? [['--user'], []] : [[], ['--user']]) {
      try {
        const out = execFileSync('journalctl', [...scope, '-u', unit, '-n', String(n), '--no-pager', '-o', 'short-iso'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
        const lines = out.split('\n').filter(l => l && !l.startsWith('-- '));
        if (lines.length) return { source: `journalctl${scope.length ? ' --user' : ''} -u ${unit}`, lines: lines.slice(-n) };
      } catch { /* no journald access */ }
    }
  }
  try { return { source: telemetryFile, lines: readFileSync(telemetryFile, 'utf8').split('\n').filter(Boolean).slice(-n) }; }
  catch { return { source: 'none', lines: [] }; }
}
