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
} from "./policy.js";
import { nodeSpecAllowed, quotaAllows } from "./node-protocol.js";

export interface DispatchTask {
  id: string;
  title: string;
  type: string;
  estimate: string;
  ac_ids: string;
  spec_ref: string | null;
  review_kind?: string | null;
  priority: number;
  updated_at: string;
}

/** Why a task didn't match — kept coarse so callers can log/metric it. */
export type SkipReason = "no_workspace" | "mirror_unrouted" | "claimed" | "blocked_deps" | "live_job" | "no_harness" | "recent_failure";

export interface DispatchMeta {
  eligible: number;
  considered: number;
  skipped: Partial<Record<SkipReason, number>>;
}

/** Flatten skip counters into telemetry attrs (skip_no_workspace: 2, …). */
export function matchAttrs(meta: DispatchMeta & { formed?: boolean }): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = { eligible: meta.eligible, considered: meta.considered };
  for (const [k, v] of Object.entries(meta.skipped)) out[`skip_${k}`] = v as number;
  if (meta.formed !== undefined) out.formed = meta.formed;
  return out;
}

/** "owner/repo" from a GitHub spec_ref URL; null for non-URL refs. */
export function repoFromSpecRef(specRef: string | null | undefined): string | null {
  if (!specRef) return null;
  const m = specRef.match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/|$)/);
  return m ? m[1] : null;
}

/** Mirror tasks are synced FROM another board for visibility ("work happens
 *  on the source board"): spec_ref "uw-mirror:<source>:<task-id>". */
export function isMirrorSpecRef(specRef: string | null | undefined): boolean {
  return Boolean(specRef?.startsWith("uw-mirror:"));
}

/** Source board of a uw-mirror spec_ref ("uw-mirror:kraftina:task-x" →
 *  "kraftina"); null for non-mirror refs and for a ref with no source. */
export function mirrorSourceFromSpecRef(specRef: string | null | undefined): string | null {
  if (!isMirrorSpecRef(specRef)) return null;
  return specRef!.slice("uw-mirror:".length).split(":")[0].trim() || null;
}

/** Resolve the workspace_id a task should run in for this policy. A
 *  uw-mirror task executes in the SOURCE board's workspace — dispatch.
 *  mirror_workspaces wins, then a source that is already a workspace id this
 *  board dispatches to maps to itself; anything else returns "" (unroutable,
 *  stays queued). Mirrors never fall back to default_workspace — that was
 *  gh-443: they landed in the mirror repo's worktrees on hosts with no
 *  source checkout. */
export function workspaceForTask(
  task: DispatchTask,
  workspaces: Record<string, string>,
  fallback: string,
  mirrorWorkspaces: Record<string, string> = {},
): string {
  if (isMirrorSpecRef(task.spec_ref)) {
    const source = mirrorSourceFromSpecRef(task.spec_ref);
    if (source && mirrorWorkspaces[source]) return mirrorWorkspaces[source];
    if (source && (source === fallback || Object.values(workspaces).includes(source))) return source;
    return "";
  }
  const repo = repoFromSpecRef(task.spec_ref);
  return (repo && workspaces[repo]) || fallback;
}

/** Overlay control-plane-observed provider exhaustion onto an attested
 *  capabilities doc. Quota is per-account — a provider observed exhausted by
 *  one node's job blocks it on every node until resets_at or a success. */
export function mergeObservedQuota(
  capabilitiesJson: string,
  observed: ReadonlyMap<string, { state?: string; resets_at?: string | null }>,
): string {
  if (!observed.size) return capabilitiesJson;
  try {
    const caps = JSON.parse(capabilitiesJson || "{}");
    if (!Array.isArray(caps.harnesses)) return capabilitiesJson;
    let changed = false;
    for (const h of caps.harnesses) {
      const o = h?.id ? observed.get(h.id) : undefined;
      if (o?.state === "exhausted") { h.quota = { state: "exhausted", ...(o.resets_at ? { resets_at: o.resets_at } : {}) }; changed = true; }
    }
    return changed ? JSON.stringify(caps) : capabilitiesJson;
  } catch { return capabilitiesJson; }
}

/** Node's launchable harnesses: attested, installed, auth ready, quota open,
 *  ordered by dispatch.harness_order then attestation order. When the node
 *  has an installed+ready harness blocked by quota and freeFallback names
 *  cheaper harnesses, those are promoted first — spend free capacity before
 *  draining another paid provider while quota is scarce. */
export function launchableHarnesses(capabilitiesJson: string, harnessOrder: string[], now = Date.now(), freeFallback: readonly string[] = []): string[] {
  let caps: { harnesses?: Array<{ id?: string; installed?: boolean; auth_status?: string; quota?: { state?: string; resets_at?: string } }> };
  try {
    caps = JSON.parse(capabilitiesJson || "{}");
  } catch {
    return [];
  }
  let quotaBlocked = false;
  const ready = (caps.harnesses ?? [])
    .filter(h => {
      if (!h?.id || !h.installed || h.auth_status !== "ready") return false;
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
}

/** Build the launch-agent node spec the executor consumes. */
export function buildLaunchSpec(input: LaunchSpecInput) {
  const prompt = LAUNCH_PROMPT
    .replaceAll("{{agent_id}}", input.agentId)
    .replaceAll("{{host}}", input.host)
    .replaceAll("{{task_id}}", input.taskId)
    .replaceAll("{{job_id}}", input.jobId)
    + (input.promptExtra ? ` ${input.promptExtra}` : "");
  return {
    version: 1 as const,
    kind: "launch-agent" as const,
    workspace_id: input.workspace,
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
): { match: DispatchMatch } | { skip: SkipReason } {
  const workspace = workspaceForTask(task, dispatch.workspaces, dispatch.default_workspace, dispatch.mirror_workspaces);
  if (!workspace || !((node.policy as { workspace_ids?: string[] })?.workspace_ids ?? []).includes(workspace)) {
    // A mirror with no source-workspace mapping can never be routed from
    // this board — a distinct skip so parked mirrors show separately from
    // nodes that merely lack the workspace.
    return { skip: !workspace && isMirrorSpecRef(task.spec_ref) ? "mirror_unrouted" : "no_workspace" };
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
  for (const harness of ready) {
    const resolved = modelForHarness(routing, harness, tier);
    const { model, model_flag } = modelFlagOk ? resolved : { model: undefined, model_flag: undefined };
    const agent_id = `${harness}@${node.name}`;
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
  return { skip: "no_harness" };
}
