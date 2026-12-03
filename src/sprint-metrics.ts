// gh-314: sprint metrics engine — per-actor per-day time series over the
// audit log, fully derived (zero stored metric tables). The stores fetch rows
// with portable SELECTs; ALL aggregation happens here so SQLite and Postgres
// share identical semantics (rubric: no engine-specific SQL in shared paths).
//
// Attribution rule (#303 interval membership): an event about task T counts
// toward sprint S only if T had a sprint_tasks row whose effective interval
// [max(added_at, sprint start), min(removed_at, sprint end)) contains the
// event timestamp. Work done before the task entered the sprint (or after it
// was removed) is never attributed to S.

import { normalizeTimestamp } from "./time.js";
import { estimateWeight } from "./policy.js";

export type SprintGroupBy = "actor" | "day" | "actor_day";

export const SPRINT_GROUP_BYS: readonly SprintGroupBy[] = ["actor", "day", "actor_day"];

export interface SprintMetricsOptions {
  group_by?: SprintGroupBy | string;
  /** ISO timestamp that bounds the window for open sprints (default: now). */
  as_of?: string;
}

/** Rows fetched by the store — raw DB shapes, timestamps normalized here. */
export interface SprintMetricsInput {
  sprint: {
    id: string; name: string; goal?: string; status: string;
    starts_at?: string | Date | null; ends_at?: string | Date | null;
  };
  membership: {
    task_id: string; added_at: unknown; removed_at?: unknown;
    added_by?: string; removed_by?: string | null;
  }[];
  tasks: { id: string; estimate?: string | null; spec_ref?: string | null; created_by?: string | null }[];
  /** Audit events for member tasks (entity_type='task'), full history. */
  events: { entity_type: string; entity_id: string; action: string; actor: string; data?: unknown; created_at: unknown }[];
  /** Evidence rows for member tasks (pass/fail + kind live on the row). */
  evidence: { task_id: string; agent_id: string; kind: string; exit_code?: number | null; created_at: unknown }[];
  /** Finished deploy jobs for member tasks. */
  jobs: { task_id: string; agent_id: string; type: string; status: string; finished_at?: unknown }[];
  estimate_weights: Record<string, number>;
  /** agent_id → GitHub username, explicit config only. */
  identities: Record<string, string>;
  group_by?: SprintGroupBy | string;
  as_of?: string;
  /** gh-315: a blocked episode at least this long is a "long-blocked"
   *  incident (policy sprint_deck.long_blocked_hours, default 48). */
  long_blocked_hours?: number;
}

export interface SprintMetricRow {
  actor?: string;
  /** Resolved human identity (GitHub username) or the agent_id when unmapped. */
  person?: string;
  /** UTC day YYYY-MM-DD. */
  day?: string;
  issues_opened: number;
  issues_closed: number;
  /** Member tasks still open at the bucket cutoff (day-end / window-end). */
  issues_carried: number;
  estimate_units: number;
  estimated_closed: number;
  unestimated_closed: number;
  prs_opened: number;
  prs_merged: number;
  validations_run: number;
  validations_passed: number;
  validations_failed: number;
  deploys: number;
  claims_made: number;
  claims_released: number;
  claims_expired: number;
}

export interface StatusDistribution {
  count: number;
  avg_seconds: number;
  median_seconds: number;
  p90_seconds: number;
}

export interface SprintMetricsTotals extends SprintMetricRow {
  members: number;
  member_task_ids: string[];
  unestimated_task_ids: string[];
  time_in_status_seconds: {
    open_to_claimed: StatusDistribution;
    claimed_to_done: StatusDistribution;
    open_to_done: StatusDistribution;
  };
  /** Per-person rollup using the explicit identities map. */
  people: Record<string, { issues_closed: number; estimate_units: number }>;
}

/** A counted id set: `count` is always `task_ids.length`, emitted by the
 *  engine so renderers never count anything themselves. */
export interface TaskSet { count: number; task_ids: string[] }

export interface BurndownPoint {
  /** UTC day YYYY-MM-DD (cutoff = day-end, clamped to window end). */
  day: string;
  /** Committed (start-of-sprint) members still open at the cutoff. */
  committed_remaining: number;
  /** All members (committed + added) still open at the cutoff. */
  remaining: number;
  /** Members ever in scope up to the cutoff (committed + added so far). */
  scope: number;
  /** Mid-sprint additions so far (scope-creep overlay). */
  added_cumulative: number;
  /** Linear ideal line from `committed.count` to 0 across the window. */
  ideal_remaining: number;
}

export interface DeployFailure {
  task_id: string; agent_id: string; at: string; source: "job" | "evidence";
  /** A later successful deploy for the same task inside the window. */
  resolved: boolean;
}

export interface BlockedEpisode {
  task_id: string; from: string; to: string | null; hours: number;
  /** The task left blocked before the window end. */
  resolved: boolean;
}

/** gh-315: deck-ready sprint summary — every number the closeout deck shows
 *  is computed here so the template performs zero aggregation. */
export interface SprintSummary {
  duration_days: number | null;
  /** Members at the sprint start — the commitment. */
  committed: TaskSet;
  /** Members first added after the start (scope creep). */
  added: TaskSet;
  /** Members removed before the window end. */
  removed: TaskSet;
  /** Members closed while in the sprint. */
  closed: TaskSet;
  committed_closed: TaskSet;
  /** committed_closed / committed (null when nothing was committed). */
  committed_closed_ratio: number | null;
  /** Members open at the window end (carry-over). */
  carried: TaskSet;
  /** Closed members with no passing validation evidence (coverage gaps). */
  closed_without_validation: TaskSet;
  /** validations_passed / validations_run (null when none ran). */
  validation_pass_rate: number | null;
  deploy_failures: { count: number; unresolved_count: number; items: DeployFailure[] };
  long_blocked: { threshold_hours: number; count: number; unresolved_count: number; items: BlockedEpisode[] };
  /** unresolved deploy failures + unresolved long-blocked episodes. */
  unresolved_incidents: number;
  burndown: BurndownPoint[];
}

export interface SprintMetricsResult {
  sprint: { id: string; name: string; goal: string; status: string; starts_at: string | null; ends_at: string | null };
  window: { start: string | null; end: string };
  group_by: SprintGroupBy;
  estimate_weights: Record<string, number>;
  rows: SprintMetricRow[];
  totals: SprintMetricsTotals;
  summary: SprintSummary;
  generated_at: string;
}

/** Evidence kinds counted as "validations run". `review` is a judgment gate,
 *  not a validation; `deploy` has its own dimension. */
const VALIDATION_KINDS = new Set([
  "test_run", "ci_check", "contract_test", "smoke_test", "security_scan", "mutation", "coverage",
]);

const DAY_MS = 86_400_000;
/** Day-series enumeration bound — protects planned sprints without starts_at
 *  from emitting hundreds of empty rows. */
const MAX_DAYS = 400;

function msOf(raw: unknown): number | null {
  const iso = normalizeTimestamp(raw);
  return iso ? Date.parse(iso) : null;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function blankRow(): SprintMetricRow {
  return {
    issues_opened: 0, issues_closed: 0, issues_carried: 0,
    estimate_units: 0, estimated_closed: 0, unestimated_closed: 0,
    prs_opened: 0, prs_merged: 0,
    validations_run: 0, validations_passed: 0, validations_failed: 0,
    deploys: 0, claims_made: 0, claims_released: 0, claims_expired: 0,
  };
}

function isPrTask(t: { id: string; spec_ref?: string | null }): boolean {
  return /^pr-\d+$/i.test(t.id) || (t.spec_ref ?? "").includes("/pull/");
}

function distribution(samples: number[]): StatusDistribution {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const pick = (p: number) => (n ? sorted[Math.min(n - 1, Math.ceil(p * n) - 1)] : 0);
  const avg = n ? sorted.reduce((a, b) => a + b, 0) / n : 0;
  return { count: n, avg_seconds: Math.round(avg), median_seconds: pick(0.5), p90_seconds: pick(0.9) };
}

export function computeSprintMetrics(input: SprintMetricsInput): SprintMetricsResult | { error: string } {
  const groupBy: SprintGroupBy = (SPRINT_GROUP_BYS as readonly string[]).includes(input.group_by ?? "")
    ? (input.group_by as SprintGroupBy)
    : "actor_day";
  const generatedAt = new Date().toISOString();
  const asOfMs = input.as_of ? (msOf(input.as_of) ?? Date.now()) : Date.now();

  const startMs = msOf(input.sprint.starts_at);
  const endsMs = msOf(input.sprint.ends_at);
  const endMs = Math.min(endsMs ?? Infinity, asOfMs);

  // --- Effective membership intervals per task --------------------------
  const intervals = new Map<string, { from: number; to: number }[]>();
  for (const m of input.membership) {
    const added = msOf(m.added_at);
    if (added === null) continue;
    const removed = msOf(m.removed_at);
    const from = Math.max(added, startMs ?? -Infinity);
    const to = Math.min(removed ?? Infinity, endMs);
    if (from < to) {
      const list = intervals.get(m.task_id) ?? [];
      list.push({ from, to });
      intervals.set(m.task_id, list);
    }
  }
  const memberIds = [...intervals.keys()];
  const memberAt = (taskId: string, ms: number) =>
    (intervals.get(taskId) ?? []).some(i => ms >= i.from && ms < i.to);
  /** Carried snapshots are cutoffs, not events: a member removed *at* the
   *  cutoff instant was still a member through it → inclusive upper bound. */
  const memberAtInclusive = (taskId: string, ms: number) =>
    (intervals.get(taskId) ?? []).some(i => ms >= i.from && ms <= i.to);

  const taskById = new Map(input.tasks.map(t => [t.id, t]));
  const person = (actor: string) => input.identities[actor] ?? actor;

  // --- Lifecycle reconstruction (full task history, not just the window) --
  interface Life { createdMs?: number; claims: { ms: number; actor: string }[]; doneMs?: number }
  const life = new Map<string, Life>();
  const lifeOf = (id: string) => {
    let l = life.get(id);
    if (!l) { l = { claims: [] }; life.set(id, l); }
    return l;
  };
  const parseData = (d: unknown): Record<string, any> => {
    if (d && typeof d === "object" && !Array.isArray(d)) return d as Record<string, any>;
    if (typeof d === "string") { try { const p = JSON.parse(d); return p && typeof p === "object" ? p : {}; } catch { return {}; } }
    return {};
  };
  const normalized = input.events
    .map(e => ({ ...e, data: parseData(e.data), ms: msOf(e.created_at) }))
    .filter((e): e is typeof e & { ms: number } => e.ms !== null)
    .sort((a, b) => a.ms - b.ms);
  for (const e of normalized) {
    const l = lifeOf(e.entity_id);
    if (e.action === "created" && l.createdMs === undefined) l.createdMs = e.ms;
    else if (e.action === "claimed") l.claims.push({ ms: e.ms, actor: e.actor });
    else if ((e.action === "completed" || e.action === "status:done") && l.doneMs === undefined) {
      l.doneMs = e.ms;
    }
  }
  /** Actor carrying a task at `cutoff`: latest claimer inside history before
   *  it, falling back to created_by when the task was never claimed. */
  const carrierAt = (taskId: string, cutoff: number): string => {
    const l = life.get(taskId);
    const held = (l?.claims ?? []).filter(c => c.ms <= cutoff);
    return held.length ? held[held.length - 1].actor : String(taskById.get(taskId)?.created_by ?? "unknown");
  };
  /** Carried = exists (created) AND not done at the cutoff. A member task not
   *  yet created is not work in progress — it does not count. */
  const stillOpenAt = (taskId: string, cutoff: number): boolean => {
    const l = life.get(taskId);
    return l?.createdMs !== undefined && l.createdMs <= cutoff &&
      !(l.doneMs !== undefined && l.doneMs <= cutoff);
  };

  // --- Buckets ------------------------------------------------------------
  const totals = blankRow() as SprintMetricsTotals;
  const buckets = new Map<string, SprintMetricRow>();
  const addTo = (actor: string | undefined, ms: number, f: (r: SprintMetricRow) => void) => {
    const day = utcDay(ms);
    const key =
      groupBy === "actor" ? `a:${actor}` :
      groupBy === "day" ? `d:${day}` : `ad:${day}|${actor}`;
    let r = buckets.get(key);
    if (!r) { r = blankRow(); buckets.set(key, r); }
    f(r);
    f(totals);
  };

  // Task events inside effective membership intervals.
  for (const e of normalized) {
    if (e.ms >= endMs || !memberAt(e.entity_id, e.ms)) continue;
    const task = taskById.get(e.entity_id);
    const actor = e.action === "lease_expired"
      ? String(e.data.agent_id ?? e.actor)
      : e.actor;
    switch (e.action) {
      case "created":
        addTo(actor, e.ms, r => {
          r.issues_opened++;
          if (task && isPrTask(task)) r.prs_opened++;
        });
        break;
      case "completed":
      case "status:done": {
        // A task completed twice (completed + status:done) counts once: the
        // lifecycle doneMs is the first occurrence — only that event counts.
        if (lifeOf(e.entity_id).doneMs !== e.ms) break;
        const w = task ? estimateWeight(task.estimate, input.estimate_weights) : null;
        addTo(actor, e.ms, r => {
          r.issues_closed++;
          if (w === null) r.unestimated_closed++; else { r.estimated_closed++; r.estimate_units += w; }
          if (task && isPrTask(task)) r.prs_merged++;
        });
        break;
      }
      case "automerge":
        addTo(actor, e.ms, r => { r.prs_merged++; });
        break;
      case "claimed": addTo(actor, e.ms, r => { r.claims_made++; }); break;
      case "released": addTo(actor, e.ms, r => { r.claims_released++; }); break;
      case "lease_expired": addTo(actor, e.ms, r => { r.claims_expired++; }); break;
      default: break;
    }
  }

  // Evidence rows (validations + deploy evidence) inside intervals.
  for (const ev of input.evidence) {
    const ms = msOf(ev.created_at);
    if (ms === null || ms >= endMs || !memberAt(ev.task_id, ms)) continue;
    if (ev.kind === "deploy") {
      addTo(ev.agent_id, ms, r => { r.deploys++; });
    } else if (VALIDATION_KINDS.has(ev.kind)) {
      addTo(ev.agent_id, ms, r => {
        r.validations_run++;
        if (ev.exit_code === 0) r.validations_passed++; else r.validations_failed++;
      });
    }
  }

  // Finished deploy jobs inside intervals.
  for (const j of input.jobs) {
    if (j.type !== "deploy" || (j.status !== "done" && j.status !== "failed")) continue;
    const ms = msOf(j.finished_at);
    if (ms === null || ms >= endMs || !memberAt(j.task_id, ms)) continue;
    addTo(j.agent_id, ms, r => { r.deploys++; });
  }

  // --- Carried: member tasks still open at each cutoff --------------------
  // Day cutoffs: every UTC day intersecting the window; actor/total cutoffs:
  // the window end.
  const firstIntervalStart = Math.min(...[...intervals.values()].flat().map(i => i.from), Infinity);
  const enumStart = Math.floor(Math.max(startMs ?? -Infinity, firstIntervalStart) / DAY_MS) * DAY_MS;
  const dayCutoffs: number[] = [];
  if (Number.isFinite(enumStart) && enumStart <= endMs) {
    for (let d = enumStart, n = 0; d <= endMs && n < MAX_DAYS; d += DAY_MS, n++) {
      dayCutoffs.push(Math.min(d + DAY_MS - 1, endMs));
    }
  }
  for (const cutoff of dayCutoffs) {
    for (const taskId of memberIds) {
      if (!memberAtInclusive(taskId, cutoff) || !stillOpenAt(taskId, cutoff)) continue;
      const day = utcDay(cutoff);
      const carrier = carrierAt(taskId, cutoff);
      if (groupBy === "day") {
        const k = `d:${day}`;
        let r = buckets.get(k);
        if (!r) { r = blankRow(); buckets.set(k, r); }
        r.issues_carried++;
      } else if (groupBy === "actor_day") {
        const k = `ad:${day}|${carrier}`;
        let r = buckets.get(k);
        if (!r) { r = blankRow(); buckets.set(k, r); }
        r.issues_carried++;
      }
      // groupBy "actor" handles carried once, at the window-end cutoff below.
    }
  }
  if (groupBy === "actor") {
    for (const taskId of memberIds) {
      if (!memberAtInclusive(taskId, endMs) || !stillOpenAt(taskId, endMs)) continue;
      const k = `a:${carrierAt(taskId, endMs)}`;
      let r = buckets.get(k);
      if (!r) { r = blankRow(); buckets.set(k, r); }
      r.issues_carried++;
    }
  }
  // Totals carried: distinct members still open at window end.
  totals.issues_carried = memberIds.filter(id => memberAtInclusive(id, endMs) && stillOpenAt(id, endMs)).length;

  // --- Time-in-status (totals): distribution over member tasks whose ending
  //     transition happened inside the window ------------------------------
  const openToClaimed: number[] = [];
  const claimedToDone: number[] = [];
  const openToDone: number[] = [];
  for (const taskId of memberIds) {
    const l = life.get(taskId);
    if (!l) continue;
    if (l.claims.length && l.createdMs !== undefined && l.claims[0].ms < endMs) {
      openToClaimed.push((l.claims[0].ms - l.createdMs) / 1000);
    }
    if (l.doneMs !== undefined && l.doneMs < endMs) {
      if (l.createdMs !== undefined) openToDone.push((l.doneMs - l.createdMs) / 1000);
      if (l.claims.length) claimedToDone.push((l.doneMs - l.claims[0].ms) / 1000);
    }
  }

  // --- Finalize -----------------------------------------------------------
  totals.members = memberIds.length;
  totals.member_task_ids = memberIds.sort();
  totals.unestimated_task_ids = memberIds
    .filter(id => estimateWeight(taskById.get(id)?.estimate, input.estimate_weights) === null)
    .sort();
  totals.time_in_status_seconds = {
    open_to_claimed: distribution(openToClaimed),
    claimed_to_done: distribution(claimedToDone),
    open_to_done: distribution(openToDone),
  };
  const people: SprintMetricsTotals["people"] = {};
  const rows: SprintMetricRow[] = [...buckets.entries()].map(([key, r]) => {
    if (key.startsWith("a:")) { r.actor = key.slice(2); r.person = person(r.actor); }
    else if (key.startsWith("d:")) r.day = key.slice(2);
    else {
      const [day, actor] = key.slice(3).split("|");
      r.day = day; r.actor = actor; r.person = person(actor);
    }
    return r;
  });
  rows.sort((a, b) => (a.day ?? "").localeCompare(b.day ?? "") || (a.actor ?? "").localeCompare(b.actor ?? ""));
  for (const r of rows) {
    if (!r.actor) continue;
    const p = person(r.actor);
    const slot = (people[p] ??= { issues_closed: 0, estimate_units: 0 });
    slot.issues_closed += r.issues_closed;
    slot.estimate_units += r.estimate_units;
  }
  totals.people = people;

  // --- gh-315 deck summary ------------------------------------------------
  const set = (ids: Iterable<string>): TaskSet => {
    const task_ids = [...new Set(ids)].sort();
    return { count: task_ids.length, task_ids };
  };
  const firstFrom = (id: string) => Math.min(...(intervals.get(id) ?? []).map(i => i.from));
  const committedIds = memberIds.filter(id => startMs === null || firstFrom(id) <= startMs);
  const committedSet = new Set(committedIds);
  const addedIds = memberIds.filter(id => !committedSet.has(id));
  const removedIds = memberIds.filter(id => (intervals.get(id) ?? []).every(i => i.to < endMs));
  const doneInSprint = (id: string) => {
    const d = life.get(id)?.doneMs;
    return d !== undefined && d < endMs && memberAt(id, d);
  };
  const closedIds = memberIds.filter(doneInSprint);
  const committedClosedIds = closedIds.filter(id => committedSet.has(id));
  const passingValidation = new Set(input.evidence
    .filter(ev => VALIDATION_KINDS.has(ev.kind) && ev.exit_code === 0 && (msOf(ev.created_at) ?? Infinity) < endMs)
    .map(ev => ev.task_id));

  // Deploy failures (failed deploy jobs / non-zero deploy evidence) inside
  // membership; resolved by a later successful deploy for the same task.
  const deployOutcomes: { task_id: string; agent_id: string; ms: number; ok: boolean; source: "job" | "evidence" }[] = [];
  for (const j of input.jobs) {
    if (j.type !== "deploy" || (j.status !== "done" && j.status !== "failed")) continue;
    const ms = msOf(j.finished_at);
    if (ms === null || ms >= endMs || !memberAt(j.task_id, ms)) continue;
    deployOutcomes.push({ task_id: j.task_id, agent_id: j.agent_id, ms, ok: j.status === "done", source: "job" });
  }
  for (const ev of input.evidence) {
    if (ev.kind !== "deploy") continue;
    const ms = msOf(ev.created_at);
    if (ms === null || ms >= endMs || !memberAt(ev.task_id, ms)) continue;
    deployOutcomes.push({ task_id: ev.task_id, agent_id: ev.agent_id, ms, ok: ev.exit_code === 0, source: "evidence" });
  }
  const deployFailures: DeployFailure[] = deployOutcomes.filter(d => !d.ok)
    .sort((a, b) => a.ms - b.ms)
    .map(d => ({
      task_id: d.task_id, agent_id: d.agent_id, at: new Date(d.ms).toISOString(), source: d.source,
      resolved: deployOutcomes.some(o => o.ok && o.task_id === d.task_id && o.ms > d.ms),
    }));

  // Blocked episodes: entered by `blocked` / `status:blocked` / reconcile to
  // blocked; left by claim, completion, unblock or any other status change.
  const thresholdHours = Number.isFinite(input.long_blocked_hours) && (input.long_blocked_hours as number) >= 0
    ? (input.long_blocked_hours as number) : 48;
  const blockedEpisodes: BlockedEpisode[] = [];
  const openBlock = new Map<string, number>();
  const entersBlocked = (e: { action: string; data: Record<string, any> }) =>
    e.action === "blocked" || e.action === "status:blocked" || (e.action === "reconciled" && e.data.to === "blocked");
  const leavesBlocked = (a: string) =>
    a === "claimed" || a === "completed" || a === "unblocked" || (a.startsWith("status:") && a !== "status:blocked");
  const closeEpisode = (taskId: string, from: number, to: number | null) => {
    const until = Math.min(to ?? Infinity, endMs);
    if (until <= from) return;
    if (!memberAt(taskId, from) && !memberAtInclusive(taskId, until)) return;
    const hours = Math.round(((until - from) / 3_600_000) * 10) / 10;
    if (hours < thresholdHours) return;
    const resolved = to !== null && to < endMs;
    blockedEpisodes.push({ task_id: taskId, from: new Date(from).toISOString(),
      to: resolved ? new Date(to as number).toISOString() : null, hours, resolved });
  };
  for (const e of normalized) {
    if (e.ms >= endMs) break;
    if (!intervals.has(e.entity_id)) continue;
    if (entersBlocked(e)) {
      if (!openBlock.has(e.entity_id)) openBlock.set(e.entity_id, e.ms);
    } else if (leavesBlocked(e.action) && openBlock.has(e.entity_id)) {
      closeEpisode(e.entity_id, openBlock.get(e.entity_id)!, e.ms);
      openBlock.delete(e.entity_id);
    }
  }
  for (const [taskId, from] of openBlock) closeEpisode(taskId, from, null);
  blockedEpisodes.sort((a, b) => a.from.localeCompare(b.from) || a.task_id.localeCompare(b.task_id));

  // Burndown: one point per UTC day of the window, scope-creep overlay.
  const burnStart = startMs !== null ? Math.floor(startMs / DAY_MS) * DAY_MS : enumStart;
  const burndown: BurndownPoint[] = [];
  if (Number.isFinite(burnStart) && burnStart <= endMs) {
    const cutoffs: number[] = [];
    for (let d = burnStart, n = 0; d <= endMs && n < MAX_DAYS; d += DAY_MS, n++) cutoffs.push(Math.min(d + DAY_MS - 1, endMs));
    const span = cutoffs.length > 1 ? cutoffs.length - 1 : 1;
    const openAt = (id: string, c: number) => {
      const d = life.get(id)?.doneMs;
      return memberAtInclusive(id, c) && !(d !== undefined && d <= c);
    };
    cutoffs.forEach((c, i) => {
      const inScope = memberIds.filter(id => firstFrom(id) <= c);
      burndown.push({
        day: utcDay(c),
        committed_remaining: committedIds.filter(id => openAt(id, c)).length,
        remaining: memberIds.filter(id => openAt(id, c)).length,
        scope: inScope.length,
        added_cumulative: inScope.filter(id => !committedSet.has(id)).length,
        ideal_remaining: Math.round(committedIds.length * (1 - i / span) * 100) / 100,
      });
    });
  }

  const deployUnresolved = deployFailures.filter(d => !d.resolved).length;
  const blockedUnresolved = blockedEpisodes.filter(b => !b.resolved).length;
  const ratio = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 1000 : null);
  const summary: SprintSummary = {
    duration_days: startMs !== null && Number.isFinite(endMs) ? Math.round(((endMs - startMs) / DAY_MS) * 10) / 10 : null,
    committed: set(committedIds),
    added: set(addedIds),
    removed: set(removedIds),
    closed: set(closedIds),
    committed_closed: set(committedClosedIds),
    committed_closed_ratio: ratio(committedClosedIds.length, committedIds.length),
    carried: set(totals.member_task_ids.filter(id => memberAtInclusive(id, endMs) && stillOpenAt(id, endMs))),
    closed_without_validation: set(closedIds.filter(id => !passingValidation.has(id))),
    validation_pass_rate: ratio(totals.validations_passed, totals.validations_run),
    deploy_failures: { count: deployFailures.length, unresolved_count: deployUnresolved, items: deployFailures },
    long_blocked: { threshold_hours: thresholdHours, count: blockedEpisodes.length, unresolved_count: blockedUnresolved, items: blockedEpisodes },
    unresolved_incidents: deployUnresolved + blockedUnresolved,
    burndown,
  };

  return {
    sprint: {
      id: input.sprint.id,
      name: input.sprint.name,
      goal: input.sprint.goal ?? "",
      status: input.sprint.status,
      starts_at: input.sprint.starts_at ? (normalizeTimestamp(input.sprint.starts_at) ?? String(input.sprint.starts_at)) : null,
      ends_at: input.sprint.ends_at ? (normalizeTimestamp(input.sprint.ends_at) ?? String(input.sprint.ends_at)) : null,
    },
    window: {
      start: startMs !== null ? new Date(startMs).toISOString() : null,
      end: Number.isFinite(endMs) ? new Date(endMs).toISOString() : generatedAt,
    },
    group_by: groupBy,
    estimate_weights: input.estimate_weights,
    rows,
    totals,
    summary,
    generated_at: generatedAt,
  };
}
