// gh-669 epic lanes, phase A: a task's `cluster` (synced from cluster:<name>
// labels, gh-85) is its lane. policy.dispatch.lanes caps how many tasks of a
// lane may hold a live job at once — max_inflight 1 serializes an epic while
// unrelated work stays parallel. Intra-lane ordering is still blocked_by
// chains + gh-175 scoring (blockers already rank first via dependents
// boosts): lanes compose with dependency edges, they do not replace them.
// Pure helpers shared by SqliteStore and PgStore; the SQL is portable.

export interface LaneRule { max_inflight: number }
export type LanePolicy = Record<string, LaneRule>;

/** Normalize raw `dispatch.lanes`. Entries without a positive integer
 *  max_inflight are dropped — absent means unlimited. */
export function lanePolicyFrom(raw: unknown): LanePolicy {
  const out: LanePolicy = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [name, rule] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number((rule as any)?.max_inflight);
    if (name && Number.isFinite(n) && n >= 1) out[name] = { max_inflight: Math.floor(n) };
  }
  return out;
}

/** Live in-flight count per cluster: distinct tasks holding a queued/running
 *  job. Claims alone do not count — two mailbox-claimed siblings would
 *  otherwise block each other forever; the job is the unit of concurrency. */
export const LANE_INFLIGHT_SQL =
  "SELECT t.cluster AS cluster, COUNT(DISTINCT t.id) AS n FROM jobs j JOIN tasks t ON t.id=j.task_id " +
  "WHERE j.status IN ('queued','running') AND t.cluster<>'' GROUP BY t.cluster";

/** Tasks currently in flight (live job) — feeds the board rollup. */
export const LANE_INFLIGHT_TASKS_SQL =
  "SELECT DISTINCT j.task_id AS task_id FROM jobs j JOIN tasks t ON t.id=j.task_id " +
  "WHERE j.status IN ('queued','running') AND t.cluster<>''";

export function inflightMap(rows: Array<{ cluster: string; n: number | string }>): Map<string, number> {
  return new Map(rows.map(r => [String(r.cluster), Number(r.n)]));
}

/** True when the task's lane is at its cap and the task must wait. */
export function laneAtCap(cluster: string | null | undefined, lanes: LanePolicy, inflight: ReadonlyMap<string, number>): boolean {
  if (!cluster) return false;
  const rule = lanes[cluster];
  if (!rule) return false;
  return (inflight.get(cluster) ?? 0) >= rule.max_inflight;
}

export interface LaneRollup {
  cluster: string;
  total: number;
  done: number;
  open: number;
  claimed: number;
  in_review: number;
  blocked: number;
  in_flight: number;
  max_inflight: number | null;
}

/** Per-cluster epic progress line from live board rows. Unclustered tasks
 *  are not a lane and are omitted. Sorted by cluster name. */
export function laneRollup(
  tasks: Array<{ id: string; status: string; cluster?: string | null }>,
  inflightTaskIds: Iterable<string>,
  lanes: LanePolicy,
): LaneRollup[] {
  const live = new Set(inflightTaskIds);
  const by = new Map<string, LaneRollup>();
  for (const t of tasks) {
    const c = t.cluster ?? "";
    if (!c) continue;
    let r = by.get(c);
    if (!r) {
      r = { cluster: c, total: 0, done: 0, open: 0, claimed: 0, in_review: 0, blocked: 0, in_flight: 0, max_inflight: lanes[c]?.max_inflight ?? null };
      by.set(c, r);
    }
    r.total++;
    if (t.status === "done") r.done++;
    else if (t.status === "open") r.open++;
    else if (t.status === "claimed") r.claimed++;
    else if (t.status === "in_review") r.in_review++;
    else if (t.status === "blocked") r.blocked++;
    if (live.has(t.id)) r.in_flight++;
  }
  return [...by.values()].sort((a, b) => a.cluster.localeCompare(b.cluster));
}
