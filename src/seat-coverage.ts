/** gh-96: seat coverage monitor — every required work class keeps a live seat.
 *
 *  gh-94's capability matrix lets operators say which agents may do which
 *  work classes. That opens a new failure mode: a coverage gap. When every
 *  `review`-capable seat is quota-limited or offline, review work piles up
 *  silently. This module closes it:
 *
 *  1. Evaluate: for each required role (declared in `capabilities`, named in
 *     `seat_coverage.roles`, or carrying open demand), count seats that are
 *     eligible under the matrix AND usable — node polling, harness installed
 *     and auth ready, smoke not broken, quota open after the control plane's
 *     observed-exhaustion overlay (the same overlay dispatch uses).
 *  2. Remediate first: with demand waiting, route the top task to an eligible
 *     seat through the ordinary launch-agent submit path — trying each
 *     eligible seat in turn (the alternate-seat step) — before telling anyone.
 *  3. Warn: an unremediable gap (or one remediation did not close within the
 *     grace window) goes to the human mailbox and the notify webhook, with
 *     severity scaled by pending demand and a lettered-options reply.
 *  4. Dedup: one warning per gap per cooldown (re-warned early only when the
 *     severity rises), and one resolution notice when coverage restores.
 *
 *  State is durable (events table, `seat_coverage/<role>`), so restarts
 *  neither re-spam nor forget an open gap. Not to be confused with
 *  coverage.ts, which parses test-coverage evidence. */
import type { CoverageEventRow, CoverageNode, CoverageTask, IStore, SeatCoverageSnapshot } from "./istore.js";
import {
  capabilityAllows, costTierOf, getCapabilities, preferenceScore, roleOf,
  type Capabilities, type WorkClass, type WorkRole,
} from "./capabilities.js";
import { buildLaunchSpec, matchTaskToNode, repoFromSpecRef } from "./node-dispatch.js";
import { projectNode, quotaAllows, smokeBlocks } from "./node-protocol.js";
import {
  getDispatchPolicy, getHumanNotifyPolicy, getModelRouting, getRubric, launchTimeoutSeconds, loadPolicy, type Policy,
} from "./policy.js";
import { normalizeTimestamp } from "./digest.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export const COVERAGE_ENTITY = "seat_coverage";
export const COVERAGE_ACTOR = "coverage-monitor";

// ---------------------------------------------------------------- store SQL
// Shared verbatim by SqliteStore and PgStore (portable SQL, `?` params).

/** Approved nodes, raw — the store overlays capacity before handing them on. */
export const COVERAGE_NODES_SQL =
  "SELECT id,name,state,policy_json,last_seen_at,last_poll_at,capabilities_json,capabilities_observed_at FROM nodes WHERE state='approved' ORDER BY created_at";
/** Open tasks; the store drops those still waiting on blockers. */
export const COVERAGE_TASKS_SQL =
  "SELECT id,title,status,type,review_kind,estimate,ac_ids,spec_ref,priority,updated_at FROM tasks WHERE status='open' ORDER BY priority, created_at";
/** Latest event per (role, action) — enough to rebuild each gap's state. */
export const COVERAGE_EVENTS_SQL =
  `SELECT id, entity_id, action, data, created_at FROM events WHERE id IN (
     SELECT MAX(id) FROM events WHERE entity_type='${COVERAGE_ENTITY}'
       AND action IN ('coverage_gap','coverage_remediating','coverage_restored')
     GROUP BY entity_id, action)`;

// ---------------------------------------------------------------- snapshot

export type { CoverageEventAction, CoverageEventRow, CoverageNode, CoverageTask, SeatCoverageSnapshot } from "./istore.js";

const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));

/** Store helper: one raw node row + its overlaid capabilities → CoverageNode. */
export function coverageNodeRow(row: any, overlaidCapabilities: string, now = Date.now()): CoverageNode {
  const p = projectNode(row, now);
  let policy: unknown = row.policy_json;
  try { if (typeof policy === "string") policy = JSON.parse(policy || "{}"); } catch { policy = {}; }
  return {
    id: row.id, name: row.name ?? row.id, poll_liveness: p.poll_liveness, liveness: p.liveness,
    policy, capabilities_json: overlaidCapabilities, capabilities_observed_at: p.capabilities_observed_at,
  };
}

/** Store helper: raw node row capabilities as a JSON string (jsonb-safe). */
export function rawCapabilities(row: any): string {
  return str(row.capabilities_json ?? {}) || "{}";
}

/** Store helper: one COVERAGE_EVENTS_SQL row → CoverageEventRow. */
export function coverageEventRow(row: any): CoverageEventRow {
  let data: any = row.data;
  try { if (typeof data === "string") data = JSON.parse(data || "{}"); } catch { data = {}; }
  return {
    id: Number(row.id), role: String(row.entity_id), action: row.action,
    created_at: normalizeTimestamp(row.created_at) ?? String(row.created_at), data: data ?? {},
  };
}

// ---------------------------------------------------------------- policy

export interface SeatCoverageRule {
  enabled?: boolean;
  check_minutes?: number;
  cooldown_hours?: number;
  remediation_grace_minutes?: number;
  remediate?: boolean;
  critical_demand?: number;
  roles?: string[];
  notify_agent?: string;
  webhook_url?: string;
}

export interface SeatCoveragePolicy {
  enabled: boolean;
  check_minutes: number;
  /** One warning per gap per window (re-warned early only on rising severity). */
  cooldown_hours: number;
  /** How long a remediation may take to restore coverage before warning. */
  remediation_grace_minutes: number;
  /** false = warn only, never launch. */
  remediate: boolean;
  /** Open tasks of a role at which a zero-coverage gap is critical. */
  critical_demand: number;
  /** Explicit required roles; null derives them from the capability matrix. */
  roles: string[] | null;
  notify_agent: string;
  webhook_url: string | null;
}

function positive(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Policy `seat_coverage` block. On by default, but inert until the policy
 *  declares roles (a `capabilities` matrix or `seat_coverage.roles`): with no
 *  matrix every agent may do everything, and starvation covers "no seats". */
export function getSeatCoveragePolicy(policy: Policy = loadPolicy()): SeatCoveragePolicy {
  const raw = (policy as any).seat_coverage;
  const rule: SeatCoverageRule = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const roles = Array.isArray(rule.roles)
    ? [...new Set(rule.roles.filter((r): r is string => typeof r === "string").map(r => r.trim().toLowerCase()).filter(Boolean))]
    : null;
  const webhook = typeof rule.webhook_url === "string" && rule.webhook_url.trim() ? rule.webhook_url.trim() : null;
  return {
    enabled: rule.enabled !== false,
    check_minutes: positive(rule.check_minutes, 5),
    cooldown_hours: positive(rule.cooldown_hours, 6),
    remediation_grace_minutes: positive(rule.remediation_grace_minutes, 30),
    remediate: rule.remediate !== false,
    critical_demand: positive(rule.critical_demand, 5),
    roles: roles?.length ? roles : null,
    notify_agent: typeof rule.notify_agent === "string" && rule.notify_agent.trim() ? rule.notify_agent.trim() : "human",
    webhook_url: webhook ?? getHumanNotifyPolicy(policy).webhook_url,
  };
}

// ---------------------------------------------------------------- evaluation

export type CoverageSeverity = "ok" | "low" | "high" | "critical";
const SEVERITY_RANK: Record<CoverageSeverity, number> = { ok: 0, low: 1, high: 2, critical: 3 };

export interface SeatStatus {
  agent_id: string;
  node: string;
  node_id: string;
  harness: string;
  usable: boolean;
  /** Why the seat cannot take work now; null when usable. */
  reason: string | null;
}

export interface RoleCoverage {
  role: string;
  /** Open, unblocked tasks of this role. */
  demand: number;
  /** Usable eligible seats (agent ids). */
  usable: string[];
  /** Every eligible seat, usable or not, with the reason it is not. */
  seats: SeatStatus[];
  covered: boolean;
  severity: CoverageSeverity;
}

export interface CoverageReport {
  /** false when no role is required — the monitor is inert. */
  active: boolean;
  roles: RoleCoverage[];
  /** Roles with zero usable seats. */
  gaps: string[];
  generated_at: string;
}

/** A work class standing in for a role with no pending demand. */
const REPRESENTATIVE: Record<WorkRole, WorkClass> = {
  develop: { type: "feature" },
  review: { type: "review", review_kind: "code" },
  design: { type: "design" },
  triage: { type: "triage" },
  verify: { type: "verify" },
  groom: { type: "groom" },
};
const ROLE_TYPE: Record<string, string> = { develop: "feature", review: "review", design: "design", triage: "triage", verify: "verify", groom: "groom" };

/** The role a task's type maps to (capabilities.roleOf). */
export const taskRole = (t: { type?: string | null }) => roleOf(t.type);

/** Roles that must keep a seat: explicit `seat_coverage.roles`, else every
 *  role the matrix names in a `roles` list — plus any role with open demand
 *  while a matrix is active (a role nobody declared can still jam). */
export function requiredRoles(caps: Capabilities, cfg: SeatCoveragePolicy, tasks: readonly CoverageTask[]): string[] {
  const out = new Set<string>(cfg.roles ?? []);
  if (!cfg.roles) for (const e of Object.values(caps.entries)) for (const r of e.roles ?? []) out.add(r);
  if (caps.active || cfg.roles) for (const t of tasks) out.add(taskRole(t));
  return [...out].sort();
}

/** Every installed harness on every node, as a seat with its usability. */
export function nodeSeats(nodes: readonly CoverageNode[], now = Date.now()): SeatStatus[] {
  const seats: SeatStatus[] = [];
  for (const node of nodes) {
    let inv: { harnesses?: any[] } = {};
    try { inv = JSON.parse(node.capabilities_json || "{}"); } catch { inv = {}; }
    for (const h of inv.harnesses ?? []) {
      if (!h?.id || !h.installed) continue;
      const reason = node.poll_liveness !== "polling" ? `node_${node.poll_liveness}`
        : h.auth_status !== "ready" ? `auth_${h.auth_status ?? "unknown"}`
        : smokeBlocks(h) ? "smoke_failed"
        : !quotaAllows(h.quota, now) ? "quota_exhausted"
        : null;
      seats.push({ agent_id: `${h.id}@${node.name}`, node: node.name, node_id: node.id, harness: h.id, usable: reason === null, reason });
    }
  }
  return seats;
}

/** May this agent take work of `role`? With demand, it must be able to take
 *  at least one waiting task; otherwise a representative task of the role. */
export function eligibleForRole(agentId: string, role: string, caps: Capabilities, demand: readonly WorkClass[]): boolean {
  if (demand.length) return demand.some(t => capabilityAllows(agentId, t, caps));
  const rep = REPRESENTATIVE[role as WorkRole] ?? { type: ROLE_TYPE[role] ?? role };
  return capabilityAllows(agentId, rep, caps);
}

export function severityFor(covered: boolean, demand: number, criticalDemand: number): CoverageSeverity {
  if (covered) return "ok";
  if (demand >= criticalDemand) return "critical";
  return demand > 0 ? "high" : "low";
}

/** Pure: coverage of every required role from one snapshot. */
export function evaluateCoverage(
  snapshot: Pick<SeatCoverageSnapshot, "nodes" | "tasks">,
  caps: Capabilities,
  cfg: SeatCoveragePolicy,
  now = Date.now(),
): CoverageReport {
  const roles = requiredRoles(caps, cfg, snapshot.tasks);
  const seats = nodeSeats(snapshot.nodes, now);
  const out: RoleCoverage[] = roles.map(role => {
    const demandTasks = snapshot.tasks.filter(t => taskRole(t) === role);
    const eligible = seats.filter(s => eligibleForRole(s.agent_id, role, caps, demandTasks));
    const usable = eligible.filter(s => s.usable).map(s => s.agent_id);
    const covered = usable.length > 0;
    return {
      role, demand: demandTasks.length, usable, seats: eligible, covered,
      severity: severityFor(covered, demandTasks.length, cfg.critical_demand),
    };
  });
  return {
    active: roles.length > 0,
    roles: out,
    gaps: out.filter(r => !r.covered).map(r => r.role),
    generated_at: new Date(now).toISOString(),
  };
}

// ---------------------------------------------------------------- remediation

export type CoverageStore = Pick<IStore, "seatCoverageSnapshot" | "log" | "sendMessage" | "submitNodeTask">;

export interface RemediationAttempt {
  ok: boolean;
  kind: string;
  detail: string;
  agent_id?: string;
  node?: string;
  task_id?: string;
  job_id?: string;
}

export interface RemediationContext {
  store: CoverageStore;
  snapshot: SeatCoverageSnapshot;
  caps: Capabilities;
  policy: Policy;
  now: number;
}

/** One remediation strategy. Returns its attempts in order; the first ok
 *  attempt closes remediation for this tick. */
export type Remediator = (gap: RoleCoverage, ctx: RemediationContext) => Promise<RemediationAttempt[]>;

const MAX_LAUNCH_ATTEMPTS = 8;

/** Launch-agent dispatch: route the highest-priority waiting task of the
 *  role to an eligible seat on an approved node through the ordinary
 *  submit_node_task path — which re-checks freshness, auth, quota (with the
 *  observed overlay) and node policy, and dedupes per task+agent. Nodes the
 *  matcher can place on are tried most-preferred/cheapest first; a refused
 *  submit falls through to the next eligible seat. */
export const launchAgentRemediator: Remediator = async (gap, ctx) => {
  const dispatch = getDispatchPolicy(ctx.policy);
  if (!dispatch.enabled) return [{ ok: false, kind: "launch-agent", detail: "dispatch disabled by policy" }];
  const routing = getModelRouting(ctx.policy);
  const attempts: RemediationAttempt[] = [];
  const tasks = ctx.snapshot.tasks.filter(t => taskRole(t) === gap.role);
  for (const task of tasks) {
    const placements = ctx.snapshot.nodes
      .map(node => {
        try {
          return { node, m: matchTaskToNode(task, {
            name: node.name, policy: node.policy, capabilitiesJson: node.capabilities_json,
            capabilitiesObservedAt: node.capabilities_observed_at,
          }, dispatch, routing, ctx.now, new Set(), ctx.caps) };
        } catch {
          return { node, m: { skip: "no_harness" as const } }; // malformed node policy: not a placement
        }
      })
      .filter((p): p is { node: CoverageNode; m: { match: any } } => "match" in p.m)
      .sort((a, b) =>
        preferenceScore(b.m.match.agent_id, task, ctx.caps) - preferenceScore(a.m.match.agent_id, task, ctx.caps)
        || costTierOf(a.m.match.agent_id, ctx.caps) - costTierOf(b.m.match.agent_id, ctx.caps));
    for (const { node, m } of placements) {
      if (attempts.length >= MAX_LAUNCH_ATTEMPTS) return attempts;
      const match = m.match;
      const spec = buildLaunchSpec({
        taskId: task.id, agentId: match.agent_id, host: node.name, jobId: `coverage-${gap.role}`,
        workspace: match.workspace, harness: match.harness, model: match.model, model_flag: match.model_flag,
        promptExtra: getRubric(repoFromSpecRef(task.spec_ref), ctx.policy)?.prompt,
        timeoutSeconds: launchTimeoutSeconds(task.estimate, ctx.policy),
      });
      let res: any;
      try {
        res = await ctx.store.submitNodeTask({ target_node_id: node.id, node_spec: spec as any, task_id: task.id, agent_id: match.agent_id });
      } catch (e: any) {
        res = { error: String(e?.message ?? e) };
      }
      const base = { kind: "launch-agent", agent_id: match.agent_id, node: node.name, task_id: task.id };
      if (res?.error) attempts.push({ ...base, ok: false, detail: String(res.error) });
      else {
        attempts.push({ ...base, ok: true, job_id: res?.id, detail: res?.deduped ? "launch already queued" : "launch queued" });
        return attempts;
      }
    }
  }
  if (!attempts.length) attempts.push({ ok: false, kind: "launch-agent", detail: "no eligible seat can launch (none online with a ready, quota-open harness)" });
  return attempts;
};

/** Default order: launch-agent (each eligible seat in turn = alternate seat),
 *  then human escalation (the warn path). Resident-agent activation (gh-40)
 *  slots in here when it lands. */
export const DEFAULT_REMEDIATORS: readonly Remediator[] = [launchAgentRemediator];

// ---------------------------------------------------------------- notify

async function post(target: string | null, body: unknown, fetchImpl: typeof fetch) {
  if (!target) return { sent: false, reason: "no webhook configured" };
  try {
    const res = await fetchImpl(target, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { sent: res.ok, status: res.status };
  } catch (error: any) {
    return { sent: false, error: String(error?.message ?? error) };
  }
}

const seatList = (seats: SeatStatus[]) =>
  seats.length ? seats.map(s => `${s.agent_id} (${s.reason ?? "usable"})`).join(", ") : "none — no installed seat is allowed this role";

/** Lettered-options mailbox text for an unremediable gap. */
export function gapWarning(gap: RoleCoverage, cfg: SeatCoveragePolicy, attempts: RemediationAttempt[], note?: string): string {
  const head = gap.demand > 0
    ? `${gap.demand} open task(s) waiting — expect a log-jam`
    : "no work waiting yet — the next task of this class will stall";
  const tried = attempts.length
    ? attempts.map(a => `${a.kind}${a.agent_id ? ` ${a.agent_id}` : ""}: ${a.detail}`).join("; ")
    : gap.demand > 0 ? (cfg.remediate ? "none possible" : "disabled (seat_coverage.remediate=false)") : "not attempted (no demand)";
  return [
    `[underwright] ${gap.severity.toUpperCase()} seat coverage gap: role "${gap.role}" has 0 usable seats; ${head}.`,
    `Eligible seats: ${seatList(gap.seats)}`,
    `Remediation: ${tried}${note ? ` (${note})` : ""}`,
    "Reply with a letter:",
    "  A) Bring a seat back — re-auth the harness, wait for the quota reset, or restart the node daemon for a seat above",
    `  B) Widen capabilities — allow "${gap.role}" for another agent in underwright.policy.json \`capabilities\``,
    `  C) Accept the gap — the backlog waits; this warning repeats after ${cfg.cooldown_hours}h unless severity rises`,
  ].join("\n");
}

// ---------------------------------------------------------------- check

export type RoleAction = "ok" | "remediating" | "remediation_pending" | "warned" | "suppressed" | "restored";

export interface RoleCheck {
  role: string;
  action: RoleAction;
  severity: CoverageSeverity;
  attempts?: RemediationAttempt[];
  webhook?: { sent: boolean; status?: number; error?: string; reason?: string };
}

export interface CoverageCheckResult {
  report: CoverageReport;
  roles: RoleCheck[];
}

interface GapState {
  gap?: CoverageEventRow;
  remediating?: CoverageEventRow;
  restored?: CoverageEventRow;
}

function gapStates(events: readonly CoverageEventRow[]): Map<string, GapState> {
  const m = new Map<string, GapState>();
  for (const e of events) {
    const s = m.get(e.role) ?? {};
    if (e.action === "coverage_gap") s.gap = e;
    else if (e.action === "coverage_remediating") s.remediating = e;
    else if (e.action === "coverage_restored") s.restored = e;
    m.set(e.role, s);
  }
  return m;
}

/** An event belongs to the open gap when it is newer than the last restore. */
const open = (e: CoverageEventRow | undefined, s: GapState) => Boolean(e && (!s.restored || e.id > s.restored.id));
const ms = (e: CoverageEventRow | undefined) => (e ? Date.parse(e.created_at) : NaN);

/** One monitor tick: evaluate, remediate, warn with cooldown, announce
 *  restoration. All state lives in the events table. */
export async function checkCoverage(
  store: CoverageStore,
  policy: Policy = loadPolicy(),
  opts: { fetchImpl?: typeof fetch; now?: number; remediators?: readonly Remediator[] } = {},
): Promise<CoverageCheckResult> {
  const now = opts.now ?? Date.now();
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const remediators = opts.remediators ?? DEFAULT_REMEDIATORS;
  const cfg = getSeatCoveragePolicy(policy);
  const caps = getCapabilities(policy);
  const snapshot = await store.seatCoverageSnapshot();
  const report = evaluateCoverage(snapshot, caps, cfg, now);
  const states = gapStates(snapshot.events);
  const results: RoleCheck[] = [];
  const iso = new Date(now).toISOString();

  const notify = async (event: string, severity: string, gap: RoleCoverage, text: string, extra: Record<string, unknown> = {}) => {
    const payload = {
      event, severity, role: gap.role, demand: gap.demand, usable: gap.usable,
      seats: gap.seats.map(s => ({ agent_id: s.agent_id, reason: s.reason })),
      timestamp: iso, text, content: text, ...extra,
    };
    const webhook = await post(cfg.webhook_url, payload, fetchImpl);
    try { await store.sendMessage(cfg.notify_agent, COVERAGE_ACTOR, text); } catch { /* in-band is best effort */ }
    return { payload, webhook };
  };

  // Roles no longer required but with an open gap (matrix changed) restore too.
  const evaluated = new Set(report.roles.map(r => r.role));
  const orphaned: RoleCoverage[] = [...states.entries()]
    .filter(([r, st]) => !evaluated.has(r) && (open(st.gap, st) || open(st.remediating, st))).map(([r]) => r)
    .map(role => ({ role, demand: 0, usable: [], seats: [], covered: true, severity: "ok" as const }));

  for (const gap of [...report.roles, ...orphaned]) {
    const s = states.get(gap.role) ?? {};
    const warnedOpen = open(s.gap, s);
    const remedOpen = open(s.remediating, s);

    if (gap.covered) {
      if (!warnedOpen && !remedOpen) { results.push({ role: gap.role, action: "ok", severity: "ok" }); continue; }
      const text = `[underwright] seat coverage restored: role "${gap.role}" has ${gap.usable.length} usable seat(s)` +
        (gap.usable.length ? ` (${gap.usable.join(", ")})` : " (no longer required)");
      let webhook: RoleCheck["webhook"];
      let payload: Record<string, unknown> = { usable: gap.usable, after_warning: warnedOpen };
      if (warnedOpen) {
        const sent = await notify("seat_coverage_restored", "info", gap, text);
        webhook = sent.webhook;
        payload = { ...sent.payload, webhook, after_warning: true };
      }
      await store.log(COVERAGE_ENTITY, gap.role, "coverage_restored", COVERAGE_ACTOR, payload);
      results.push({ role: gap.role, action: "restored", severity: "ok", ...(webhook ? { webhook } : {}) });
      continue;
    }

    // Gap. Remediation first, when there is work for the seat to take.
    let attempts: RemediationAttempt[] = [];
    let note: string | undefined;
    if (gap.demand > 0 && cfg.remediate) {
      const pendingSince = remedOpen ? ms(s.remediating) : NaN;
      if (remedOpen && now - pendingSince < cfg.remediation_grace_minutes * MINUTE_MS) {
        results.push({ role: gap.role, action: "remediation_pending", severity: gap.severity });
        continue;
      }
      if (!remedOpen) {
        const ctx: RemediationContext = { store, snapshot, caps, policy, now };
        for (const remediate of remediators) {
          const tried = await remediate(gap, ctx);
          attempts.push(...tried);
          if (tried.some(a => a.ok)) break;
        }
        if (attempts.some(a => a.ok)) {
          await store.log(COVERAGE_ENTITY, gap.role, "coverage_remediating", COVERAGE_ACTOR, {
            severity: gap.severity, demand: gap.demand, attempts, timestamp: iso,
          });
          results.push({ role: gap.role, action: "remediating", severity: gap.severity, attempts });
          continue;
        }
      } else {
        note = `remediation at ${s.remediating!.created_at} did not restore coverage within ${cfg.remediation_grace_minutes}m`;
        attempts = (s.remediating!.data?.attempts as RemediationAttempt[] | undefined) ?? [];
      }
    }

    // Unremediable: warn once per cooldown; a rise in severity re-warns.
    if (warnedOpen) {
      const lastSeverity = (s.gap!.data?.severity as CoverageSeverity) ?? "low";
      const rising = SEVERITY_RANK[gap.severity] > (SEVERITY_RANK[lastSeverity] ?? 0);
      if (!rising && now - ms(s.gap) < cfg.cooldown_hours * HOUR_MS) {
        results.push({ role: gap.role, action: "suppressed", severity: gap.severity, attempts });
        continue;
      }
    }
    const text = gapWarning(gap, cfg, attempts, note);
    const { payload, webhook } = await notify("seat_coverage_gap", gap.severity, gap, text, { attempts });
    await store.log(COVERAGE_ENTITY, gap.role, "coverage_gap", COVERAGE_ACTOR, { ...payload, webhook });
    results.push({ role: gap.role, action: "warned", severity: gap.severity, attempts, webhook });
  }
  return { report, roles: results };
}

// ---------------------------------------------------------------- surface

export interface CoverageSurface {
  active: boolean;
  generated_at: string;
  gaps: string[];
  roles: Array<{
    role: string; covered: boolean; severity: CoverageSeverity; demand: number;
    usable: string[]; down: Array<{ agent_id: string; reason: string | null }>;
    /** Open gap state from the monitor: warned_at / remediating_since. */
    warned_at?: string; remediating_since?: string;
  }>;
}

/** Board/digest section: current coverage plus the monitor's open-gap state. */
export async function coverageSurface(
  store: Pick<IStore, "seatCoverageSnapshot">,
  policy: Policy = loadPolicy(),
  now = Date.now(),
): Promise<CoverageSurface> {
  const snapshot = await store.seatCoverageSnapshot();
  const report = evaluateCoverage(snapshot, getCapabilities(policy), getSeatCoveragePolicy(policy), now);
  const states = gapStates(snapshot.events);
  return {
    active: report.active,
    generated_at: report.generated_at,
    gaps: report.gaps,
    roles: report.roles.map(r => {
      const s = states.get(r.role) ?? {};
      return {
        role: r.role, covered: r.covered, severity: r.severity, demand: r.demand, usable: r.usable,
        down: r.seats.filter(x => !x.usable).map(x => ({ agent_id: x.agent_id, reason: x.reason })),
        ...(open(s.gap, s) ? { warned_at: s.gap!.created_at } : {}),
        ...(open(s.remediating, s) ? { remediating_since: s.remediating!.created_at } : {}),
      };
    }),
  };
}

/** Board output with a `coverage` section; a failing evaluation never breaks
 *  the board — it reports the error instead. */
export async function withCoverage<T extends object>(store: Pick<IStore, "seatCoverageSnapshot">, board: T, policy?: Policy): Promise<T & { coverage: CoverageSurface | { error: string } }> {
  try {
    return { ...board, coverage: await coverageSurface(store, policy ?? loadPolicy()) };
  } catch (e: any) {
    return { ...board, coverage: { error: String(e?.message ?? e) } };
  }
}

/** Run checkCoverage every `check_minutes` (policy re-read each tick). */
export function startCoverageMonitor(
  store: CoverageStore,
  opts: { intervalMs?: number; loadPolicy?: () => Policy; fetchImpl?: typeof fetch; onError?: (e: unknown) => void } = {},
) {
  const load = opts.loadPolicy ?? (() => loadPolicy());
  const onError = opts.onError ?? (e => console.error("[underwright] seat coverage check failed:", e));
  const intervalMs = opts.intervalMs ?? getSeatCoveragePolicy(load()).check_minutes * MINUTE_MS;
  let running = false;
  let pending: Promise<unknown> = Promise.resolve();
  const tick = () => {
    if (running) return;
    running = true;
    pending = (async () => {
      try {
        const policy = load();
        if (!getSeatCoveragePolicy(policy).enabled) return;
        await checkCoverage(store, policy, { fetchImpl: opts.fetchImpl });
      } catch (error) {
        onError(error);
      } finally {
        running = false;
      }
    })();
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
