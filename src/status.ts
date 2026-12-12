/** gh-601: `underwright status` — one read-only answer to "is the fleet
 *  healthy and is work flowing". Six sections composed from existing store
 *  reads (no new persistence, no control verbs):
 *
 *    nodes     projectNode liveness / poll_liveness, heartbeat + poll ages
 *    jobs      running/queued plus outcome_reason rollup over a window
 *    dispatch  open/claimed/blocked; DoR-complete vs untriaged vs dep-blocked
 *              (the `estimate<>'' AND ac_ids<>'[]'` gate matchForNode applies)
 *    seats     seat_states freshness against the metewright staleness window
 *    schedule  last schedule_firings receipt per policy entry + next expected
 *    ha        leader holder/generation/lease and whether this member is fenced
 *
 *  `collectStatus` gathers raw inputs through IStore; `buildStatus` is pure
 *  (fault rules live here, exported for tests and the validation script). */
import type { IStore, IntakeTaskRow, OpsJobRow, OpsReadout, OpsSeatRow } from "./istore.js";
export type { OpsJobRow, OpsReadout, OpsSeatRow };
import { normalizeTimestamp } from "./digest.js";
import { cronMatches, parseSchedule, type ScheduleEntry } from "./schedule-policy.js";

/** HA member readiness as served by /ha/readiness and the serve process's
 *  election controller (deploy line's HaReadiness is structurally a superset).
 *  Declared here so status composes on stores with or without HA wired. */
export interface StatusReadiness {
  ready: boolean;
  state?: string | null;
  domain_id: string;
  instance_id?: string | null;
  holder_id: string | null;
  generation: number | string | null;
  epoch?: number | null;
  lease_expires_at: string | number | Date | null;
  reason?: string | null;
  leader_url?: string | null;
}

export type SectionLevel = "ok" | "warn" | "fault" | "n/a" | "unknown";
export const STATUS_SECTIONS = ["nodes", "jobs", "dispatch", "seats", "schedule", "ha"] as const;
export type StatusSectionName = typeof STATUS_SECTIONS[number];

export interface StatusThresholds {
  /** Approved node whose heartbeat is older than this is silent (fault). */
  silent_minutes: number;
  /** Job outcome rollup window. */
  window_hours: number;
  /** Seat observation older than this reads as fossilized. */
  seat_stale_minutes: number;
}
export const DEFAULT_THRESHOLDS: StatusThresholds = { silent_minutes: 10, window_hours: 24, seat_stale_minutes: 30 };

/** HA picture for the member being asked. `mode: "none"` = single-node store. */
export type HaInput =
  | { mode: "none" }
  | {
      mode: "ha";
      /** True when this member would admit writes. */
      ready: boolean;
      state?: string | null;
      domain_id?: string | null;
      instance_id?: string | null;
      holder_id: string | null;
      generation: number;
      epoch?: number | null;
      lease_expires_at: string | null;
      reason?: string | null;
      leader_url?: string | null;
      /** Where the picture came from: serve readiness, a gated 503, or the db. */
      source: "readiness" | "gate" | "db";
    };

export interface StatusInputs {
  now: number;
  nodes: any[];
  jobs: OpsJobRow[];
  tasks: { id: string; status: string; unfinished_blockers?: string[] }[];
  intake: IntakeTaskRow[];
  seats: OpsSeatRow[];
  schedule: { entries: ScheduleEntry[]; last: Record<string, { slot: string; fired_at: unknown; status: string } | null> };
  ha: HaInput;
}

export interface StatusSection { status: SectionLevel; faults: string[]; warnings: string[]; [k: string]: unknown }
export interface StatusReport {
  generated_at: string;
  ok: boolean;
  /** "<section>: <reason>" for every fault, in section order. */
  faults: string[];
  thresholds: StatusThresholds;
  sections: Record<StatusSectionName, StatusSection>;
}

const ms = (raw: unknown): number | null => {
  const iso = normalizeTimestamp(raw as any);
  return iso ? Date.parse(iso) : null;
};
const age = (raw: unknown, now: number): number | null => { const t = ms(raw); return t == null ? null : now - t; };
const minutes = (v: number | null) => v == null ? null : Math.round(v / 6000) / 10;

const level = (faults: string[], warnings: string[]): SectionLevel => faults.length ? "fault" : warnings.length ? "warn" : "ok";

/** The intake gate matchForNode applies: estimate set and at least one ac_id. */
export function dorComplete(row: Pick<IntakeTaskRow, "estimate" | "ac_ids">): boolean {
  if (!row.estimate) return false;
  let ac: unknown = row.ac_ids;
  if (typeof ac === "string") { try { ac = JSON.parse(ac || "[]"); } catch { ac = []; } }
  return Array.isArray(ac) && ac.length > 0;
}

function nodesSection(nodes: any[], now: number, t: StatusThresholds): StatusSection {
  const faults: string[] = [], warnings: string[] = [];
  const limit = t.silent_minutes * 60_000;
  const rows = nodes.map(n => {
    const seenAge = typeof n.last_heartbeat_age_ms === "number" ? n.last_heartbeat_age_ms : age(n.last_seen_at, now);
    const pollAge = age(n.last_poll_at, now);
    const active = n.state === "approved";
    const silent = active && (seenAge == null || seenAge > limit);
    const wedged = active && !silent && n.poll_liveness === "silent";
    const name = n.name ?? n.id;
    if (silent) faults.push(`node ${name} silent ${seenAge == null ? "(never seen)" : `${minutes(seenAge)}m`} > ${t.silent_minutes}m`);
    if (wedged) faults.push(`node ${name} heartbeating but poll-silent ${minutes(pollAge)}m (wedge)`);
    if (active && !silent && !wedged && n.liveness !== "online") warnings.push(`node ${name} liveness=${n.liveness}`);
    return {
      id: n.id, name, state: n.state, liveness: n.liveness, poll_liveness: n.poll_liveness,
      last_seen_at: n.last_seen_at ?? null, last_seen_age_min: minutes(seenAge),
      last_poll_at: n.last_poll_at ?? null, last_poll_age_min: minutes(pollAge),
      current_job_id: n.current_job_id ?? null,
      daemon_version: n.daemon_version ?? "unknown", build_time: n.build_time ?? null,
      freshness: !active ? n.state : silent ? "silent" : wedged ? "wedged" : "fresh",
    };
  });
  const approved = rows.filter(r => r.state === "approved");
  if (!approved.length) warnings.push("no approved nodes enrolled");
  return {
    status: level(faults, warnings), faults, warnings,
    total: rows.length, approved: approved.length,
    healthy: approved.filter(r => r.freshness === "fresh").length, nodes: rows,
  };
}

function jobsSection(jobs: OpsJobRow[], now: number, t: StatusThresholds): StatusSection {
  const faults: string[] = [], warnings: string[] = [];
  const since = now - t.window_hours * 3_600_000;
  const running = jobs.filter(j => j.status === "running").map(j => ({
    id: j.id, type: j.type, task_id: j.task_id, agent_id: j.agent_id, node: j.target_node_id,
    started_at: normalizeTimestamp(j.started_at as any), age_min: minutes(age(j.started_at, now)),
  }));
  const queued = jobs.filter(j => j.status === "queued").length;
  const finished = jobs.filter(j => (j.status === "done" || j.status === "failed") && (ms(j.finished_at) ?? 0) >= since);
  const done = finished.filter(j => j.status === "done").length;
  const failedRows = finished.filter(j => j.status === "failed");
  const outcome_reasons: Record<string, number> = {};
  for (const j of failedRows) {
    const k = j.outcome_reason || "unspecified";
    outcome_reasons[k] = (outcome_reasons[k] ?? 0) + 1;
  }
  if (failedRows.length && failedRows.length >= done) warnings.push(`${failedRows.length} failed vs ${done} done in ${t.window_hours}h`);
  return {
    status: level(faults, warnings), faults, warnings,
    window_hours: t.window_hours, running: running.length, queued, done, failed: failedRows.length,
    outcome_reasons, running_jobs: running,
  };
}

function dispatchSection(tasks: StatusInputs["tasks"], intake: IntakeTaskRow[]): StatusSection {
  const faults: string[] = [], warnings: string[] = [];
  const blockers = new Map(tasks.map(t => [t.id, t.unfinished_blockers ?? []]));
  const counts: Record<string, number> = { open: 0, claimed: 0, in_review: 0, blocked: 0, done: 0 };
  let dispatchable = 0, untriaged = 0, dep_blocked = 0;
  for (const r of intake) {
    counts[r.status] = (counts[r.status] ?? 0) + 1;
    if (r.status !== "open") continue;
    if (!dorComplete(r)) untriaged++;
    else if ((blockers.get(r.id) ?? []).length) dep_blocked++;
    else dispatchable++;
  }
  if (counts.open > 0 && dispatchable === 0) faults.push(`0 dispatchable of ${counts.open} open (untriaged=${untriaged}, dep_blocked=${dep_blocked})`);
  else if (untriaged > 0) warnings.push(`${untriaged} open task(s) untriaged (no estimate or ac_ids) — dispatch skips them`);
  return {
    status: level(faults, warnings), faults, warnings,
    ...counts, dor_complete: dispatchable + dep_blocked, dispatchable, untriaged, dep_blocked,
  };
}

function seatsSection(seats: OpsSeatRow[], now: number, t: StatusThresholds): StatusSection {
  const faults: string[] = [], warnings: string[] = [];
  const limit = t.seat_stale_minutes * 60_000;
  const rows = seats.map(s => {
    const a = age(s.observed_at, now);
    return {
      provider: s.provider, account: s.account_key, seat: s.seat, node: s.node, state: s.state,
      observed_at: normalizeTimestamp(s.observed_at as any), age_min: minutes(a),
      freshness: a != null && a <= limit ? "fresh" : "fossilized",
    };
  });
  const stale = rows.filter(r => r.freshness !== "fresh");
  if (stale.length) warnings.push(`${stale.length}/${rows.length} seat(s) fossilized (> ${t.seat_stale_minutes}m since observation)`);
  const by_state: Record<string, number> = {};
  for (const r of rows) by_state[r.state] = (by_state[r.state] ?? 0) + 1;
  return {
    status: rows.length ? level(faults, warnings) : "n/a", faults, warnings,
    total: rows.length, fresh: rows.length - stale.length, fossilized: stale.length, by_state, seats: rows,
  };
}

const MINUTE = 60_000;
/** Cron period estimate: gap between the two most recent matching minutes
 *  (bounded 8-day look-back). Exported for tests. */
export function cronPeriodMs(entry: ScheduleEntry, now: number): number | null {
  if (!entry.cron) return null;
  const hits: number[] = [];
  for (let t = Math.floor(now / MINUTE) * MINUTE, end = t - 8 * 86_400_000; t > end && hits.length < 2; t -= MINUTE) {
    if (cronMatches(entry.cron, new Date(t))) hits.push(t);
  }
  return hits.length === 2 ? hits[0] - hits[1] : null;
}
function nextCron(entry: ScheduleEntry, now: number): number | null {
  if (!entry.cron) return null;
  for (let t = Math.floor(now / MINUTE) * MINUTE + MINUTE, end = t + 8 * 86_400_000; t < end; t += MINUTE) {
    if (cronMatches(entry.cron, new Date(t))) return t;
  }
  return null;
}

function scheduleSection(schedule: StatusInputs["schedule"], now: number): StatusSection {
  const faults: string[] = [], warnings: string[] = [];
  const rows = schedule.entries.map(e => {
    const last = schedule.last[e.name] ?? null;
    const lastAt = last ? ms(last.fired_at) : null;
    const period = e.interval_seconds ? e.interval_seconds * 1000 : cronPeriodMs(e, now);
    const next = e.interval_seconds
      ? (Math.floor(now / period!) + 1) * period!
      : nextCron(e, now);
    const overdue = period != null && (lastAt == null || now - lastAt > 2 * period);
    if (overdue) faults.push(lastAt == null
      ? `${e.name} has never fired`
      : `${e.name} last fired ${minutes(now - lastAt)}m ago (> 2× ${minutes(period)}m interval)`);
    else if (last?.status === "failed") warnings.push(`${e.name} last firing failed`);
    return {
      name: e.name, action: e.action.type, cadence: e.interval_seconds ? `every ${e.interval_seconds}s` : e.cron?.expr,
      last_fired_at: lastAt == null ? null : new Date(lastAt).toISOString(), last_status: last?.status ?? null,
      last_age_min: lastAt == null ? null : minutes(now - lastAt),
      next_expected_at: next == null ? null : new Date(next).toISOString(),
      freshness: overdue ? "overdue" : "fresh",
    };
  });
  return { status: rows.length ? level(faults, warnings) : "n/a", faults, warnings, entries: rows };
}

function haSection(ha: HaInput, now: number): StatusSection {
  const faults: string[] = [], warnings: string[] = [];
  if (ha.mode === "none") return { status: "n/a", faults, warnings, mode: "single", writes_fenced: false };
  const leaseAt = ha.lease_expires_at ? Date.parse(ha.lease_expires_at) : NaN;
  const lease_ms_left = Number.isFinite(leaseAt) ? leaseAt - now : null;
  const lease_fresh = lease_ms_left != null && lease_ms_left > 0;
  const fenced = !ha.ready;
  if (fenced) faults.push(`writes fenced on ${ha.instance_id ?? "this member"} (${ha.reason ?? `holder=${ha.holder_id ?? "none"} gen=${ha.generation}`})`);
  if (!lease_fresh) faults.push(ha.holder_id ? `leader ${ha.holder_id} lease expired` : "no leader holds the lease");
  return {
    status: level(faults, warnings), faults, warnings,
    mode: "ha", source: ha.source, domain_id: ha.domain_id ?? null, instance_id: ha.instance_id ?? null,
    state: ha.state ?? null, holder_id: ha.holder_id, generation: ha.generation, epoch: ha.epoch ?? null,
    lease_expires_at: ha.lease_expires_at, lease_ms_left, lease_fresh, leader_url: ha.leader_url ?? null,
    writes_fenced: fenced,
  };
}

export function buildStatus(input: StatusInputs, thresholds: Partial<StatusThresholds> = {}): StatusReport {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const sections: StatusReport["sections"] = {
    nodes: nodesSection(input.nodes, input.now, t),
    jobs: jobsSection(input.jobs, input.now, t),
    dispatch: dispatchSection(input.tasks, input.intake),
    seats: seatsSection(input.seats, input.now, t),
    schedule: scheduleSection(input.schedule, input.now),
    ha: haSection(input.ha, input.now),
  };
  return finish(sections, t, input.now);
}

function finish(sections: StatusReport["sections"], t: StatusThresholds, now: number): StatusReport {
  const faults = STATUS_SECTIONS.flatMap(name => sections[name].faults.map(f => `${name}: ${f}`));
  return { generated_at: new Date(now).toISOString(), ok: faults.length === 0, faults, thresholds: t, sections };
}

/** Report for a member that refused the read (HA gate 503): only the fence
 *  is knowable; every other section is unknown. */
export function gatedStatus(ha: HaInput, thresholds: Partial<StatusThresholds> = {}, now = Date.now()): StatusReport {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const unknown = (): StatusSection => ({ status: "unknown", faults: [], warnings: ["member refused reads (not leader) — query the leader"] });
  return finish({
    nodes: unknown(), jobs: unknown(), dispatch: unknown(), seats: unknown(), schedule: unknown(),
    ha: haSection(ha, now),
  }, t, now);
}

export function haFromReadiness(r: StatusReadiness, source: "readiness" | "gate" = "readiness"): HaInput {
  return {
    mode: "ha", ready: r.ready, state: r.state, domain_id: r.domain_id, instance_id: r.instance_id,
    holder_id: r.holder_id, generation: Number(r.generation ?? 0), epoch: r.epoch ?? null,
    lease_expires_at: r.lease_expires_at ? new Date(r.lease_expires_at).toISOString() : null,
    reason: r.reason, leader_url: r.leader_url, source,
  };
}

export type StatusStore = Pick<IStore, "listNodes" | "listTasks" | "intakeTasks" | "opsReadout" | "lastScheduleFiring">;

export interface CollectOptions {
  /** Raw policy `schedule` value (defaults to none). */
  schedule?: unknown;
  ha?: () => HaInput | Promise<HaInput>;
  now?: number;
}

/** Gather every section's raw inputs through read-only store calls. */
export async function collectStatus(store: StatusStore, opts: CollectOptions = {}): Promise<StatusInputs> {
  const now = opts.now ?? Date.now();
  let entries: ScheduleEntry[] = [];
  try { entries = parseSchedule(opts.schedule); } catch { entries = []; }
  const [nodes, tasks, intake, readout, ha] = await Promise.all([
    store.listNodes(), store.listTasks(), store.intakeTasks(), store.opsReadout(),
    opts.ha ? opts.ha() : ({ mode: "none" } as HaInput),
  ]);
  const last: StatusInputs["schedule"]["last"] = {};
  for (const e of entries) last[e.name] = await store.lastScheduleFiring(e.name);
  return { now, nodes, tasks, intake, jobs: readout.jobs, seats: readout.seats, schedule: { entries, last }, ha };
}

const mark = (s: SectionLevel) => ({ ok: "OK   ", warn: "WARN ", fault: "FAULT", "n/a": "n/a  ", unknown: "???  " })[s];

/** Human-readable rendering — one block per section, faults first-class. */
export function formatStatus(r: StatusReport): string {
  const out: string[] = [];
  const s = r.sections;
  const head = (name: StatusSectionName, line: string) => {
    out.push(`[${mark(s[name].status)}] ${name.padEnd(8)} ${line}`);
    for (const f of s[name].faults) out.push(`          ! ${f}`);
    for (const w of s[name].warnings) out.push(`          ~ ${w}`);
  };
  const n = s.nodes as any;
  head("nodes", n.status === "unknown" ? "" : `${n.healthy}/${n.approved} approved healthy (${n.total} enrolled)`);
  for (const x of n.nodes ?? []) {
    out.push(`            ${String(x.name).padEnd(20)} ${String(x.freshness).padEnd(10)} seen ${x.last_seen_age_min ?? "-"}m poll ${x.last_poll_age_min ?? "-"}m (${x.poll_liveness}) job=${x.current_job_id ?? "-"} build=${x.daemon_version}`);
  }
  const j = s.jobs as any;
  head("jobs", j.status === "unknown" ? "" : `running=${j.running} queued=${j.queued} | ${j.window_hours}h: done=${j.done} failed=${j.failed}${Object.keys(j.outcome_reasons).length ? " (" + Object.entries(j.outcome_reasons).map(([k, v]) => `${k}=${v}`).join(", ") + ")" : ""}`);
  for (const x of j.running_jobs ?? []) out.push(`            ${x.id} ${x.type} task=${x.task_id ?? "-"} node=${x.node ?? "-"} ${x.age_min ?? "-"}m`);
  const d = s.dispatch as any;
  head("dispatch", d.status === "unknown" ? "" : `open=${d.open} claimed=${d.claimed} in_review=${d.in_review} blocked=${d.blocked} | dispatchable=${d.dispatchable} untriaged=${d.untriaged} dep_blocked=${d.dep_blocked}`);
  const se = s.seats as any;
  head("seats", se.status === "unknown" ? "" : se.total ? `${se.fresh}/${se.total} fresh, ${se.fossilized} fossilized (${Object.entries(se.by_state).map(([k, v]) => `${k}=${v}`).join(", ")})` : "no seat_states observed");
  for (const x of se.seats ?? []) out.push(`            ${`${x.provider}/${x.seat}`.padEnd(28)} ${String(x.state).padEnd(12)} ${x.freshness} ${x.age_min ?? "-"}m${x.node ? ` @${x.node}` : ""}`);
  const sc = s.schedule as any;
  head("schedule", sc.status === "unknown" ? "" : sc.entries.length ? `${sc.entries.length} entr${sc.entries.length === 1 ? "y" : "ies"}` : "no policy schedule");
  for (const x of sc.entries ?? []) out.push(`            ${String(x.name).padEnd(20)} ${String(x.freshness).padEnd(8)} last=${x.last_fired_at ?? "never"} (${x.last_status ?? "-"}) next=${x.next_expected_at ?? "-"}`);
  const h = s.ha as any;
  head("ha", h.mode === "ha"
    ? `holder=${h.holder_id ?? "none"} gen=${h.generation} lease ${h.lease_fresh ? `fresh ${Math.round(h.lease_ms_left / 1000)}s` : "EXPIRED"} | this member ${h.instance_id ?? "?"}: ${h.writes_fenced ? "FENCED" : "writable"}`
    : "single-node store (no HA fence)");
  out.push(r.ok ? "status: ok" : `status: ${r.faults.length} fault(s)`);
  return out.join("\n");
}
