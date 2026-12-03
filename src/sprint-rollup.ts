// gh-312 (feeds gh-307): sprint rollup — burndown + health reconstructed from
// sprint_tasks membership intervals and the task audit log. Zero stored rollup
// state: the store fetches raw rows with portable SELECTs and every number the
// dashboard sprint view shows is computed HERE, so the view is a pure
// projection (rubric: no independent aggregation logic in the renderer).
//
// Reconstruction rules:
//   - Membership at instant t: some interval with added_at <= t < removed_at.
//   - Status at instant t: replay task events <= t (created → open, claimed →
//     claimed, released/lease_expired → open, completed → done, status:X → X,
//     reconciled → data.to). Re-opened tasks drop out of "done" again.
//   - Blocked at t: status 'blocked', or a `blocked` escalation event not yet
//     followed by `unblocked`/completion.
//   - Burndown cutoffs: end of every UTC day intersecting the sprint window,
//     clamped to as_of; remaining = members at cutoff not done at cutoff.

import { normalizeTimestamp } from "./time.js";

export interface SprintRollupOptions {
  /** ISO cutoff; default now. */
  as_of?: string;
  /** Hours without task activity before a non-done item is flagged stale (default 48). */
  stale_hours?: number;
}

export interface SprintRollupInput {
  sprint: { id: string; name: string; goal?: string | null; status: string; starts_at?: unknown; ends_at?: unknown };
  membership: { task_id: string; added_at: unknown; removed_at?: unknown; added_by?: string | null; removed_by?: string | null }[];
  tasks: { id: string; title?: string | null; status?: string | null; estimate?: string | null; ac_ids?: unknown }[];
  events: { entity_id: string; action: string; actor: string; data?: unknown; created_at: unknown }[];
  evidence: { task_id: string; kind: string; exit_code?: number | null; ac_ids?: unknown; created_at: unknown }[];
  /** Live claims rows (lease state is not journaled; used only for lease expiry). */
  claims: { task_id: string; agent_id: string; lease_expires: unknown }[];
  /** Artifacts on member tasks (planning/closeout links). */
  artifacts: { id: string; task_id: string; kind: string; title?: string | null; created_at: unknown }[];
  as_of?: string;
  stale_hours?: number;
}

export interface BurndownPoint {
  day: string;
  cutoff: string;
  /** Members at cutoff. */
  scope: number;
  /** Members at cutoff whose reconstructed status is done. */
  done: number;
  /** scope - done. */
  remaining: number;
  /** Membership intervals opened / closed during this day. */
  added: number;
  removed: number;
  /** Members that transitioned to done during this day. */
  completed: number;
  /** Linear ideal remaining (scope at sprint start → 0 at ends_at); null without ends_at. */
  ideal: number | null;
}

export interface SprintRollupItem {
  task_id: string;
  title: string;
  status: string;
  member: boolean;
  added_at: string;
  removed_at: string | null;
  added_after_activation: boolean;
  claim_holder: string | null;
  claim_lease_expires: string | null;
  claim_stale: boolean;
  blocked: boolean;
  last_activity_at: string | null;
  idle_hours: number | null;
  stale: boolean;
  ac_total: number;
  ac_covered: number;
  evidence_pct: number;
  evidence_count: number;
}

export interface SprintRollupResult {
  sprint: { id: string; name: string; goal: string; status: string; starts_at: string | null; ends_at: string | null };
  as_of: string;
  stale_hours: number;
  summary: {
    scope: number;
    done: number;
    remaining: number;
    completion_pct: number;
    days_total: number | null;
    days_elapsed: number | null;
    days_remaining: number | null;
    blocked: number;
    stale: number;
    claim_stale: number;
    evidence_pct: number;
  };
  scope_creep: { added_after_activation: number; removed: number; task_ids: string[] };
  burndown: BurndownPoint[];
  items: SprintRollupItem[];
  artifacts: { id: string; task_id: string; kind: string; title: string; created_at: string }[];
  generated_at: string;
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_DAYS = 400;
/** Artifacts surfaced as sprint planning / closeout links. */
const LINK_TITLE = /\b(sprint|planning|plan|closeout|close-out|retro|retrospective)\b/i;

const msOf = (raw: unknown): number | null => {
  const iso = normalizeTimestamp(raw);
  if (!iso) return null;
  const n = Date.parse(iso);
  return Number.isNaN(n) ? null : n;
};
const iso = (ms: number) => new Date(ms).toISOString();
const pct = (num: number, den: number) => (den ? Math.round((num / den) * 1000) / 10 : 0);

function parseJson(d: unknown): any {
  if (d && typeof d === "object") return d;
  if (typeof d === "string") { try { return JSON.parse(d); } catch { return undefined; } }
  return undefined;
}
function acList(raw: unknown): string[] {
  const v = parseJson(raw);
  return Array.isArray(v) ? v.map(String) : [];
}

/** Pick the sprint the view should show: active → newest planned → newest closed. */
export function pickSprint<T extends { status: string; created_at?: unknown; starts_at?: unknown; ends_at?: unknown }>(sprints: T[]): T | undefined {
  const by = (s: T) => msOf(s.starts_at) ?? msOf(s.created_at) ?? 0;
  const newest = (st: string) => sprints.filter(s => s.status === st).sort((a, b) => by(b) - by(a))[0];
  return newest("active") ?? newest("planned") ?? newest("closed");
}

type Ev = { action: string; actor: string; data: any; ms: number };

/** Status + blocked flag + claim holder for one task at `cutoff`. */
function stateAt(evs: Ev[], cutoff: number, fallbackStatus: string) {
  let status: string | null = null;
  let blockedFlag = false;
  let holder: string | null = null;
  let doneMs: number | null = null;
  for (const e of evs) {
    if (e.ms > cutoff) break;
    const a = e.action;
    if (a === "created") status ??= "open";
    else if (a === "claimed") { status = "claimed"; holder = e.actor; }
    else if (a === "released" || a === "lease_expired") { if (status !== "done") status = "open"; holder = null; }
    else if (a === "completed") { status = "done"; holder = null; blockedFlag = false; }
    else if (a.startsWith("status:")) { status = a.slice(7); if (status === "open" || status === "done") holder = null; }
    else if (a === "reconciled" && typeof e.data?.to === "string") status = e.data.to;
    else if (a === "blocked") blockedFlag = true;
    else if (a === "unblocked") { blockedFlag = false; if (status === "blocked") status = "open"; }
    if (status === "done" && doneMs === null) doneMs = e.ms;
    if (status !== "done") doneMs = null;
  }
  const s = status ?? fallbackStatus;
  return { status: s, blocked: s === "blocked" || (blockedFlag && s !== "done"), holder, doneMs };
}

export function computeSprintRollup(input: SprintRollupInput): SprintRollupResult {
  const generatedAt = new Date().toISOString();
  const asOf = (input.as_of ? msOf(input.as_of) : null) ?? Date.now();
  const staleHours = input.stale_hours && input.stale_hours > 0 ? input.stale_hours : 48;
  const startMs = msOf(input.sprint.starts_at);
  const endsMs = msOf(input.sprint.ends_at);
  const windowEnd = Math.min(endsMs ?? Infinity, asOf);

  const intervals = input.membership
    .map(m => ({ task_id: m.task_id, from: msOf(m.added_at), to: msOf(m.removed_at) }))
    .filter((m): m is { task_id: string; from: number; to: number | null } => m.from !== null);
  const memberAt = (taskId: string, t: number) =>
    intervals.some(i => i.task_id === taskId && i.from <= t && t < (i.to ?? Infinity));

  const taskById = new Map(input.tasks.map(t => [t.id, t]));
  const evByTask = new Map<string, Ev[]>();
  for (const e of input.events) {
    const ms = msOf(e.created_at);
    if (ms === null) continue;
    const list = evByTask.get(e.entity_id) ?? [];
    list.push({ action: e.action, actor: e.actor, data: parseJson(e.data) ?? {}, ms });
    evByTask.set(e.entity_id, list);
  }
  for (const l of evByTask.values()) l.sort((a, b) => a.ms - b.ms);
  const state = (taskId: string, t: number) =>
    stateAt(evByTask.get(taskId) ?? [], t, String(taskById.get(taskId)?.status ?? "open"));

  // ---- Burndown --------------------------------------------------------
  const firstAdd = Math.min(...intervals.map(i => i.from), Infinity);
  const seriesStart = startMs ?? (Number.isFinite(firstAdd) ? firstAdd : null);
  const burndown: BurndownPoint[] = [];
  if (seriesStart !== null && seriesStart <= windowEnd) {
    const dayStart0 = Math.floor(seriesStart / DAY_MS) * DAY_MS;
    const taskIds = [...new Set(intervals.map(i => i.task_id))];
    const scopeAtStart = taskIds.filter(id => memberAt(id, seriesStart)).length;
    for (let d = dayStart0, n = 0; d <= windowEnd && n < MAX_DAYS; d += DAY_MS, n++) {
      const cutoff = Math.min(d + DAY_MS - 1, windowEnd);
      const lo = d, hi = d + DAY_MS;
      let scope = 0, done = 0, completed = 0;
      for (const id of taskIds) {
        if (!memberAt(id, cutoff)) continue;
        scope++;
        const st = state(id, cutoff);
        if (st.status === "done") {
          done++;
          if (st.doneMs !== null && st.doneMs >= lo && st.doneMs < hi) completed++;
        }
      }
      const added = intervals.filter(i => i.from >= lo && i.from < hi && i.from <= cutoff).length;
      const removed = intervals.filter(i => i.to !== null && i.to >= lo && i.to < hi && i.to <= cutoff).length;
      let ideal: number | null = null;
      if (endsMs !== null && endsMs > seriesStart) {
        const frac = Math.min(1, Math.max(0, (cutoff - seriesStart) / (endsMs - seriesStart)));
        ideal = Math.round(scopeAtStart * (1 - frac) * 10) / 10;
      }
      burndown.push({ day: iso(d).slice(0, 10), cutoff: iso(cutoff), scope, done, remaining: scope - done, added, removed, completed, ideal });
    }
  }

  // ---- Items (one row per task that was ever a member) -----------------
  const claimByTask = new Map(input.claims.map(c => [c.task_id, c]));
  const evidenceByTask = new Map<string, SprintRollupInput["evidence"]>();
  for (const ev of input.evidence) {
    const ms = msOf(ev.created_at);
    if (ms === null || ms > asOf) continue;
    const l = evidenceByTask.get(ev.task_id) ?? [];
    l.push(ev);
    evidenceByTask.set(ev.task_id, l);
  }
  const lastIntervalByTask = new Map<string, { from: number; to: number | null }>();
  const firstAddByTask = new Map<string, number>();
  for (const i of [...intervals].sort((a, b) => a.from - b.from)) {
    if (i.from > asOf) continue;
    lastIntervalByTask.set(i.task_id, i);
    if (!firstAddByTask.has(i.task_id)) firstAddByTask.set(i.task_id, i.from);
  }
  const items: SprintRollupItem[] = [];
  for (const [taskId, iv] of lastIntervalByTask) {
    const task = taskById.get(taskId);
    const st = state(taskId, asOf);
    const member = memberAt(taskId, asOf);
    const claim = claimByTask.get(taskId);
    const leaseMs = claim ? msOf(claim.lease_expires) : null;
    const holder = st.holder ?? (st.status === "claimed" ? claim?.agent_id ?? null : null);
    const claimStale = holder !== null && claim?.agent_id === holder && leaseMs !== null && leaseMs < asOf;
    const evs = (evByTask.get(taskId) ?? []).filter(e => e.ms <= asOf);
    const evid = evidenceByTask.get(taskId) ?? [];
    const lastMs = Math.max(evs.length ? evs[evs.length - 1].ms : -Infinity,
      ...evid.map(e => msOf(e.created_at) ?? -Infinity));
    const idle = Number.isFinite(lastMs) ? Math.floor((asOf - lastMs) / HOUR_MS) : null;
    const acs = acList(task?.ac_ids);
    const covered = new Set(evid.flatMap(e => acList(e.ac_ids)).filter(a => acs.includes(a)));
    const addedAfter = startMs !== null && (input.sprint.status !== "planned") &&
      [...intervals].some(i => i.task_id === taskId && i.from > startMs && i.from <= asOf);
    items.push({
      task_id: taskId,
      title: String(task?.title ?? ""),
      status: st.status,
      member,
      added_at: iso(firstAddByTask.get(taskId)!),
      removed_at: iv.to !== null && iv.to <= asOf ? iso(iv.to) : null,
      added_after_activation: addedAfter,
      claim_holder: holder,
      claim_lease_expires: holder && claim?.agent_id === holder && leaseMs !== null ? iso(leaseMs) : null,
      claim_stale: claimStale,
      blocked: st.blocked,
      last_activity_at: Number.isFinite(lastMs) ? iso(lastMs) : null,
      idle_hours: idle,
      stale: member && st.status !== "done" && (claimStale || (idle !== null && idle >= staleHours)),
      ac_total: acs.length,
      ac_covered: covered.size,
      evidence_pct: pct(covered.size, acs.length),
      evidence_count: evid.length,
    });
  }
  // Blocked first, then stale, then open work, then done, then removed.
  const rank = (i: SprintRollupItem) => !i.member ? 5 : i.blocked ? 0 : i.stale ? 1 : i.status === "done" ? 4 : 2;
  items.sort((a, b) => rank(a) - rank(b) || a.task_id.localeCompare(b.task_id));

  // ---- Summary ---------------------------------------------------------
  const members = items.filter(i => i.member);
  const doneN = members.filter(i => i.status === "done").length;
  const acTotal = members.reduce((n, i) => n + i.ac_total, 0);
  const acCovered = members.reduce((n, i) => n + i.ac_covered, 0);
  const daysTotal = startMs !== null && endsMs !== null ? Math.ceil((endsMs - startMs) / DAY_MS) : null;
  const daysElapsed = startMs !== null ? Math.max(0, Math.min(daysTotal ?? Infinity, Math.floor((asOf - startMs) / DAY_MS))) : null;
  const daysRemaining = endsMs !== null ? Math.max(0, Math.ceil((endsMs - asOf) / DAY_MS)) : null;

  const creepIds = items.filter(i => i.added_after_activation).map(i => i.task_id).sort();
  const removedN = startMs === null ? 0 : intervals.filter(i => i.to !== null && i.to > startMs && i.to <= asOf).length;

  const memberIdSet = new Set(lastIntervalByTask.keys());
  const artifacts = input.artifacts
    .filter(a => memberIdSet.has(a.task_id) && (LINK_TITLE.test(String(a.title ?? "")) || a.kind === "spec" || a.kind === "handoff"))
    .map(a => ({ id: a.id, task_id: a.task_id, kind: a.kind, title: String(a.title ?? ""), created_at: normalizeTimestamp(a.created_at) ?? String(a.created_at) }))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));

  return {
    sprint: {
      id: input.sprint.id,
      name: input.sprint.name,
      goal: String(input.sprint.goal ?? ""),
      status: input.sprint.status,
      starts_at: startMs !== null ? iso(startMs) : null,
      ends_at: endsMs !== null ? iso(endsMs) : null,
    },
    as_of: iso(asOf),
    stale_hours: staleHours,
    summary: {
      scope: members.length,
      done: doneN,
      remaining: members.length - doneN,
      completion_pct: pct(doneN, members.length),
      days_total: daysTotal,
      days_elapsed: daysElapsed,
      days_remaining: daysRemaining,
      blocked: members.filter(i => i.blocked).length,
      stale: members.filter(i => i.stale).length,
      claim_stale: members.filter(i => i.claim_stale).length,
      evidence_pct: pct(acCovered, acTotal),
    },
    scope_creep: { added_after_activation: creepIds.length, removed: removedN, task_ids: creepIds },
    burndown,
    items,
    artifacts,
    generated_at: generatedAt,
  };
}
