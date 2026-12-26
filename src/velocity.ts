// gh-754: velocity/throughput computation shared by the /board dashboard panel
// and scripts/velocity-report.mjs, so both read the same numbers from the same
// inputs. Pure — callers fetch inputs via IStore.velocityInputs (or SQL in the
// script) and pass them in.
//
// Semantics (unchanged from the original velocity-report.mjs):
// - A completion is every `status:done` task event in the window (reopen→done
//   cycles count each time). Week buckets are ISO weeks, Monday 00:00 UTC.
// - Points: S=2, M=5, L=8; an unestimated task counts as a 1-point placeholder
//   (it is real work, usually S-sized). ADR-0016 §10 says unestimated work
//   counts as zero and must be surfaced, so every result also carries the
//   unestimated completion count and the estimated-only point total.
// - Lanes: completions by system actors (issue sync/reconcile/watch closures)
//   vs agent-executed work. The agent lane is the interesting velocity number.
// - Cycle time: task created_at → first status:done in the window, in days;
//   percentile = sorted[min(n-1, floor(n*q))] (nearest-rank, no interpolation).
// - Rolling average: mean over the trailing 4 *active* weeks (weeks with at
//   least one completion), not calendar weeks.
import { normalizeTimestamp } from "./digest.js";
import type { VelocityInputs, VelocityTransition } from "./istore.js";

export const VELOCITY_POINTS: Readonly<Record<string, number>> = { S: 2, M: 5, L: 8 };
export const UNESTIMATED_PLACEHOLDER_POINTS = 1;
export const SYSTEM_ACTOR = /^(github-sync|github-reconcile(-.*)?|uw-watch|uw-groom|system|watch)$/i;
export const ROLLING_WEEKS = 4;
export const DEFAULT_VELOCITY_WEEKS = 12;

export type { VelocityTransition, VelocityTask, VelocityInputs } from "./istore.js";

export interface VelocityWeek {
  week: string;
  done: number;
  points: number;
  agentDone: number;
  agentPoints: number;
  systemDone: number;
  systemPoints: number;
  unestimated: number;
  byAgent: Record<string, number>;
}

export interface VelocityReport {
  weeks_window: number;
  since: string;
  generated_at: string;
  weeks: VelocityWeek[];
  totals: { done: number; points: number; agentDone: number; agentPoints: number; systemDone: number; systemPoints: number; unestimated: number; estimatedPoints: number };
  rolling: { weeks: number; points: number; agentPoints: number; done: number; agentDone: number };
  cycle: { n: number; p50: number; p90: number; agent: { n: number; p50: number; p90: number } };
  board: { tasks: number; estimated: number; coveragePct: number; unfinished: number; byStatus: Record<string, number>; ageP50: number; ageP90: number };
}

export const isSystemActor = (actor: string | null | undefined) => SYSTEM_ACTOR.test(actor ?? "unknown");
export const pointsFor = (estimate: string | null | undefined) => VELOCITY_POINTS[estimate ?? ""] ?? UNESTIMATED_PLACEHOLDER_POINTS;
export const isEstimated = (estimate: string | null | undefined) => Object.prototype.hasOwnProperty.call(VELOCITY_POINTS, estimate ?? "");

/** Monday (UTC) of the ISO week containing the timestamp, as YYYY-MM-DD. */
export function weekKey(iso: string): string {
  const d = new Date(iso);
  d.setUTCHours(0, 0, 0, 0);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

/** Nearest-rank percentile on an ascending-sorted array; 0 when empty. */
export const percentile = (sorted: number[], q: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;

const ts = (raw: unknown) => normalizeTimestamp(raw);

export function computeVelocity(inputs: VelocityInputs, opts: { weeks?: number; now?: number } = {}): VelocityReport {
  const weeksWindow = opts.weeks ?? DEFAULT_VELOCITY_WEEKS;
  const now = opts.now ?? Date.now();
  const since = new Date(now - weeksWindow * 7 * 86400000).toISOString();
  const meta = new Map(inputs.tasks.map(t => [t.id, t]));
  // Inputs may arrive unsorted or with an over-wide window; re-apply both.
  const done = inputs.transitions
    .map(ev => ({ ...ev, at: ts(ev.created_at) }))
    .filter((ev): ev is VelocityTransition & { at: string } => ev.action === "status:done" && !!ev.at && ev.at > since && Date.parse(ev.at) <= now)
    .sort((a, b) => a.at.localeCompare(b.at));

  const weeks = new Map<string, VelocityWeek>();
  const totals = { done: 0, points: 0, agentDone: 0, agentPoints: 0, systemDone: 0, systemPoints: 0, unestimated: 0, estimatedPoints: 0 };
  for (const ev of done) {
    const wk = weekKey(ev.at);
    const w = weeks.get(wk) ?? { week: wk, done: 0, points: 0, agentDone: 0, agentPoints: 0, systemDone: 0, systemPoints: 0, unestimated: 0, byAgent: {} };
    const est = meta.get(ev.id)?.estimate;
    const pts = pointsFor(est);
    const a = ev.actor ?? "unknown";
    w.done++; w.points += pts;
    if (isSystemActor(a)) { w.systemDone++; w.systemPoints += pts; } else { w.agentDone++; w.agentPoints += pts; }
    if (!isEstimated(est)) w.unestimated++; else totals.estimatedPoints += pts;
    w.byAgent[a] = (w.byAgent[a] ?? 0) + 1;
    weeks.set(wk, w);
  }
  const sorted = [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week));
  for (const w of sorted) {
    totals.done += w.done; totals.points += w.points;
    totals.agentDone += w.agentDone; totals.agentPoints += w.agentPoints;
    totals.systemDone += w.systemDone; totals.systemPoints += w.systemPoints;
    totals.unestimated += w.unestimated;
  }

  const recent = sorted.slice(-ROLLING_WEEKS);
  const avg = (f: (w: VelocityWeek) => number) => recent.length ? recent.reduce((s, w) => s + f(w), 0) / recent.length : 0;

  const firstDone = new Map<string, { at: string; actor: string }>();
  for (const ev of done) if (!firstDone.has(ev.id)) firstDone.set(ev.id, { at: ev.at, actor: ev.actor ?? "unknown" });
  const cycle: number[] = [], agentCycle: number[] = [];
  for (const [id, fd] of firstDone) {
    const created = ts(meta.get(id)?.created_at);
    if (!created) continue;
    const days = (Date.parse(fd.at) - Date.parse(created)) / 86400000;
    cycle.push(days);
    if (!isSystemActor(fd.actor)) agentCycle.push(days);
  }
  cycle.sort((a, b) => a - b); agentCycle.sort((a, b) => a - b);

  const unfinished = inputs.tasks.filter(t => t.status !== "done" && t.status !== "closed");
  const byStatus: Record<string, number> = {};
  for (const t of unfinished) byStatus[String(t.status)] = (byStatus[String(t.status)] ?? 0) + 1;
  const ages = unfinished.map(t => { const c = ts(t.created_at); return c ? (now - Date.parse(c)) / 86400000 : 0; }).sort((a, b) => a - b);
  const estimated = inputs.tasks.filter(t => t.estimate).length;

  return {
    weeks_window: weeksWindow,
    since,
    generated_at: new Date(now).toISOString(),
    weeks: sorted,
    totals,
    rolling: { weeks: recent.length, points: avg(w => w.points), agentPoints: avg(w => w.agentPoints), done: avg(w => w.done), agentDone: avg(w => w.agentDone) },
    cycle: {
      n: cycle.length, p50: percentile(cycle, .5), p90: percentile(cycle, .9),
      agent: { n: agentCycle.length, p50: percentile(agentCycle, .5), p90: percentile(agentCycle, .9) },
    },
    board: {
      tasks: inputs.tasks.length,
      estimated,
      coveragePct: inputs.tasks.length ? Math.round(100 * estimated / inputs.tasks.length) : 0,
      unfinished: unfinished.length,
      byStatus,
      ageP50: percentile(ages, .5),
      ageP90: percentile(ages, .9),
    },
  };
}

/** The plain-text report scripts/velocity-report.mjs prints (format unchanged). */
export function formatVelocityReport(r: VelocityReport): string {
  const out: string[] = [];
  out.push(`# underwright velocity — last ${r.weeks_window}w (${r.weeks.length} active weeks)\n`);
  out.push("week        done  pts  | agent-done  agent-pts | top agents (done count)");
  for (const w of r.weeks) {
    const top = Object.entries(w.byAgent).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([a, n]) => `${a}:${n}`).join(" ");
    out.push(`${w.week}  ${String(w.done).padStart(4)}  ${String(w.points).padStart(4)}  | ${String(w.agentDone).padStart(10)}  ${String(w.agentPoints).padStart(9)} | ${top}`);
  }
  out.push(`\nrolling avg (last ${r.rolling.weeks} active wks): ${r.rolling.points.toFixed(1)} pts/wk total, ${r.rolling.agentPoints.toFixed(1)} pts/wk agent-executed`);
  out.push(`cycle time days: p50=${r.cycle.p50.toFixed(1)} p90=${r.cycle.p90.toFixed(1)} (n=${r.cycle.n})`);
  out.push(`unestimated completions: ${r.totals.unestimated}/${r.totals.done} (counted as ${UNESTIMATED_PLACEHOLDER_POINTS} pt placeholder; estimated-only pts=${r.totals.estimatedPoints})`);
  out.push(`\n# board composition (${r.board.tasks} tasks, ${r.board.unfinished} unfinished)`);
  out.push(`unfinished by status: ${Object.entries(r.board.byStatus).map(([s, n]) => `${s}:${n}`).join(" ")}`);
  out.push(`unfinished age days: p50=${r.board.ageP50.toFixed(1)} p90=${r.board.ageP90.toFixed(1)}`);
  out.push(`estimation coverage: ${r.board.coveragePct}% (${r.board.estimated}/${r.board.tasks})`);
  return out.join("\n");
}
