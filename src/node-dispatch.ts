// gh-126 pull-through dispatch: pure matching helpers shared by SqliteStore and
// PgStore. When a node polls and has no queued job, the control plane evaluates
// eligible board tasks against that node's live capabilities and forms a
// launch-agent job. Nodes stay dumb pullers; routing stays centralized here.
import { LAUNCH_PROMPT } from "./dispatcher.js";
import {
  getDispatchPolicy,
  getModelRouting,
  tierForTask,
  modelForHarness,
  loadPolicy,
  type DispatchScoring,
} from "./policy.js";
import { nodeSpecAllowed, quotaAllows, smokeBlocks } from "./node-protocol.js";
import { capabilityError, getCapabilities, type Capabilities } from "./capabilities.js";

export interface DispatchTask {
  id: string;
  title: string;
  type: string;
  estimate: string;
  ac_ids: string;
  spec_ref: string | null;
  review_kind?: string | null;
  /** 'open' or 'claimed' (claimed rows are held by one of the polling node's agents). */
  status?: string;
  priority: number;
  updated_at: string;
}

/** Edge row: `task_id` waits on `blocker_id`. Callers pass only edges whose
 *  dependent is unfinished — done work no longer needs unblocking. */
export interface DependencyEdge { task_id: string; blocker_id: string }

/** Candidate SQL fetch size before scoring. Wider than the matcher's window so
 *  a high-fan-out task at a slightly worse priority can still surface. */
export const DISPATCH_CANDIDATE_POOL = 200;
/** How many ranked candidates the matcher walks per poll. */
export const DISPATCH_CANDIDATE_WINDOW = 25;

/** gh-94: agents the capability window filters against — harnesses this node
 *  can launch now (quota, readiness, backoff applied, as the matcher sees them)
 *  plus down seat pools with a return ETA, whose barred-elsewhere tasks the
 *  matcher must still reach so gh-566 can park them on the return. A returning
 *  seat counts only when this node could launch it once its gate reopens (the
 *  same reopenSeatGates rematch gh-566 parks with) — a seat this node does not
 *  run cannot fill the window. An exhausted specialist with no ETA is left
 *  out, so its work cannot hold the window. */
export function windowAgents(
  capabilitiesJson: string,
  dispatch: { harness_order: string[]; free_fallback?: readonly string[] },
  nodeName: string,
  now: number,
  avoid: ReadonlySet<string>,
  returningSeats: Iterable<string> = [],
  /** The node's raw attestation, before capacity overlays — what a reopened gate reverts to. */
  rawCapabilitiesJson: string = capabilitiesJson,
): string[] {
  const launchable = (caps: string) =>
    launchableHarnesses(caps, dispatch.harness_order, now, dispatch.free_fallback ?? []).filter(h => !avoid.has(h));
  const harnesses = new Set(launchable(capabilitiesJson));
  const seats = new Set(returningSeats);
  if (seats.size)
    for (const h of launchable(reopenSeatGates(capabilitiesJson, rawCapabilitiesJson, seats)))
      if (seats.has(h)) harnesses.add(h);
  return [...harnesses].map(h => `${h}@${nodeName}`);
}

/** gh-94: take the matcher's window from ranked candidates that at least one of
 *  the node's ready agents may work under the capability matrix. A window cut
 *  before the gate lets the top ranks, all barred, hide eligible work below
 *  them on every poll. Claimed rows are kept: the pool admits them only when
 *  the claim holder is one of this node's agents, and the matcher exempts the
 *  holder from the gate. With no agents known (unreadable caps) or no active
 *  matrix, this is a plain slice and the matcher decides. */
export function capabilityWindow<T extends DispatchTask>(
  ranked: readonly T[],
  agents: Iterable<string>,
  caps: Capabilities = getCapabilities(loadPolicy()),
  /** Called per barred task passed over, so poll meta still reports no_capability. */
  onBarred: (task: T) => void = () => {},
  window = DISPATCH_CANDIDATE_WINDOW,
): T[] {
  const ids = [...agents];
  if (!caps.active || !ids.length) return ranked.slice(0, window);
  const out: T[] = [];
  for (const task of ranked) {
    if (out.length >= window) break;
    if (task.status === "claimed" || ids.some(a => !capabilityError(a, task, caps))) out.push(task);
    else onBarred(task);
  }
  return out;
}

/** gh-94: admit candidate-pool rows the capability gate allows, before the
 *  pool cutoff — 200 barred docs tasks ranked first must not starve a
 *  feature-only node. The stores fetch the open set uncut when the gate is
 *  active and slice to DISPATCH_CANDIDATE_POOL after this filter. Claimed rows
 *  pass (the matcher exempts the holder). With no active matrix or no known
 *  agents every row is admitted. */
export function capablePoolPage<T extends DispatchTask>(
  rows: readonly T[],
  agents: readonly string[],
  caps: Capabilities,
  onBarred: (task: T) => void = () => {},
): T[] {
  if (!caps.active || !agents.length) return [...rows];
  const out: T[] = [];
  for (const task of rows) {
    if (task.status === "claimed" || agents.some(a => !capabilityError(a, task, caps))) out.push(task);
    else onBarred(task);
  }
  return out;
}

/** gh-94: next LIMIT for the gated candidate-pool query, or null to stop.
 *  The store first runs the ungated query (LIMIT = pool size). It doubles
 *  the limit only while barred rows keep the admitted set short of a full
 *  pool and the last fetch came back full. Each round re-runs the same
 *  ORDER BY, so the FIFO tie order is unchanged (gh-255). The total rows
 *  read stay within about twice what is needed, never the whole backlog. */
export function nextPoolLimit(limit: number, fetched: number, admitted: number): number | null {
  if (admitted >= DISPATCH_CANDIDATE_POOL || fetched < limit) return null;
  return limit * 2;
}

/** gh-175: rank eligible tasks by dependency fan-out, priority, age and
 *  review boost (weights from policy `dispatch.scoring`). Stable: equal
 *  scores keep priority ASC, updated_at ASC (FIFO) order. Blocked-task
 *  exclusion stays in the matcher loop — ranking never admits a task. */
export function rankDispatchCandidates<T extends DispatchTask>(
  tasks: T[],
  edges: DependencyEdge[],
  w: DispatchScoring,
  now: number = Date.now(),
): Array<T & { score: number; direct_dependents: number; transitive_dependents: number }> {
  const dependents = new Map<string, string[]>();
  for (const e of edges) {
    const list = dependents.get(e.blocker_id);
    if (list) list.push(e.task_id); else dependents.set(e.blocker_id, [e.task_id]);
  }
  const transitive = (id: string): number => {
    const seen = new Set<string>([id]);
    const stack = [...(dependents.get(id) ?? [])];
    let n = 0;
    while (stack.length) {
      const next = stack.pop()!;
      if (seen.has(next)) continue;
      seen.add(next); n++;
      stack.push(...(dependents.get(next) ?? []));
    }
    return n;
  };
  // SQLite datetime('now') is "YYYY-MM-DD HH:MM:SS" UTC; pg hands back Dates.
  const ts = (t: DispatchTask) => {
    const raw: unknown = t.updated_at;
    const ms = raw instanceof Date ? raw.getTime()
      : typeof raw === "string" ? Date.parse(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`)
      : NaN;
    return Number.isNaN(ms) ? now : ms;
  };
  const scored = tasks.map(t => {
    const direct = new Set(dependents.get(t.id) ?? []).size;
    const trans = w.transitive_dependents ? transitive(t.id) : 0;
    const ageDays = Math.max(0, now - ts(t)) / 86_400_000;
    const score = -Number(t.priority ?? 0) * w.priority_weight
      + w.direct_dependents * direct
      + w.transitive_dependents * trans
      + w.age_per_day * ageDays
      + (t.type === "review" ? w.review_boost : 0);
    return { ...t, score, direct_dependents: direct, transitive_dependents: trans, _ts: ts(t) };
  });
  scored.sort((a, b) => b.score - a.score || Number(a.priority) - Number(b.priority) || a._ts - b._ts);
  return scored.map(({ _ts, ...t }) => t as T & { score: number; direct_dependents: number; transitive_dependents: number });
}

/** Why a task didn't match — kept coarse so callers can log/metric it. */
export type SkipReason = "no_workspace" | "claimed" | "blocked_deps" | "live_job" | "no_harness" | "recent_failure" | "wip_gate" | "deferred_reset" | "deferred_seat_return" | "no_capability";

export interface DispatchMeta {
  eligible: number;
  considered: number;
  skipped: Partial<Record<SkipReason, number>>;
  /** gh-283: policy dispatch.enabled is false — no matching was attempted. */
  disabled?: boolean;
}

/** gh-283: node.poll outcome — a dispatch-disabled poll is not "empty". */
export function pollOutcome(meta: { disabled?: boolean } | null | undefined): "empty" | "dispatch_disabled" {
  return meta?.disabled ? "dispatch_disabled" : "empty";
}

/** Flatten skip counters into telemetry attrs (skip_no_workspace: 2, …). */
export function matchAttrs(meta: DispatchMeta & { formed?: boolean }): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = { eligible: meta.eligible, considered: meta.considered };
  for (const [k, v] of Object.entries(meta.skipped)) out[`skip_${k}`] = v as number;
  if (meta.formed !== undefined) out.formed = meta.formed;
  if (meta.disabled) out.dispatch_disabled = true;
  return out;
}

/** "owner/repo" from a GitHub spec_ref URL; null for non-URL refs. */
export function repoFromSpecRef(specRef: string | null | undefined): string | null {
  if (!specRef) return null;
  const m = specRef.match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/|$)/);
  return m ? m[1] : null;
}

/** Resolve the workspace_id a task should run in for this policy. */
export function workspaceForTask(task: DispatchTask, workspaces: Record<string, string>, fallback: string): string {
  const repo = repoFromSpecRef(task.spec_ref);
  return (repo && workspaces[repo]) || fallback;
}

/** Overlay control-plane-observed provider exhaustion onto an attested
 *  capabilities doc. Quota is per-account — a provider observed exhausted by
 *  one node's job blocks it on every node until resets_at or a success. */
export function mergeObservedQuota(
  capabilitiesJson: string,
  observed: ReadonlyMap<string, { state?: string; resets_at?: string | null; observed_at?: string | null }>,
): string {
  if (!observed.size) return capabilitiesJson;
  try {
    const caps = JSON.parse(capabilitiesJson || "{}");
    if (!Array.isArray(caps.harnesses)) return capabilitiesJson;
    let changed = false;
    for (const h of caps.harnesses) {
      const o = h?.id ? observed.get(h.id) : undefined;
      if (o?.state === "exhausted") { h.quota = { state: "exhausted", ...(o.resets_at ? { resets_at: o.resets_at } : {}), ...(o.observed_at ? { observed_at: o.observed_at } : {}) }; changed = true; }
    }
    return changed ? JSON.stringify(caps) : capabilitiesJson;
  } catch { return capabilitiesJson; }
}

/** gh-490: pick the quota window that should defer this harness — the
 *  most-used seat_quota_windows row at/over threshold whose reset lands
 *  inside the horizon — or null. Rows come from the store. */
export function pickResetDeferral(
  rows: Array<{ percent_used: number | null; reset_at: string | null }>,
  threshold: number, horizonMs: number, now = Date.now(),
): { reset_at: string; percent_used: number } | null {
  let best: { reset_at: string; percent_used: number } | null = null;
  for (const r of rows) {
    if (r.percent_used == null || r.percent_used < threshold || !r.reset_at) continue;
    const ts = Date.parse(r.reset_at);
    if (!Number.isFinite(ts) || ts <= now || ts > now + horizonMs) continue;
    if (!best || r.percent_used > best.percent_used) best = { reset_at: r.reset_at, percent_used: r.percent_used };
  }
  return best;
}

/** gh-566: hypothetical capabilities with the named seat-return gates opened
 *  — each listed harness's quota reverts to the node's raw attestation so the
 *  matcher can answer "which returning seat would this task take once it's
 *  back in rotation" without trusting the estimate itself. */
export function reopenSeatGates(overlaidJson: string, rawJson: string, harnesses: ReadonlySet<string>): string {
  if (!harnesses.size) return overlaidJson;
  try {
    const overlaid = JSON.parse(overlaidJson || "{}");
    if (!Array.isArray(overlaid.harnesses)) return overlaidJson;
    let raw: { harnesses?: Array<{ id?: string; quota?: unknown }> } = {};
    try { raw = JSON.parse(rawJson || "{}"); } catch { /* attestation unreadable — quotas clear */ }
    const rawQuota = new Map<string, unknown>();
    for (const h of raw.harnesses ?? []) if (h?.id) rawQuota.set(h.id, h.quota);
    let changed = false;
    for (const h of overlaid.harnesses) {
      if (!h?.id || !harnesses.has(h.id)) continue;
      const attested = rawQuota.get(h.id);
      if (attested === undefined) delete h.quota;
      else h.quota = attested;
      changed = true;
    }
    return changed ? JSON.stringify(overlaid) : overlaidJson;
  } catch { return overlaidJson; }
}

/** gh-489: billing class of one harness inside a capabilities JSON blob. */
export function nodeInventoryBillingClass(capabilitiesJson: string, harnessId: string): string | null {
  try {
    const h = (JSON.parse(capabilitiesJson || "{}")?.harnesses ?? []).find((x: any) => x?.id === harnessId);
    return h?.billing ?? null;
  } catch { return null; }
}

/** Node's launchable harnesses: attested, installed, auth ready, quota open,
 *  ordered by dispatch.harness_order then attestation order. When the node
 *  has an installed+ready harness blocked by quota and freeFallback names
 *  cheaper harnesses, those are promoted first — spend free capacity before
 *  draining another paid provider while quota is scarce. */
export function launchableHarnesses(capabilitiesJson: string, harnessOrder: string[], now = Date.now(), freeFallback: readonly string[] = []): string[] {
  let caps: { harnesses?: Array<{ id?: string; installed?: boolean; auth_status?: string; quota?: { state?: string; resets_at?: string }; smoke?: { ok?: boolean; kind?: string } }> };
  try {
    caps = JSON.parse(capabilitiesJson || "{}");
  } catch {
    return [];
  }
  let quotaBlocked = false;
  const ready = (caps.harnesses ?? [])
    .filter(h => {
      if (!h?.id || !h.installed || h.auth_status !== "ready" || smokeBlocks(h)) return false;
      if (!quotaAllows(h.quota, now)) { quotaBlocked = true; return false; }
      return true;
    })
    .map(h => h.id as string);
  const ranked = harnessOrder.filter(h => ready.includes(h));
  const ordered = [...ranked, ...ready.filter(h => !ranked.includes(h))];
  if (quotaBlocked && freeFallback.length && ordered.some(h => freeFallback.includes(h)))
    return [...ordered.filter(h => freeFallback.includes(h)), ...ordered.filter(h => !freeFallback.includes(h))];
  return ordered;
}

/** Evidence kinds that notify task watchers immediately when reported (gh-324):
 *  GitHub CI checks, PR reviews, and deploys arrive asynchronously and unblock
 *  waiting agents. */
export const NOTIFY_EVIDENCE_KINDS: ReadonlySet<string> = new Set(["ci_check", "review", "deploy"]);

/** Format a concise single-line watcher notification for async evidence kinds,
 *  or null when the kind should not generate watcher mail. */
export function formatEvidenceNotification(args: {
  task_id: string;
  agent_id: string;
  kind: string;
  command?: string;
  exit_code?: number;
  output?: string;
}): string | null {
  if (!NOTIFY_EVIDENCE_KINDS.has(args.kind)) return null;
  const status = args.exit_code === 0 ? "pass" : args.exit_code != null ? `fail (exit ${args.exit_code})` : "reported";
  const firstLine = (args.output ?? "").split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? "";
  const detail = (firstLine || (args.command ?? "").trim()).slice(0, 200);
  return `evidence ${args.kind} (${status}) on ${args.task_id} by ${args.agent_id}${detail ? `: ${detail}` : ""}`;
}

export const BLOCKER_RESOLVED_TITLE_PREFIX = "Blocker resolved: ";

/** Build the structured resolution note posted on a dependent task when its
 *  final blocker clears — read back into launch prompts on re-dispatch (gh-324). */
export function formatBlockerResolvedArtifact(input: {
  blockerId: string;
  blockerTitle?: string | null;
  blockerSpecRef?: string | null;
  actor: string;
  reopened?: boolean;
  evidenceSummary?: string | null;
  priorBlockedArtifactId?: string | null;
}): { title: string; content: string } {
  const title = `${BLOCKER_RESOLVED_TITLE_PREFIX}${input.blockerId}`;
  const lines = [
    `Blocker ${input.blockerId}${input.blockerTitle ? ` (${input.blockerTitle})` : ""} resolved by ${input.actor}${input.reopened ? " — task reopened to open" : ""}.`,
  ];
  if (input.blockerSpecRef) lines.push(`Blocker ref: ${input.blockerSpecRef}`);
  if (input.evidenceSummary) lines.push(`Closing evidence: ${input.evidenceSummary.slice(0, 300)}`);
  if (input.priorBlockedArtifactId) lines.push(`Prior blocked artifact: ${input.priorBlockedArtifactId}`);
  return { title, content: lines.join("\n") };
}

export interface LaunchSpecInput {
  taskId: string;
  agentId: string;
  host: string;
  jobId: string;
  workspace: string;
  harness: string;
  model?: string;
  model_flag?: string;
  /** Repo-rubric text appended after the fleet prompt — the bar the
   *  implementer is held to on this repo (policy rubrics.<repo>.prompt). */
  promptExtra?: string;
  /** Compact blocker-resolution summary appended when re-dispatching a task
   *  whose prior blocker cleared (gh-324). */
  resumeContext?: string;
  /** gh-332: wall-clock budget for the harness (estimate-scaled; see
   *  launchTimeoutSeconds). Omitted → executor default (600s). */
  timeoutSeconds?: number;
}

/** Build the launch-agent node spec the executor consumes. */
export function buildLaunchSpec(input: LaunchSpecInput) {
  const resume = input.resumeContext?.trim().slice(0, 1000);
  const prompt = LAUNCH_PROMPT
    .replaceAll("{{agent_id}}", input.agentId)
    .replaceAll("{{host}}", input.host)
    .replaceAll("{{task_id}}", input.taskId)
    .replaceAll("{{job_id}}", input.jobId)
    + (input.promptExtra ? ` ${input.promptExtra}` : "")
    + (resume ? ` RESUMING AFTER BLOCKER RESOLVED: ${resume}` : "");
  return {
    version: 1 as const,
    kind: "launch-agent" as const,
    workspace_id: input.workspace,
    ...(input.timeoutSeconds ? { timeout_seconds: Math.floor(input.timeoutSeconds) } : {}),
    payload: {
      workspace_id: input.workspace,
      harness: input.harness,
      prompt,
      ...(input.model ? { model: input.model } : {}),
      ...(input.model_flag ? { model_flag: input.model_flag } : {}),
    },
  };
}

export interface DispatchMatch {
  task: DispatchTask;
  workspace: string;
  harness: string;
  agent_id: string;
  tier: string;
  model?: string;
  model_flag?: string;
}

/**
 * Evaluate one eligible task against a node. Returns the chosen placement —
 * caller generates the job id then calls buildLaunchSpec to fill the prompt —
 * or a skip reason. Pure: availability checks (claimed/blocked/live-job) are
 * the caller's queries.
 */
export function matchTaskToNode(
  task: DispatchTask,
  node: { name: string; policy: unknown; capabilitiesJson: string; capabilitiesObservedAt?: unknown },
  dispatch = getDispatchPolicy(),
  routing = getModelRouting(loadPolicy()),
  now = Date.now(),
  avoidHarnesses: ReadonlySet<string> = new Set(),
  caps: Capabilities = getCapabilities(loadPolicy()),
  /** Live claim holder. Like claim_task renewal, the holder is not re-gated —
   *  a policy tightened mid-flight must not strand its in-progress work. */
  claimHolder?: string,
): { match: DispatchMatch } | { skip: SkipReason } {
  const workspace = workspaceForTask(task, dispatch.workspaces, dispatch.default_workspace);
  if (!workspace || !((node.policy as { workspace_ids?: string[] })?.workspace_ids ?? []).includes(workspace)) {
    return { skip: "no_workspace" };
  }
  const ready = launchableHarnesses(node.capabilitiesJson, dispatch.harness_order, now, dispatch.free_fallback)
    .filter(h => !avoidHarnesses.has(h));
  // Model args only ship to daemons that attest launch-model-flag — older
  // strict payload schemas reject unknown keys ("invalid task parameters").
  const modelFlagOk = (() => {
    try { return (JSON.parse(node.capabilitiesJson || "{}").features ?? []).includes("launch-model-flag"); }
    catch { return false; }
  })();
  const acCount = (() => {
    try { return (JSON.parse(task.ac_ids || "[]") as unknown[]).length; } catch { return 0; }
  })();
  const tier = tierForTask(
    { type: task.type, estimate: task.estimate, ac_count: acCount, review_kind: task.review_kind ?? undefined },
    routing,
  );
  // gh-94: a harness whose agent the capability matrix bars from this work
  // class would be refused at claim_task — never launch it; fall through to
  // the next eligible harness instead.
  let capabilityAllowed = 0;
  for (const harness of ready) {
    const agent_id = `${harness}@${node.name}`;
    if (agent_id !== claimHolder && capabilityError(agent_id, task, caps)) continue;
    capabilityAllowed++;
    const resolved = modelForHarness(routing, harness, tier);
    const { model, model_flag } = modelFlagOk ? resolved : { model: undefined, model_flag: undefined };
    // probe spec: harness+workspace decide admissibility; prompt/model don't
    // affect nodeSpecAllowed
    const probe = {
      version: 1,
      kind: "launch-agent",
      workspace_id: workspace,
      payload: { workspace_id: workspace, harness, prompt: "x" },
    };
    if (nodeSpecAllowed(node.policy as never, probe as never, node.capabilitiesJson, node.capabilitiesObservedAt, now)) {
      return { match: { task, workspace, harness, agent_id, tier, model, model_flag } };
    }
  }
  // no_capability only when the matrix alone emptied the field; an allowed
  // harness that failed node policy is an ordinary no_harness.
  return { skip: ready.length && !capabilityAllowed ? "no_capability" : "no_harness" };
}
