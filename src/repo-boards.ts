/** Per-repo board rollups over the one task registry (underwright-pro#9).
 *  Pure projection shared by SqliteStore and PgStore: the stores fetch rows
 *  with the portable SQL below, this module groups them by the repo in each
 *  task's spec_ref. Read-only. */
import { normalizeTimestamp } from "./digest.js";
import type { IStore, RepoBoardInputs } from "./istore.js";
import { DISPATCH_DEPS_SATISFIED_SQL, repoFromSpecRef } from "./node-dispatch.js";
import { getGithubSyncPolicy, loadPolicy, type Policy } from "./policy.js";

/** Same effective status as board(): open with an unfinished blocker is blocked. */
export const REPO_BOARD_TASKS_SQL =
  "SELECT tasks.id,tasks.title,tasks.type,tasks.priority,tasks.spec_ref,tasks.updated_at," +
  `CASE WHEN tasks.status='open' AND NOT (${DISPATCH_DEPS_SATISFIED_SQL}) THEN 'blocked' ELSE tasks.status END AS status,` +
  "c.agent_id AS claimed_by,c.lease_expires," +
  "(SELECT COUNT(*) FROM artifacts a WHERE a.task_id=tasks.id AND a.kind='blocked') AS blocked_artifacts " +
  "FROM tasks LEFT JOIN claims c ON c.task_id=tasks.id ORDER BY tasks.priority,tasks.created_at,tasks.id";
/** Bounded like dashboard() (gh-253): a stuffed queue must not be materialized. */
export const REPO_BOARD_JOBS_SQL =
  "SELECT id,type,task_id,status,agent_id,command,created_at FROM jobs " +
  "WHERE status IN ('queued','running') AND task_id IS NOT NULL ORDER BY created_at DESC LIMIT 1000";
export const REPO_BOARD_LOCKS_SQL =
  "SELECT resource,agent_id,task_id,lease_expires FROM locks WHERE task_id IS NOT NULL ORDER BY resource";
/** Latest scheduler tick per repo and outcome (sync-scheduler.ts writes these). */
export const REPO_BOARD_SYNCS_SQL =
  "SELECT entity_id AS repo,action,MAX(created_at) AS at FROM events " +
  "WHERE entity_type='github_sync' AND action IN ('sync_completed','sync_failed') GROUP BY entity_id,action";

export type { RepoBoardInputs, RepoBoardTask } from "./istore.js";

export interface RepoBoardRollup {
  /** "owner/name"; null is the lane for tasks whose spec_ref names no GitHub repo. */
  repo: string | null;
  /** Listed in policy github_sync.repos (false: known only from its tasks or sync events). */
  configured: boolean;
  total: number;
  counts: { open: number; claimed: number; in_review: number; blocked: number; done: number };
  /** Open tasks nobody holds a live claim on. */
  unclaimed_open: number;
  /** Claims on unfinished tasks whose lease has expired. */
  stale_claims: number;
  active_claims: { task_id: string; agent_id: string; lease_expires: string }[];
  last_activity: string | null;
  last_sync: { at: string; ok: boolean } | null;
}
export interface RepoBoards { generated_at: string; repos: RepoBoardRollup[]; unassigned: RepoBoardRollup }

/** Raw rows to one shape: pg returns Dates and bigint counts, SQLite strings. */
export function repoBoardInputsFrom(rows: { tasks: any[]; jobs: any[]; locks: any[]; syncs: any[] }): RepoBoardInputs {
  return {
    tasks: rows.tasks.map(t => ({
      ...t, updated_at: normalizeTimestamp(t.updated_at), claimed_by: t.claimed_by ?? null,
      lease_expires: normalizeTimestamp(t.lease_expires), blocked_artifacts: Number(t.blocked_artifacts),
    })),
    jobs: rows.jobs.map(j => ({ ...j, created_at: normalizeTimestamp(j.created_at) })),
    locks: rows.locks.map(l => ({ ...l, lease_expires: normalizeTimestamp(l.lease_expires) })),
    syncs: rows.syncs.map(s => ({ repo: String(s.repo), action: String(s.action), at: normalizeTimestamp(s.at) })),
  };
}

/** GitHub repo names are case-insensitive. */
const keyOf = (repo: string | null) => repo?.toLowerCase() ?? "";

/** One rollup per repo: configured repos first in policy order, then any other
 *  repo that has tasks or sync events. A repo with no tasks is still listed. */
export function buildRepoBoards(inputs: RepoBoardInputs, opts: { repos?: string[]; now?: number } = {}): RepoBoards {
  const now = opts.now ?? Date.now();
  const by = new Map<string, RepoBoardRollup>();
  const lane = (repo: string | null, configured = false): RepoBoardRollup => {
    let r = by.get(keyOf(repo));
    if (!r) {
      r = {
        repo, configured, total: 0, counts: { open: 0, claimed: 0, in_review: 0, blocked: 0, done: 0 },
        unclaimed_open: 0, stale_claims: 0, active_claims: [], last_activity: null, last_sync: null,
      };
      by.set(keyOf(repo), r);
    }
    return r;
  };
  const unassigned = lane(null);
  for (const repo of opts.repos ?? []) lane(repo, true);
  for (const t of inputs.tasks) {
    const r = lane(repoFromSpecRef(t.spec_ref));
    r.total++;
    if (t.status in r.counts) r.counts[t.status as keyof RepoBoardRollup["counts"]]++;
    if (t.updated_at && t.updated_at > (r.last_activity ?? "")) r.last_activity = t.updated_at;
    const live = Boolean(t.claimed_by && t.lease_expires && Date.parse(t.lease_expires) > now);
    if (t.status === "open" && !live) r.unclaimed_open++;
    if (t.status === "done" || !t.claimed_by) continue;
    if (live) r.active_claims.push({ task_id: t.id, agent_id: t.claimed_by, lease_expires: t.lease_expires! });
    else r.stale_claims++;
  }
  for (const s of inputs.syncs) {
    if (!s.at) continue;
    const r = lane(s.repo);
    if (!r.last_sync || s.at > r.last_sync.at) r.last_sync = { at: s.at, ok: s.action === "sync_completed" };
  }
  by.delete(keyOf(null));
  const all = [...by.values()];
  return {
    generated_at: new Date(now).toISOString(),
    repos: [...all.filter(r => r.configured), ...all.filter(r => !r.configured).sort((a, b) => keyOf(a.repo).localeCompare(keyOf(b.repo)))],
    unassigned,
  };
}

/** One repo's rows in the shape renderDashboard takes. null selects the unassigned lane. */
export function repoBoardData(inputs: RepoBoardInputs, repo: string | null, now = Date.now()) {
  const tasks = inputs.tasks.filter(t => keyOf(repoFromSpecRef(t.spec_ref)) === keyOf(repo));
  const ids = new Set(tasks.map(t => t.id));
  const jobs = inputs.jobs.filter(j => ids.has(j.task_id));
  const n = new Map<string, number>();
  for (const j of jobs) n.set(j.status, (n.get(j.status) ?? 0) + 1);
  return {
    tasks, jobs,
    locks: inputs.locks.filter(l => ids.has(l.task_id) && l.lease_expires && Date.parse(l.lease_expires) > now),
    job_counts: [...n].map(([status, count]) => ({ status, n: count })),
  };
}

/** Fetch once and roll up against the live policy's github_sync.repos. */
export async function loadRepoBoards(store: Pick<IStore, "repoBoardInputs">, opts: { policy?: Policy; now?: number } = {}): Promise<{ inputs: RepoBoardInputs; boards: RepoBoards }> {
  const inputs = await store.repoBoardInputs();
  const { repos } = getGithubSyncPolicy(opts.policy ?? loadPolicy());
  return { inputs, boards: buildRepoBoards(inputs, { repos, now: opts.now }) };
}
