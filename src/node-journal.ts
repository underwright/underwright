/** Private atomic receipts prevent replay after lost HTTP responses or daemon restart. */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { secureDirectory } from './node-client.js';
import { nodeHash, nodeSecret } from './node-protocol.js';
import type { NodeResult } from './node-executors.js';
export interface ProcessInfo {
  alive: boolean; zombie: boolean; starttime?: string; state?: string;
  /** gh-299: leader exited but process-group members survive (leaked
   *  grandchildren). `alive` stays false for the leader; the reconciler
   *  treats group_alive as a live orphan candidate. */
  group_alive?: boolean; group_members?: number;
}

export interface ReapState {
  state: 'pending' | 'term-sent' | 'reaped' | 'failed' | 'dry-run';
  first_seen?: string;
  signaled_at?: string;
  reaped_at?: string;
  attempts?: number;
  last_error?: string;
  escalated?: boolean;
}

export interface AttemptRecord {
  job_id: string; attempt_id: string; phase: 'started' | 'finished' | 'uncertain';
  outcome?: NodeResult; pid?: number; process_start?: string;
  /** gh-299: ownership metadata for reconciliation. */
  kind?: string;                    // node task type (launch-agent, …)
  executor?: string;                // harness id / installer / script key
  workspace_id?: string;
  cwd?: string;
  spawned_at?: string;              // ISO spawn time
  pgid?: number;
  sid?: number;                     // terminal/session identifier (posix session id)
  session?: string;                 // provider session/conversation id when discovered
  classification?: string;
  reap?: ReapState;
}

export function processStart(pid: number): string | undefined {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19]; } catch { return undefined; }
}

/** gh-299: full liveness identity — aliveness, zombie state, starttime. */
export function processInfo(pid: number): ProcessInfo {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
    const state = stat[0];
    return { alive: true, zombie: state === 'Z', starttime: stat[19], state };
  } catch { return { alive: false, zombie: false }; }
}

/** Count members of a process group by scanning /proc (linux). Scans are
 *  memoized for 250ms: a reconciliation pass checks many entries at once and
 *  must not rescan all of /proc per entry (gh-299 CI cost). */
let groupScanCache: { at: number; counts: Map<number, number> } = { at: 0, counts: new Map() };
export function groupMembers(pgid: number): number {
  const now = Date.now();
  if (now - groupScanCache.at > 250) {
    const counts = new Map<number, number>();
    try {
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = readFileSync(`/proc/${entry}/stat`, 'utf8').split(') ')[1].split(' ');
          const group = Number(stat[2]);
          if (group) counts.set(group, (counts.get(group) ?? 0) + 1);
        } catch { /* racing exit */ }
      }
    } catch { /* non-linux or restricted /proc */ }
    groupScanCache = { at: now, counts };
  }
  return groupScanCache.counts.get(pgid) ?? 0;
}

/** gh-299: group-aware inspection — a dead leader with surviving group members
 *  is the leaked-process shape (terminal/session outliving its job). */
export function processInfoGroup(pid: number, pgid?: number): ProcessInfo {
  const leader = processInfo(pid);
  if (leader.alive || !pgid) return leader;
  const members = groupMembers(pgid);
  if (!members) return leader;
  return { ...leader, group_alive: true, group_members: members };
}

/** Posix session + process-group ids for a live pid (terminal/session handle). */
export function processSessionIds(pid: number): { pgid?: number; sid?: number } {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
    return { pgid: Number(stat[2]) || undefined, sid: Number(stat[3]) || undefined };
  } catch { return {}; }
}

export class AttemptJournal {
  constructor(private dir: string) { secureDirectory(dir); }
  private path(job: string, attempt: string) { return join(this.dir, nodeHash(job + ':' + attempt) + '.json'); }
  read(job: string, attempt: string): AttemptRecord | undefined {
    const path = this.path(job, attempt);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  }
  write(record: AttemptRecord) {
    const path = this.path(record.job_id, record.attempt_id);
    const temp = path + '.' + nodeSecret();
    const fd = openSync(temp, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    const directory = openSync(this.dir, 'r'); try { fsyncSync(directory); } finally { closeSync(directory); }
  }
  /** gh-299: every journaled attempt, corrupt files surfaced rather than dropped. */
  list(): AttemptRecord[] {
    const out: AttemptRecord[] = [];
    for (const name of readdirSync(this.dir).filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
      try { out.push(JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as AttemptRecord); }
      catch { out.push({ job_id: `corrupt:${name}`, attempt_id: '', phase: 'uncertain', classification: 'unknown' }); }
    }
    return out;
  }
  reconcile() {
    for (const name of readdirSync(this.dir).filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
      const record = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as AttemptRecord;
      if (record.phase !== 'started') continue;
      // Linux identity check avoids signalling a PID recycled after a reboot.
      if (record.pid && record.process_start && processStart(record.pid) === record.process_start) {
        try { process.kill(-record.pid, 'SIGKILL'); } catch (e: any) { if (e.code !== 'ESRCH') throw e; }
      }
      this.write({ ...record, phase: 'uncertain' });
    }
  }
}
