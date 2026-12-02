// gh-126 pull-through dispatch: pure matching helpers shared by SqliteStore and
// PgStore. When a node polls and has no queued job, the control plane evaluates
// eligible board tasks against that node's live capabilities and forms a
// launch-agent job. Nodes stay dumb pullers; routing stays centralized here.
import { LAUNCH_PROMPT } from "./dispatcher.js";
import {
  getDispatchPolicy,
  getModelRouting,
  tierForTask,
  escalateTier,
  ownershipPaths,
  modelForHarness,
  loadPolicy,
} from "./policy.js";
import { nodeSpecAllowed, quotaAllows } from "./node-protocol.js";

/** ac_ids as stored: JSON text (SQLite) or an already-decoded array (pg JSONB). */
const acList = (v: unknown): unknown[] => Array.isArray(v) ? v : (JSON.parse(String(v || "[]")) as unknown[]);

export interface DispatchTask {
  id: string;
  title: string;
  type: string;
  estimate: string;
  ac_ids: string;
  spec_ref: string | null;
  review_kind?: string | null;
  /** Ownership JSON — its paths feed model_routing `paths` rules. */
  ownership?: unknown;
  /** Recorded stronger-model escalations (model_escalated events). */
  escalations?: number;
  /** A stronger-model request already ran past the top tier: human-owned. */
  escalation_exhausted?: boolean;
  priority: number;
  updated_at: string;
}

/** Why a task didn't match — kept coarse so callers can log/metric it. */
export type SkipReason = "no_workspace" | "claimed" | "blocked_deps" | "live_job" | "no_harness" | "recent_failure" | "needs_human";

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
  /** Routed tier; absent when model_routing is disabled. */
  tier?: string;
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
  // model_routing.enabled=false: no tier, no model, no flag — the harness's
  // own configured model selection stays untouched.
  let tier: string | undefined;
  if (routing.enabled) {
    // Escalated past the strongest tier: the human owns it (AGENTS.md).
    if (task.escalation_exhausted) return { skip: "needs_human" };
    const acCount = (() => {
      try { return acList(task.ac_ids).length; } catch { return 0; }
    })();
    const base = tierForTask(
      { type: task.type, estimate: task.estimate, ac_count: acCount, review_kind: task.review_kind ?? undefined, paths: ownershipPaths(task.ownership) },
      routing,
    );
    const escalated = escalateTier(base, task.escalations ?? 0, routing);
    if (escalated.exhausted) return { skip: "needs_human" };
    tier = escalated.tier;
  }
  for (const harness of ready) {
    const resolved = tier !== undefined && modelFlagOk ? modelForHarness(routing, harness, tier) : undefined;
    const model = resolved?.model;
    const model_flag = resolved?.model ? resolved.model_flag : undefined;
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

export type ModelEscalationPlan =
  | { action: "duplicate"; job: string; tier?: string }
  | { action: "model_escalated" | "model_escalation_exhausted"; job: string; from: string; to: string; steps: number; title: string };

/**
 * Decide what a `needs-stronger-model` marker does (gh-152). Pure: the store
 * supplies the task row, its latest dispatch job id (null when the task never
 * ran through pull-through) and prior escalation events in order.
 *
 * - Each dispatch attempt escalates at most once: a prior event keyed to the
 *   same job makes this marker a duplicate.
 * - Otherwise the next tier is one ladder step above the current one; past
 *   the strongest tier the escalation is exhausted (human-owned).
 * - Once exhausted, further markers are duplicates — the human is told once.
 */
export function planModelEscalation(
  task: { title?: string; type?: string; estimate?: string; ac_ids?: unknown; review_kind?: string | null; ownership?: unknown },
  jobId: string | null,
  prior: Array<{ action: string; data: unknown }>,
  routing = getModelRouting(loadPolicy()),
): ModelEscalationPlan {
  const job = jobId ?? "none";
  const parsed = prior.map(p => {
    let d: any = p.data;
    if (typeof d === "string") { try { d = JSON.parse(d); } catch { d = {}; } }
    return { action: p.action, job: d?.job as string | undefined };
  });
  const acCount = (() => { try { return acList(task.ac_ids).length; } catch { return 0; } })();
  const base = tierForTask(
    { type: task.type, estimate: task.estimate, ac_count: acCount, review_kind: task.review_kind ?? undefined, paths: ownershipPaths(task.ownership) },
    routing,
  );
  const steps = parsed.filter(p => p.action === "model_escalated").length;
  const current = escalateTier(base, steps, routing);
  if (parsed.some(p => p.action === "model_escalation_exhausted") || parsed.some(p => p.job === job)) {
    return { action: "duplicate", job, tier: current.tier };
  }
  const next = escalateTier(base, steps + 1, routing);
  return next.exhausted
    ? { action: "model_escalation_exhausted", job, from: current.tier, to: current.tier, steps, title: task.title ?? "" }
    : { action: "model_escalated", job, from: current.tier, to: next.tier, steps: steps + 1, title: task.title ?? "" };
}
