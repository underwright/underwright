/** gh-154: worker bridge scope by task type.
 *
 * Implementation tasks get the tight `task` scope: every tool acts on the
 * worker's own task. Triage/groom tasks get the `groom` scope: board-wide
 * reads (list_tasks, get_task on any id) plus `update_task` on their named
 * subject tasks — the tasks the groom task `blocks` (a subject is not
 * claimable until it has been groomed). Subject updates are limited to the
 * Definition-of-Ready fields and need no claim on the subject; they are
 * distinct from claim-scoped work on the worker's own task. */

export type WorkerScope = "task" | "groom";

export const GROOM_TASK_TYPES: readonly string[] = ["triage", "groom"];

/** Fields a groom worker may set on a subject task (Definition of Ready). */
export const DOR_PATCH_FIELDS = ["type", "severity", "estimate", "ac_ids", "description"] as const;

/** Tools only exposed to groom-scoped workers. (update_task is exposed to
 *  every worker since gh-637 — self patches on its own task; groom workers
 *  additionally patch DoR fields on their subjects.) */
export const GROOM_TOOLS = ["list_tasks"] as const;

export function workerScope(task: { type?: string | null } | null | undefined): WorkerScope {
  return task?.type && GROOM_TASK_TYPES.includes(task.type) ? "groom" : "task";
}

/** Subject ids named by a groom task: the tasks it blocks. */
export function groomSubjects(task: { blocks?: unknown } | null | undefined): string[] {
  return Array.isArray(task?.blocks) ? (task!.blocks as unknown[]).filter((x): x is string => typeof x === "string") : [];
}

/** Split update_task args into a DoR-only patch, or an error naming the
 *  refused fields. `task_id`/`agent_id` are scope keys, not patch fields. */
export function groomPatch(args: Record<string, unknown>): { patch: Record<string, unknown>; error?: string } {
  const patch: Record<string, unknown> = {};
  const refused: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (k === "task_id" || k === "agent_id" || v === undefined) continue;
    if ((DOR_PATCH_FIELDS as readonly string[]).includes(k)) patch[k] = v;
    else refused.push(k);
  }
  if (refused.length) return { patch, error: `groom scope may only set DoR fields (${DOR_PATCH_FIELDS.join(", ")}); refused: ${refused.join(", ")}` };
  if (patch.ac_ids !== undefined && !(Array.isArray(patch.ac_ids) && patch.ac_ids.every(x => typeof x === "string"))) {
    return { patch, error: "ac_ids must be an array of strings" };
  }
  for (const k of ["type", "severity", "estimate", "description"]) {
    if (patch[k] !== undefined && typeof patch[k] !== "string") return { patch, error: `${k} must be a string` };
  }
  if (!Object.keys(patch).length) return { patch, error: "update_task needs at least one DoR field" };
  return { patch };
}

/** gh-637: fields any worker may set on its OWN task via update_task. A worker
 *  that finds an external blocker records the dep edge so the task reopens
 *  when the blocker finishes (dep_satisfied) instead of being re-dispatched to
 *  rediscover it; estimate/ac_ids let it correct sizing and criteria. */
export const SELF_PATCH_FIELDS = ["blocked_by", "estimate", "ac_ids"] as const;

/** Split a self update_task into a patch, or an error naming refused fields.
 *  blocked_by is additive: new edges are unioned with `existing` so a worker
 *  can record a blocker but never drop one (e.g. its groom gate). */
export function selfPatch(args: Record<string, unknown>, existing: readonly string[] = []): { patch: Record<string, unknown>; error?: string } {
  const patch: Record<string, unknown> = {};
  const refused: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (k === "task_id" || k === "agent_id" || k === "actor" || v === undefined) continue;
    if ((SELF_PATCH_FIELDS as readonly string[]).includes(k)) patch[k] = v;
    else refused.push(k);
  }
  if (refused.length) return { patch, error: `a worker may only set ${SELF_PATCH_FIELDS.join(", ")} on its own task; refused: ${refused.join(", ")}` };
  for (const k of ["blocked_by", "ac_ids"]) {
    const v = patch[k];
    if (v !== undefined && !(Array.isArray(v) && v.every(x => typeof x === "string" && x.length > 0))) return { patch, error: `${k} must be an array of non-empty strings` };
  }
  if (patch.estimate !== undefined && !["S", "M", "L"].includes(patch.estimate as string)) return { patch, error: "estimate must be S, M or L" };
  if (patch.blocked_by !== undefined) patch.blocked_by = [...new Set([...existing, ...(patch.blocked_by as string[])])];
  if (!Object.keys(patch).length) return { patch, error: `update_task needs at least one of ${SELF_PATCH_FIELDS.join(", ")}` };
  return { patch };
}

/** Whether a tool call may name a task other than the worker's own. */
export function crossTaskAllowed(scope: WorkerScope, tool: string): boolean {
  return scope === "groom" && (tool === "get_task" || tool === "update_task");
}
