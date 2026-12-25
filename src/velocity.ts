/** gh-624: velocity — story points closed per ISO week, split into the agent
 *  lane (work an agent finished) and the sync lane (closures made by issue
 *  sync, sweepers, and other automation).
 *
 *  Pure over rows the store returns, so the scheduled digest and
 *  scripts/velocity-report.mjs cannot disagree. A closure is either audit
 *  action: `completed` (complete_task) or `status:done` (setTaskStatus); each
 *  completion writes exactly one of them. The lane is the closing actor. */
import { normalizeTimestamp } from "./digest.js";
import { isSystemActor } from "./dispatcher.js";
import { telemetry } from "./telemetry.js";
import type { TaskUsage } from "./usage.js";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
export const DEFAULT_VELOCITY_WEEKS = 8;
export const MAX_VELOCITY_WEEKS = 52;
/** Full weeks before the latest one that form the trend baseline. */
const TREND_WEEKS = 4;

const ESTIMATE_POINTS: Record<string, number> = { S: 2, M: 5, L: 8 };
/** Buckets mirror issue-derive.ts pointsToEstimate; unestimated counts 1. */
export const pointsForEstimate = (estimate?: string | null) => ESTIMATE_POINTS[estimate ?? ""] ?? 1;

export type VelocityLane = "agent" | "sync";
const AUTOMATION_ACTOR = /^(github-.+|uw-watch|uw-groom|system|watch|scheduler|sweeper|automerge-bot|partyline-bridge|metewright-ship)$/i;
export const velocityLane = (actor?: string | null): VelocityLane =>
  !actor || isSystemActor(actor) || AUTOMATION_ACTOR.test(actor) ? "sync" : "agent";

export interface VelocityTaskRow { id: string; estimate: string | null; created_at: string | Date }
export interface VelocityClosureRow { id: string; actor: string; created_at: string | Date }
export interface VelocityData {
  tasks: VelocityTaskRow[];
  /** Task completions since the requested instant, oldest first. */
  closures: VelocityClosureRow[];
  /** Summed job usage per task closed in the window. */
  usage: Record<string, TaskUsage>;
}

export interface LaneTotals { done: number; points: number }
export interface VelocityWeek { week: string; partial: boolean; agent: LaneTotals; sync: LaneTotals; by_actor: Record<string, number> }
export interface VelocityReport {
  generated_at: string;
  weeks: VelocityWeek[];
  /** Latest full week's points against the mean of the (up to 4) full weeks before it. */
  trend: Record<VelocityLane, { latest: number; baseline: number; change_pct: number | null }>;
  cycle_days: Record<VelocityLane, { p50: number | null; p90: number | null; n: number }>;
  estimation: { closed_estimated: number; closed_total: number; board_estimated: number; board_total: number };
  cost: { usd: number | null; priced_points: number; priced_tasks: number; closed_tasks: number; usd_per_point: number | null };
}

const toMs = (v: unknown) => Date.parse(normalizeTimestamp(v) ?? "");

/** Monday 00:00 UTC of the week holding `ms`. */
export function weekStart(ms: number): number {
  const day = Math.floor(ms / DAY_MS);
  return (day - ((day + 3) % 7)) * DAY_MS; // 1970-01-01 was a Thursday
}

/** Start of the window: `weeks` full weeks plus the current partial one. */
export const velocitySince = (nowMs: number, weeks: number) => new Date(weekStart(nowMs) - weeks * WEEK_MS).toISOString();

const percentile = (sorted: number[], q: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : null;

export function buildVelocity(data: VelocityData, options: { nowMs: number; weeks: number }): VelocityReport {
  const current = weekStart(options.nowMs);
  const first = current - options.weeks * WEEK_MS;
  const tasks = new Map(data.tasks.map(t => [t.id, t]));
  const weeks: VelocityWeek[] = [];
  // Quiet weeks stay in the series as zeros; dropping them would inflate the trend.
  for (let t = first; t <= current; t += WEEK_MS) {
    weeks.push({
      week: new Date(t).toISOString().slice(0, 10), partial: t === current,
      agent: { done: 0, points: 0 }, sync: { done: 0, points: 0 }, by_actor: {},
    });
  }

  const cycles: Record<VelocityLane, number[]> = { agent: [], sync: [] };
  const closed = new Set<string>();
  for (const c of data.closures) {
    const at = toMs(c.created_at);
    if (!(at >= first && at <= options.nowMs)) continue;
    const task = tasks.get(c.id);
    const lane = velocityLane(c.actor);
    const week = weeks[Math.floor((at - first) / WEEK_MS)];
    week[lane].done++;
    week[lane].points += pointsForEstimate(task?.estimate);
    week.by_actor[c.actor] = (week.by_actor[c.actor] ?? 0) + 1;
    // A reopened task closes again: velocity counts both, the rest counts it once.
    if (closed.has(c.id)) continue;
    closed.add(c.id);
    const created = toMs(task?.created_at);
    if (Number.isFinite(created)) cycles[lane].push((at - created) / DAY_MS);
  }

  const full = weeks.filter(w => !w.partial);
  const trendFor = (lane: VelocityLane) => {
    const latest = full.at(-1)?.[lane].points ?? 0;
    const prior = full.slice(-1 - TREND_WEEKS, -1);
    const baseline = prior.length ? prior.reduce((sum, w) => sum + w[lane].points, 0) / prior.length : 0;
    return { latest, baseline, change_pct: baseline ? Math.round(100 * (latest - baseline) / baseline) : null };
  };
  const cycleFor = (lane: VelocityLane) => {
    const sorted = cycles[lane].sort((a, b) => a - b);
    return { p50: percentile(sorted, .5), p90: percentile(sorted, .9), n: sorted.length };
  };

  let usd: number | null = null;
  let pricedPoints = 0;
  let pricedTasks = 0;
  for (const id of closed) {
    const cost = data.usage[id]?.cost_usd;
    if (cost === null || cost === undefined) continue;
    usd = (usd ?? 0) + cost;
    pricedTasks++;
    pricedPoints += pointsForEstimate(tasks.get(id)?.estimate);
  }

  return {
    generated_at: new Date(options.nowMs).toISOString(),
    weeks,
    trend: { agent: trendFor("agent"), sync: trendFor("sync") },
    cycle_days: { agent: cycleFor("agent"), sync: cycleFor("sync") },
    estimation: {
      closed_estimated: [...closed].filter(id => tasks.get(id)?.estimate).length, closed_total: closed.size,
      board_estimated: data.tasks.filter(t => t.estimate).length, board_total: data.tasks.length,
    },
    cost: {
      usd, priced_points: pricedPoints, priced_tasks: pricedTasks, closed_tasks: closed.size,
      usd_per_point: usd === null ? null : usd / pricedPoints,
    },
  };
}

export function formatVelocityDigest(r: VelocityReport): string {
  const pct = (n: number, total: number) => total ? `${Math.round(100 * n / total)}% (${n}/${total})` : "n/a";
  const trend = (lane: VelocityLane) => {
    const t = r.trend[lane];
    const change = t.change_pct === null ? "no baseline" : `${t.change_pct >= 0 ? "+" : ""}${t.change_pct}%`;
    return `${t.latest} pts last full week vs ${t.baseline.toFixed(1)} pts/wk prior (${change})`;
  };
  const cycle = (lane: VelocityLane) => {
    const c = r.cycle_days[lane];
    return c.n ? `p50 ${c.p50!.toFixed(1)}d, p90 ${c.p90!.toFixed(1)}d (n=${c.n})` : "n/a";
  };
  const top = (w: VelocityWeek) => Object.entries(w.by_actor)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4).map(([a, n]) => `${a}:${n}`).join(" ");
  return [
    `# Velocity digest — ${r.generated_at.slice(0, 10)}`,
    "",
    "| week (Mon, UTC) | agent done | agent pts | sync done | sync pts | total pts | top closers |",
    "|---|--:|--:|--:|--:|--:|---|",
    ...r.weeks.map(w => `| ${w.week}${w.partial ? " (partial)" : ""} | ${w.agent.done} | ${w.agent.points} | ${w.sync.done} | ${w.sync.points} | ${w.agent.points + w.sync.points} | ${top(w)} |`),
    "",
    `- Agent lane: ${trend("agent")}`,
    `- Sync lane: ${trend("sync")}`,
    `- Cycle time, agent lane: ${cycle("agent")}`,
    `- Cycle time, sync lane: ${cycle("sync")}`,
    `- Estimation coverage: ${pct(r.estimation.closed_estimated, r.estimation.closed_total)} of tasks closed in window; ${pct(r.estimation.board_estimated, r.estimation.board_total)} of the board`,
    `- Cost per point: ${r.cost.usd_per_point === null ? "n/a (no priced jobs)" : `$${r.cost.usd_per_point.toFixed(2)} ($${r.cost.usd!.toFixed(2)} over ${r.cost.priced_points} pts)`}; ${r.cost.priced_tasks}/${r.cost.closed_tasks} closed tasks have cost data`,
    "",
    "Lanes follow the closing actor: agent = agents and people; sync = issue sync and other automation. Points: S=2, M=5, L=8, unestimated=1.",
  ].join("\n");
}

/** Emit `task.points_closed` for one completion. Both stores call this from
 *  complete_task and from the done transition. */
export function recordPointsClosed(task: { id: string; estimate?: string; type?: string; created_at?: unknown }, actor: string) {
  const created = toMs(task.created_at);
  telemetry().metric("task.points_closed", pointsForEstimate(task.estimate), {
    task_id: task.id, actor, lane: velocityLane(actor), estimate: task.estimate || "none", task_type: task.type ?? "",
    cycle_days: Number.isFinite(created) ? Math.round((Date.now() - created) / (DAY_MS / 10)) / 10 : 0,
  });
}
