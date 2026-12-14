// gh-655: time-bucketed rollups over the `events` audit log — the analytics
// substrate behind velocity dashboards and Prometheus-style exports. Both
// store backends run one GROUP BY that buckets by UTC hour; this module owns
// the engine-neutral half: window parsing, classification constants, and
// folding the hourly rows into zero-filled hourly + daily series.

export const ROLLUP_VERSION = 1;

/** Upper bound on a window: keeps the zero-filled hourly series bounded. */
export const ROLLUP_MAX_DAYS = 400;

/** Story points credited per estimate bucket. Mirrors the `task.points_closed`
 *  telemetry metric (pstore/store setTaskStatus) — unestimated tasks count 1. */
export const ESTIMATE_POINTS: Record<string, number> = { S: 2, M: 5, L: 8 };
export function estimatePoints(estimate: string | null | undefined): number {
  return ESTIMATE_POINTS[estimate ?? ""] ?? 1;
}

/** Task events that count as a completion: completeTask logs `completed`,
 *  a direct status move logs `status:done`. */
export const ROLLUP_COMPLETED_ACTIONS = ["completed", "status:done"] as const;
/** Task events that count as a blocked outcome (blocked artifact or status move). */
export const ROLLUP_BLOCKED_ACTIONS = ["blocked", "status:blocked"] as const;
/** Job events that count as a finished job outcome. */
export const ROLLUP_JOB_ACTIONS = ["done", "failed"] as const;

const q = (xs: readonly string[]) => xs.map(x => `'${x}'`).join(",");

/** Portable (SQLite + Postgres) SELECT body shared by both stores. The caller
 *  supplies the engine-specific UTC hour-bucket expression and window predicate
 *  over `e.created_at`. Constants only — no user input is interpolated. */
export function rollupSql(bucketExpr: string, windowPredicate: string): string {
  return `SELECT ${bucketExpr} AS bucket,
    CASE
      WHEN e.entity_type='task' AND e.action IN (${q(ROLLUP_COMPLETED_ACTIONS)}) THEN 'completed'
      WHEN e.entity_type='task' THEN 'blocked'
      ELSE e.action
    END AS kind,
    COALESCE(t.type, '') AS task_type,
    COALESCE(t.estimate, '') AS estimate,
    COUNT(*) AS n
  FROM events e
  LEFT JOIN jobs j ON e.entity_type='job' AND j.id=e.entity_id
  LEFT JOIN tasks t ON t.id = (CASE WHEN e.entity_type='task' THEN e.entity_id ELSE j.task_id END)
  WHERE ((e.entity_type='task' AND e.action IN (${q([...ROLLUP_COMPLETED_ACTIONS, ...ROLLUP_BLOCKED_ACTIONS])}))
      OR (e.entity_type='job' AND e.action IN (${q(ROLLUP_JOB_ACTIONS)})))
    AND ${windowPredicate}
  GROUP BY 1, 2, 3, 4`;
}

export interface EventRollupArgs {
  /** Window start (inclusive), ISO-8601. Strings without an offset are read as UTC. */
  from: string;
  /** Window end (exclusive), ISO-8601. Defaults to now. */
  to?: string;
}

export interface RollupTypeCounts { completions: number; points_closed: number }

export interface RollupPoint {
  /** Bucket start, `YYYY-MM-DDTHH:00:00Z` (hour) or `YYYY-MM-DDT00:00:00Z` (day), UTC. */
  bucket: string;
  completions: number;
  points_closed: number;
  jobs: { done: number; failed: number; blocked: number };
  /** Completions + points split by task type, so bookkeeping closures
   *  (review/triage) don't swamp substantive work. */
  by_type: Record<string, RollupTypeCounts>;
}

export interface EventRollup {
  version: typeof ROLLUP_VERSION;
  window: { from: string; to: string };
  hourly: RollupPoint[];
  daily: RollupPoint[];
  totals: Omit<RollupPoint, "bucket">;
}

/** Raw row from the store's GROUP BY (n may be bigint-as-string on Postgres). */
export interface RollupRawRow { bucket: string; kind: string; task_type: string; estimate: string; n: number | string }

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Parse a window bound as UTC. Bare `YYYY-MM-DD` and offset-less datetimes are
 *  UTC (never the process or DB session timezone). Returns null on garbage. */
export function parseUtcInstant(raw: string): Date | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  let iso = s.includes("T") || s.length <= 10 ? s : s.replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) iso += "T00:00:00Z";
  else if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(iso)) iso += "Z";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Validate and normalize a rollup window to canonical ISO-Z strings. */
export function resolveRollupWindow(a: EventRollupArgs): { from: string; to: string } | { error: string } {
  const from = parseUtcInstant(a?.from);
  if (!from) return { error: `invalid from: ${JSON.stringify(a?.from)}` };
  const to = a?.to === undefined || a.to === "" ? new Date() : parseUtcInstant(a.to);
  if (!to) return { error: `invalid to: ${JSON.stringify(a?.to)}` };
  if (to.getTime() < from.getTime()) return { error: "to must not be before from" };
  if (to.getTime() - from.getTime() > ROLLUP_MAX_DAYS * DAY_MS) return { error: `window exceeds ${ROLLUP_MAX_DAYS} days` };
  return { from: from.toISOString(), to: to.toISOString() };
}

const hourKey = (ms: number) => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString().slice(0, 13) + ":00:00Z";
const dayKey = (ms: number) => new Date(Math.floor(ms / DAY_MS) * DAY_MS).toISOString().slice(0, 10) + "T00:00:00Z";

function emptyPoint(bucket: string): RollupPoint {
  return { bucket, completions: 0, points_closed: 0, jobs: { done: 0, failed: 0, blocked: 0 }, by_type: {} };
}

function addRow(p: Omit<RollupPoint, "bucket">, r: RollupRawRow) {
  const n = Number(r.n) || 0;
  if (r.kind === "completed") {
    const pts = n * estimatePoints(r.estimate);
    p.completions += n;
    p.points_closed += pts;
    const key = r.task_type || "unknown";
    const t = (p.by_type[key] ??= { completions: 0, points_closed: 0 });
    t.completions += n;
    t.points_closed += pts;
  } else if (r.kind === "blocked") p.jobs.blocked += n;
  else if (r.kind === "done") p.jobs.done += n;
  else if (r.kind === "failed") p.jobs.failed += n;
}

/** Fold hourly GROUP BY rows into zero-filled hourly and daily UTC series.
 *  Every bucket overlapping [from, to) is present, so an empty window yields
 *  zeros rather than an empty or erroring result. */
export function buildEventRollup(window: { from: string; to: string }, rows: RollupRawRow[]): EventRollup {
  const fromMs = Date.parse(window.from), toMs = Date.parse(window.to);
  const hourly = new Map<string, RollupPoint>();
  const daily = new Map<string, RollupPoint>();
  const lastMs = toMs > fromMs ? toMs - 1 : fromMs;
  for (let ms = Math.floor(fromMs / HOUR_MS) * HOUR_MS; ms <= lastMs; ms += HOUR_MS) hourly.set(hourKey(ms), emptyPoint(hourKey(ms)));
  for (let ms = Math.floor(fromMs / DAY_MS) * DAY_MS; ms <= lastMs; ms += DAY_MS) daily.set(dayKey(ms), emptyPoint(dayKey(ms)));
  const totals: Omit<RollupPoint, "bucket"> = { completions: 0, points_closed: 0, jobs: { done: 0, failed: 0, blocked: 0 }, by_type: {} };
  for (const r of rows) {
    const ms = Date.parse(String(r.bucket));
    if (Number.isNaN(ms)) continue;
    const h = hourly.get(hourKey(ms)) ?? hourly.set(hourKey(ms), emptyPoint(hourKey(ms))).get(hourKey(ms))!;
    const d = daily.get(dayKey(ms)) ?? daily.set(dayKey(ms), emptyPoint(dayKey(ms))).get(dayKey(ms))!;
    addRow(h, r);
    addRow(d, r);
    addRow(totals, r);
  }
  const sorted = (m: Map<string, RollupPoint>) => [...m.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
  return { version: ROLLUP_VERSION, window, hourly: sorted(hourly), daily: sorted(daily), totals };
}
