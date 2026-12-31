/** gh-755: fleet status snapshot. Pure projection shared by SqliteStore and
 *  PgStore: the stores fetch rows with the portable SQL below, this module
 *  answers "what is each node doing" and "what can it work on, and if not, why".
 *  Read-only; dispatch keeps its own authoritative gate in leaseNodeJob. */
import { DISPATCH_DEPS_SATISFIED_SQL, repoFromSpecRef, workspaceForTask, type DispatchTask } from "./node-dispatch.js";
import type { DorNode } from "./policy.js";
import { NODE_STALE_MS, isoTimestamp, nodeAcceptsWork, nodePresence, projectNode, quotaAllows, smokeBlocks, type NodeOperationalState } from "./node-protocol.js";
import { computeNodeLeaseLoss, LEASE_LOST_DAILY_BLOCKER_THRESHOLD, type NodeLeaseLossStats } from "./lease-lost.js";

export const FLEET_NODES_SQL = "SELECT * FROM nodes WHERE state<>'revoked' ORDER BY name,id LIMIT 1000";
export const FLEET_JOBS_SQL =
  "SELECT j.id,j.task_id,j.agent_id,j.target_node_id,j.status,j.node_spec,j.created_at,j.started_at,t.title AS task_title " +
  "FROM jobs j LEFT JOIN tasks t ON t.id=j.task_id WHERE j.type='node' AND j.status IN ('queued','running') ORDER BY j.created_at,j.id";
/** Open, sized, unblocked tasks: the same readiness rule dispatch applies. */
export const FLEET_TASKS_SQL =
  "SELECT id,title,type,estimate,ac_ids,spec_ref,priority,updated_at FROM tasks " +
  `WHERE status='open' AND estimate<>'' AND ac_ids<>'[]' AND ${DISPATCH_DEPS_SATISFIED_SQL} ORDER BY priority,updated_at`;
/** Dispatch parks a harness on a node for 15 minutes after a failed launch.
 *  gh-802: lease_lost outcomes are daemon/transport retries, not harness failures. */
export const FLEET_RECENT_FAILURES_SQL =
  "SELECT agent_id,target_node_id,finished_at FROM jobs WHERE type='node' AND status='failed' AND finished_at IS NOT NULL " +
  "AND substr(dedupe_key,1,9)='dispatch:' AND substr(COALESCE(outcome_reason,''),1,5)<>'hook_' AND substr(COALESCE(outcome_reason,''),1,10)<>'lease_lost' ORDER BY finished_at DESC LIMIT 500";
/** gh-802: recent finished node jobs for per-node 24h/7d lease_lost rate. */
export const FLEET_LEASE_LOSS_SQL =
  "SELECT target_node_id,outcome_reason,finished_at FROM jobs WHERE type='node' AND status IN ('done','failed') " +
  "AND finished_at IS NOT NULL AND target_node_id IS NOT NULL ORDER BY finished_at DESC LIMIT 5000";
const FAILURE_COOLDOWN_MS = 15 * 60_000;

export type HarnessState = "ready" | "not_installed" | "missing_auth" | "quota_exhausted" | "smoke_failed" | "quarantined" | "cooling_down";
export type BlockerCode =
  | "paused" | "draining" | "offline" | "stale_capabilities" | "dispatch_disabled" | "task_type_not_allowed"
  | "missing_workspace" | "missing_harness" | "missing_harness_auth" | "quota_exhausted" | "harness_unhealthy"
  | "excessive_lease_loss";
export interface Blocker { code: BlockerCode; detail: string; harness?: string; resets_at?: string }
export interface FleetHarness { id: string; version: string; state: HarnessState; auth_status: string; quota: { state?: string; resets_at?: string }; detail?: string }
export interface FleetWork {
  workspace_id: string; repos: string[]; eligible: boolean; harnesses: string[]; blockers: Blocker[];
  ready_tasks: { count: number; by_estimate: Record<string, number>; sample: string[] };
}
export interface FleetJob { id: string; status: string; kind: string | null; task_id: string | null; task_title: string | null; agent_id: string; started_at: string | null }
export interface FleetNode {
  id: string; name: string; enrollment_state: string;
  operational_state: NodeOperationalState; operational_reason: string | null; operational_actor: string | null; operational_at: string | null;
  /** Out of rotation with nothing left running: safe to stop or update the host. */
  drained: boolean;
  liveness: string; poll_liveness: string; last_heartbeat_at: string | null; last_heartbeat_age_ms: number | null; last_poll_at: string | null;
  daemon_version: string; capabilities_freshness: string; allowed_task_types: string[];
  workspaces: { approved: string[]; attested: string[]; missing: string[] };
  capacity: { max_concurrency: number; active: number; free: number };
  /** gh-802: per-node 24h/7d lease_lost counts, rates, and health-blocker flag. */
  lease_loss: NodeLeaseLossStats;
  harnesses: FleetHarness[]; active_jobs: FleetJob[]; queued_jobs: FleetJob[]; work: FleetWork[]; summary: string;
}
export interface FleetStatus {
  generated_at: string; dispatch_enabled: boolean;
  totals: { nodes: number; online: number; running: number; paused: number; draining: number; active_jobs: number; queued_jobs: number; free_slots: number };
  /** Tasks whose workspace some enrolled online node can actually take. */
  executable_ready: number;
  /** Mapped workspaces that have form-ready tasks and zero eligible nodes. */
  inexecutable: { workspace_id: string; ready_tasks: number; reason: "no_eligible_node" }[];
  /** Repos with ready tasks but no dispatch.workspaces entry. Unmapped work is not dispatched. */
  unmapped_repos: { repo: string; ready_tasks: number; falls_back_to: string | null }[];
  nodes: FleetNode[];
}
export interface FleetStatusInput {
  now: number;
  /** nodes rows; capabilities_json already carries the capacity overlay. */
  nodes: Array<Record<string, any> & { state: string; broken: ReadonlyMap<string, { resets_at: string | null }> }>;
  jobs: any[]; tasks: any[]; recentFailures: any[];
  /** gh-802: finished node jobs (target_node_id, outcome_reason, finished_at) for per-node lease_lost rate. */
  recentJobs?: any[];
  /** gh-802: daily lease_lost threshold above which excessive_lease_loss fires. */
  maxLeaseLostPerDay?: number;
  dispatch: { enabled: boolean; default_workspace: string; workspaces: Record<string, string> };
  /** Default true: an unmapped GitHub repo does not fall back to default_workspace. */
  refuseUnmapped?: boolean;
}

/** Rows the groom gate reads. Narrower than fleetStatus so it can run inside a task transaction. */
export const DOR_NODES_SQL =
  "SELECT state, operational_state, last_seen_at, policy_json, capabilities_json, capabilities_observed_at FROM nodes WHERE state<>'revoked'";

/** Map node rows onto the executability view. `dor_ok` and `classes` are the #799 hooks;
 *  a harness with no classes serves every model tier. */
export function dorNodesFromRows(rows: any[], now = Date.now()): DorNode[] {
  return rows.map(row => {
    const policy = parse(row.policy_json);
    const caps = parse(row.capabilities_json);
    const observed = parseTs(row.capabilities_observed_at);
    const fresh = Number.isFinite(observed) && now - observed <= NODE_STALE_MS;
    const harnesses = Array.isArray(caps.harnesses) ? caps.harnesses : [];
    return {
      enrolled: row.state === "approved",
      online: nodeAcceptsWork(row) && nodePresence(row.last_seen_at, now) === "online" && fresh,
      workspace_ids: strings(policy.workspace_ids),
      harnesses: harnesses.filter((h: any) => h?.id).map((h: any) => ({
        ready: Boolean(h.installed) && h.auth_status === "ready" && !smokeBlocks(h) && quotaAllows(h.quota, now) && h.dor_ok !== false,
        ...(Array.isArray(h.classes) ? { classes: h.classes.filter((c: unknown): c is string => typeof c === "string") } : {}),
        ...(h.dor_ok === false ? { dor_ok: false as const } : {}),
      })),
    };
  });
}

/** Fleet snapshot view. Harness `state === "ready"` already folds quarantine, smoke, quota, and cooldown. */
export function dorNodesFromFleet(status: Pick<FleetStatus, "nodes">): DorNode[] {
  return status.nodes.map(n => ({
    enrolled: n.enrollment_state === "approved",
    online: n.operational_state === "running" && n.liveness === "online" && n.capabilities_freshness === "fresh" && !n.lease_loss?.exceeded,
    workspace_ids: n.workspaces.approved,
    harnesses: n.harnesses.filter(h => h.id).map(h => ({ ready: h.state === "ready" })),
  }));
}

const parse = (v: unknown): any => {
  if (typeof v !== "string") return v ?? {};
  try { return JSON.parse(v || "{}") ?? {}; } catch { return {}; }
};
/** SQLite datetime('now') is "YYYY-MM-DD HH:MM:SS" UTC; pg hands back Dates. */
const parseTs = (v: unknown): number => {
  const iso = isoTimestamp(v);
  return iso ? Date.parse(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`) : NaN;
};
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

function harnessState(h: any, broken: { resets_at: string | null } | undefined, cooling: boolean, now: number): Pick<FleetHarness, "state" | "detail"> & { resets_at?: string } {
  if (!h.installed) return { state: "not_installed", detail: "executable not installed on the host" };
  if (h.auth_status !== "ready") return { state: "missing_auth", detail: `auth_status is ${h.auth_status ?? "unknown"}` };
  if (smokeBlocks(h)) return { state: "smoke_failed", detail: `last smoke job failed (${h.smoke.kind ?? "other"})` };
  if (broken) return { state: "quarantined", detail: "quarantined after repeated failures on this node", ...(broken.resets_at ? { resets_at: broken.resets_at } : {}) };
  if (!quotaAllows(h.quota, now)) return { state: "quota_exhausted", detail: `quota is ${h.quota?.state}`, ...(h.quota?.resets_at ? { resets_at: h.quota.resets_at } : {}) };
  if (cooling) return { state: "cooling_down", detail: "a launch failed in the last 15 minutes" };
  return { state: "ready" };
}

const HARNESS_BLOCKER: Record<Exclude<HarnessState, "ready">, BlockerCode> = {
  not_installed: "missing_harness", missing_auth: "missing_harness_auth", quota_exhausted: "quota_exhausted",
  smoke_failed: "harness_unhealthy", quarantined: "harness_unhealthy", cooling_down: "harness_unhealthy",
};

export function buildFleetStatus(input: FleetStatusInput): FleetStatus {
  const { now, dispatch } = input;
  const reposOf = new Map<string, Set<string>>();
  const addRepo = (ws: string, repo?: string) => {
    if (!ws) return;
    const set = reposOf.get(ws) ?? new Set<string>();
    if (repo) set.add(repo);
    reposOf.set(ws, set);
  };
  for (const [repo, ws] of Object.entries(dispatch.workspaces)) addRepo(ws, repo);
  addRepo(dispatch.default_workspace);
  const tasksOf = new Map<string, any[]>();
  const unmapped = new Map<string, number>();
  const refuseUnmapped = input.refuseUnmapped !== false;
  for (const t of input.tasks) {
    const ws = workspaceForTask(t as DispatchTask, dispatch.workspaces, dispatch.default_workspace, { refuseUnmapped });
    tasksOf.set(ws, [...(tasksOf.get(ws) ?? []), t]);
    const repo = repoFromSpecRef(t.spec_ref);
    if (repo && !dispatch.workspaces[repo]) unmapped.set(repo, (unmapped.get(repo) ?? 0) + 1);
  }

  const jobsOf = new Map<string, FleetJob[]>();
  for (const j of input.jobs) {
    const list = jobsOf.get(j.target_node_id) ?? [];
    list.push({ id: j.id, status: j.status, kind: parse(j.node_spec).kind ?? null, task_id: j.task_id ?? null, task_title: j.task_title ?? null, agent_id: j.agent_id, started_at: isoTimestamp(j.started_at) });
    jobsOf.set(j.target_node_id, list);
  }

  const nodes = input.nodes.map((row): FleetNode => {
    const p = projectNode(row, now);
    const caps = parse(row.capabilities_json);
    const policy = parse(row.policy_json);
    const presence = nodePresence(row.last_seen_at, now);
    const jobs = jobsOf.get(row.id) ?? [];
    const active = jobs.filter(j => j.status === "running");
    const cooling = new Set(input.recentFailures
      .filter(f => f.target_node_id === row.id && now - parseTs(f.finished_at) < FAILURE_COOLDOWN_MS)
      .map(f => String(f.agent_id).split("@")[0]));
    const harnesses = p.harnesses.map((h: any): FleetHarness => {
      const { resets_at, ...s } = harnessState(h, row.broken.get(h.id), cooling.has(h.id), now);
      return { id: h.id, version: h.version, auth_status: h.auth_status, quota: { ...h.quota, ...(resets_at ? { resets_at } : {}) }, ...s };
    });
    const ready = harnesses.filter((h: FleetHarness) => h.state === "ready").map((h: FleetHarness) => h.id);
    const approved = strings(policy.workspace_ids);
    const attested = strings(caps.approved_workspace_ids);
    const allowed = strings(policy.allowed_task_types);
    const kinds = strings(caps.supported_operation_kinds);
    const accepts = nodeAcceptsWork(row);
    const max = Math.max(1, Number(caps.max_concurrency) || 1);
    const leaseLoss = computeNodeLeaseLoss(
      input.recentJobs ?? [],
      row.id,
      now,
      input.maxLeaseLostPerDay ?? LEASE_LOST_DAILY_BLOCKER_THRESHOLD,
    );

    // Blockers that apply whatever the workspace.
    const shared: Blocker[] = [];
    if (!accepts) shared.push({ code: p.operational_state as "paused" | "draining", detail: `node is ${p.operational_state}${p.operational_reason ? `: ${p.operational_reason}` : ""}` });
    if (presence !== "online") shared.push({ code: "offline", detail: `heartbeat is ${presence}, last seen ${p.last_seen_at ?? "never"}` });
    else if (!(now - parseTs(row.capabilities_observed_at) <= NODE_STALE_MS)) shared.push({ code: "stale_capabilities", detail: "capability inventory is missing or stale" });
    if (leaseLoss.exceeded) {
      shared.push({
        code: "excessive_lease_loss",
        detail: `lost ${leaseLoss.lost_24h} leases in 24h (${Math.round(leaseLoss.rate_24h * 100)}% of ${leaseLoss.finished_24h}; limit ${leaseLoss.threshold_24h}/day)`,
      });
    }
    if (!dispatch.enabled) shared.push({ code: "dispatch_disabled", detail: "dispatch.enabled is false in the control-plane policy" });
    if (!allowed.includes("launch-agent")) shared.push({ code: "task_type_not_allowed", detail: "node policy does not allow launch-agent" });
    else if (kinds.length && !kinds.includes("launch-agent")) shared.push({ code: "task_type_not_allowed", detail: "daemon does not support launch-agent" });
    if (!ready.length) {
      if (!harnesses.length) shared.push({ code: "missing_harness", detail: "no harness attested" });
      for (const h of harnesses) shared.push({
        code: HARNESS_BLOCKER[h.state as Exclude<HarnessState, "ready">], harness: h.id, detail: `${h.id}: ${h.detail}`,
        ...(h.quota.resets_at && h.state !== "missing_auth" && h.state !== "not_installed" ? { resets_at: h.quota.resets_at } : {}),
      });
    }

    const targets = [...new Set([...reposOf.keys(), ...approved, ...attested])].sort();
    const work = targets.map((ws): FleetWork => {
      const absent = [
        ...(attested.includes(ws) ? [] : ["not configured on the host"]),
        ...(approved.includes(ws) ? [] : ["not approved in the node policy"]),
      ];
      const blockers: Blocker[] = absent.length
        ? [{ code: "missing_workspace", detail: `workspace ${ws} is ${absent.join(" and ")}` }, ...shared] : shared;
      const tasks = tasksOf.get(ws) ?? [];
      const by_estimate: Record<string, number> = {};
      for (const t of tasks) by_estimate[t.estimate] = (by_estimate[t.estimate] ?? 0) + 1;
      return {
        workspace_id: ws, repos: [...(reposOf.get(ws) ?? [])].sort(), eligible: !blockers.length, harnesses: ready, blockers,
        ready_tasks: { count: tasks.length, by_estimate, sample: tasks.slice(0, 10).map(t => t.id) },
      };
    });

    return {
      id: row.id, name: row.name, enrollment_state: row.state,
      operational_state: p.operational_state, operational_reason: p.operational_reason, operational_actor: p.operational_actor, operational_at: p.operational_at,
      drained: !accepts && !active.length,
      liveness: p.liveness, poll_liveness: p.poll_liveness, last_heartbeat_at: p.last_seen_at, last_heartbeat_age_ms: p.last_heartbeat_age_ms, last_poll_at: p.last_poll_at,
      daemon_version: p.daemon_version, capabilities_freshness: p.capabilities_freshness, allowed_task_types: allowed,
      workspaces: { approved, attested, missing: approved.filter(w => !attested.includes(w)) },
      capacity: { max_concurrency: max, active: active.length, free: accepts && presence === "online" ? Math.max(0, max - active.length) : 0 },
      lease_loss: leaseLoss,
      harnesses, active_jobs: active, queued_jobs: jobs.filter(j => j.status === "queued"), work, summary: summarize(row.name, work, shared),
    };
  });

  const count = (f: (n: FleetNode) => boolean) => nodes.filter(f).length;
  const sum = (f: (n: FleetNode) => number) => nodes.reduce((a, n) => a + f(n), 0);
  const eligibleWs = new Set<string>();
  for (const n of nodes) for (const w of n.work) if (w.eligible) eligibleWs.add(w.workspace_id);
  const inexecutable: FleetStatus["inexecutable"] = [];
  let executable_ready = 0;
  for (const [ws, tasks] of tasksOf) {
    if (!ws || !tasks.length) continue;
    if (eligibleWs.has(ws)) { executable_ready += tasks.length; continue; }
    inexecutable.push({ workspace_id: ws, ready_tasks: tasks.length, reason: "no_eligible_node" });
    for (const n of nodes) {
      const w = n.work.find(x => x.workspace_id === ws);
      if (w) w.ready_tasks = { count: 0, by_estimate: {}, sample: [] };
    }
  }
  return {
    generated_at: new Date(now).toISOString(), dispatch_enabled: dispatch.enabled,
    totals: {
      nodes: nodes.length, online: count(n => n.last_heartbeat_at !== null && nodePresence(n.last_heartbeat_at, now) === "online"),
      running: count(n => n.operational_state === "running"), paused: count(n => n.operational_state === "paused"), draining: count(n => n.operational_state === "draining"),
      active_jobs: sum(n => n.active_jobs.length), queued_jobs: sum(n => n.queued_jobs.length), free_slots: sum(n => n.capacity.free),
    },
    executable_ready,
    inexecutable,
    unmapped_repos: [...unmapped].map(([repo, ready_tasks]) => ({
      repo, ready_tasks, falls_back_to: refuseUnmapped ? null : (dispatch.default_workspace || null),
    })),
    nodes,
  };
}

const label = (w: FleetWork) => w.repos.length ? `${w.workspace_id} (${w.repos.join(", ")})` : w.workspace_id;

function summarize(name: string, work: FleetWork[], shared: Blocker[]): string {
  if (shared.length) return `${name} cannot take work: ${shared.map(b => b.detail + (b.resets_at ? ` until ${b.resets_at}` : "")).join("; ")}`;
  const can = work.filter(w => w.eligible);
  const cannot = work.filter(w => !w.eligible);
  return [
    can.length ? `${name} can take ${can.map(label).join(", ")} with ${can[0].harnesses.join(", ")}` : `${name} has no usable workspace`,
    ...cannot.map(w => `not ${label(w)}: ${w.blockers.map(b => b.detail).join("; ")}`),
  ].join("; ");
}

/** Plain-text rendering for `underwright admin fleet-status --text`. */
export function formatFleetStatus(s: FleetStatus): string {
  const t = s.totals;
  const out = [`Fleet: ${t.nodes} nodes (${t.online} online; ${t.running} running, ${t.paused} paused, ${t.draining} draining), ${t.active_jobs} active jobs, ${t.queued_jobs} queued, ${t.free_slots} free slots`,
    `Executable ready: ${s.executable_ready}`];
  if (!s.dispatch_enabled) out.push("Dispatch is disabled in the control-plane policy.");
  for (const x of s.inexecutable) out.push(`Workspace ${x.workspace_id}: ${x.ready_tasks} task(s) not executable (${x.reason}).`);
  for (const r of s.unmapped_repos) {
    out.push(r.falls_back_to
      ? `Unmapped repo ${r.repo}: ${r.ready_tasks} ready task(s) run in ${r.falls_back_to}; add it to dispatch.workspaces.`
      : `Unmapped repo ${r.repo}: ${r.ready_tasks} ready task(s) are not dispatched (workspace_unmapped); add it to dispatch.workspaces.`);
  }
  for (const n of s.nodes) {
    out.push("", `${n.name} [${n.id}] ${n.operational_state}${n.operational_reason ? ` (${n.operational_reason}, by ${n.operational_actor})` : ""}${n.drained ? ", drained" : ""}`,
      `  heartbeat: ${n.liveness}, last ${n.last_heartbeat_at ?? "never"}; poll ${n.poll_liveness}; daemon ${n.daemon_version}`,
      `  capacity: ${n.capacity.active}/${n.capacity.max_concurrency} busy, ${n.queued_jobs.length} queued`,
      ...(n.lease_loss && (n.lease_loss.lost_7d > 0 || n.lease_loss.exceeded)
        ? [`  lease_loss: 24h ${n.lease_loss.lost_24h}/${n.lease_loss.finished_24h} (${Math.round(n.lease_loss.rate_24h * 100)}%), 7d ${n.lease_loss.lost_7d}/${n.lease_loss.finished_7d} (${Math.round(n.lease_loss.rate_7d * 100)}%)${n.lease_loss.exceeded ? " [BLOCKER: excessive_lease_loss]" : ""}`]
        : []),
      `  harnesses: ${n.harnesses.map(h => `${h.id}=${h.state}`).join(", ") || "none"}`);
    for (const j of n.active_jobs) out.push(`  job ${j.id}: ${j.task_id ?? j.kind ?? "-"} (${j.agent_id})`);
    for (const w of n.work) out.push(`  ${w.eligible ? "can" : "cannot"} work on ${label(w)}: ${w.eligible ? `${w.harnesses.join(", ")}; ${w.ready_tasks.count} ready task(s)` : w.blockers.map(b => b.detail).join("; ")}`);
  }
  return out.join("\n");
}
