// gh-325: typed wait subscriptions (`task_waits`). Shared, store-agnostic
// pieces — vocabulary, validation, auto-subscription planning, and wake text —
// so SqliteStore and PgStore stay behaviourally identical.

import { z } from "zod";

export const WAIT_KINDS = ["task_done", "all_blockers", "ci_check", "pr_review", "job_done", "external_context"] as const;
export type WaitKind = typeof WAIT_KINDS[number];
export const WAKE_MODES = ["redispatch", "partyline", "inbox"] as const;
export type WakeMode = typeof WAKE_MODES[number];

/** Predicate an agent attaches when it blocks (post_artifact / record_progress). */
export interface WaitFor {
  kind: WaitKind;
  target_ref?: string;
  wake_mode?: WakeMode;
  resume_ref?: string;
}

export interface WaitOnArgs {
  task_id: string;
  agent_id: string;
  wait_kind: WaitKind | string;
  target_ref?: string;
  wake_mode?: WakeMode | string;
  resume_ref?: string;
  blocker_artifact_id?: string;
  /** Wake mode for a new row when wake_mode is not given. A repeat
   *  registration only changes an existing row's wake_mode when wake_mode
   *  is given explicitly (auto-subscription never clobbers the waiter's choice). */
  default_wake_mode?: WakeMode;
}

export interface ListWaitsArgs {
  task_id?: string;
  agent_id?: string;
  include_resolved?: boolean;
}

/** Extra args accepted by post_artifact / record_progress for blocked posts. */
export interface BlockedWaitArgs {
  wait_for?: WaitFor;
  /** Wake mode used when the store derives the wait itself. Default `inbox`. */
  wake_mode?: WakeMode;
  resume_ref?: string;
  /** Set false to skip the auto-registered wait. */
  auto_wait?: boolean;
}

/** MCP input shape for a `wait_for` predicate. */
export const waitForSchema = z.object({
  kind: z.enum(WAIT_KINDS),
  target_ref: z.string().max(512).optional(),
  wake_mode: z.enum(WAKE_MODES).optional(),
  resume_ref: z.string().max(512).optional(),
});

/** Extra MCP fields on post_artifact / record_progress for blocked posts. */
export const blockedWaitShape = {
  wait_for: waitForSchema.optional().describe("when blocked: what to wait for (default: the task's unfinished blockers, else until the task is reopened)"),
  wake_mode: z.enum(WAKE_MODES).optional().describe("when blocked: how to be woken for the derived wait"),
  resume_ref: z.string().max(512).optional().describe("session or branch to resume from when woken"),
  auto_wait: z.boolean().optional().describe("set false to skip the automatic wait subscription"),
};

/** target_ref for a blocked post with no blockers and no explicit predicate:
 *  one open row per (task, agent) — resolved when the task is reopened or closed. */
export const BLOCKED_TARGET = "blocked";

export interface WaitResolution {
  reason: string;
  [key: string]: unknown;
}

export function isWaitKind(v: unknown): v is WaitKind {
  return typeof v === "string" && (WAIT_KINDS as readonly string[]).includes(v);
}

export function isWakeMode(v: unknown): v is WakeMode {
  return typeof v === "string" && (WAKE_MODES as readonly string[]).includes(v);
}

/** Normalise + validate a wait registration. Existence checks (task, job)
 *  are the store's job; this covers shape. */
export function normalizeWait(a: WaitOnArgs): { error: string } | Required<Pick<WaitOnArgs, "task_id" | "agent_id" | "target_ref">> & { wait_kind: WaitKind; wake_mode: WakeMode; explicit_wake_mode: WakeMode | null; resume_ref: string | null; blocker_artifact_id: string | null } {
  if (!a.task_id) return { error: "task_id is required" };
  if (!a.agent_id) return { error: "agent_id is required" };
  if (!isWaitKind(a.wait_kind)) return { error: `unknown wait_kind: ${a.wait_kind} (expected ${WAIT_KINDS.join(" | ")})` };
  const wake_mode = a.wake_mode ?? a.default_wake_mode ?? "inbox";
  if (!isWakeMode(wake_mode)) return { error: `unknown wake_mode: ${wake_mode} (expected ${WAKE_MODES.join(" | ")})` };
  const target_ref = (a.target_ref ?? "").trim();
  if (a.wait_kind === "all_blockers" && target_ref) return { error: "all_blockers waits take no target_ref" };
  if ((a.wait_kind === "task_done" || a.wait_kind === "job_done" || a.wait_kind === "external_context") && !target_ref) {
    return { error: `${a.wait_kind} waits require target_ref` };
  }
  if (target_ref.length > 512) return { error: "target_ref exceeds 512 characters" };
  return {
    task_id: a.task_id, agent_id: a.agent_id, wait_kind: a.wait_kind, target_ref, wake_mode,
    explicit_wake_mode: (a.wake_mode as WakeMode | undefined) ?? null,
    resume_ref: a.resume_ref ?? null, blocker_artifact_id: a.blocker_artifact_id ?? null,
  };
}

/** Which wait a `blocked` post registers: an explicit predicate wins, else
 *  the task's unfinished blockers, else a bare "blocked" wait the operator
 *  clears by reopening the task. */
export function planBlockedWait(
  taskId: string, agentId: string, unfinishedBlockers: string[], args: BlockedWaitArgs, defaultWake: WakeMode, blockerArtifactId?: string,
): WaitOnArgs | null {
  if (args.auto_wait === false) return null;
  const wake_mode = args.wait_for?.wake_mode ?? args.wake_mode;
  const resume_ref = args.wait_for?.resume_ref ?? args.resume_ref;
  const base = { task_id: taskId, agent_id: agentId, wake_mode, default_wake_mode: defaultWake, resume_ref, blocker_artifact_id: blockerArtifactId };
  if (args.wait_for) return { ...base, wait_kind: args.wait_for.kind, target_ref: args.wait_for.target_ref };
  if (unfinishedBlockers.length) return { ...base, wait_kind: "all_blockers" };
  return { ...base, wait_kind: "external_context", target_ref: BLOCKED_TARGET };
}

/** Evidence → the wait kind it can satisfy on its own task (passing runs only). */
export function evidenceWaitKind(kind: string, exitCode?: number | null): WaitKind | null {
  // A CI check only counts as passed with an explicit exit 0; a review
  // verdict often carries no exit code, so only a non-zero one disqualifies it.
  if (kind === "ci_check") return exitCode === 0 ? "ci_check" : null;
  if (kind === "review") return exitCode == null || exitCode === 0 ? "pr_review" : null;
  return null;
}

/** ci_check / pr_review waits name an optional check; '' matches any. */
export function evidenceMatches(targetRef: string, command?: string): boolean {
  return !targetRef || targetRef === (command ?? "");
}

export function waitWakeMessage(w: { id: string; task_id: string; wait_kind: string; target_ref: string; resume_ref?: string | null }, r: WaitResolution): string {
  const target = w.target_ref ? ` ${w.target_ref}` : "";
  const resume = w.resume_ref ? ` — resume: ${w.resume_ref}` : "";
  return `wait ${w.id} resolved for task ${w.task_id}: ${w.wait_kind}${target} (${r.reason})${resume}`;
}

/** Row → API shape (resolution_json parsed). */
export function publicWait(row: any) {
  if (!row) return row;
  let resolution: unknown = null;
  if (row.resolution_json) {
    try { resolution = JSON.parse(row.resolution_json); } catch { resolution = row.resolution_json; }
  }
  return { ...row, resolution };
}
