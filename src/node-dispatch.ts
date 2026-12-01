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
import { nodeSpecAllowed, quotaAllows, smokeBlocks } from "./node-protocol.js";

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
export type SkipReason = "no_workspace" | "claimed" | "blocked_deps" | "live_job" | "no_harness" | "recent_failure" | "wip_gate";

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
