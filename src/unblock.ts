/** gh-125: deciding whether a DB-blocked task may return to open once every
 *  blocked_by dependency is done. Pure logic shared by both store backends —
 *  each store runs the (portable) queries and hands the rows here.
 *
 *  A task's status can be 'blocked' for two different reasons:
 *   - it waits on dependencies — completing them is the whole fix, so reopen;
 *   - an agent escalated with a `blocked` artifact (needs a human, a stronger
 *     model, a missing harness, ...) — dependency completion does not fix it,
 *     so the block holds until someone resolves the escalation.
 *
 *  The latest `blocked` artifact counts as an open escalation unless:
 *   - its content names one of the task's blocked_by ids (the agent was
 *     waiting on that dependency), or
 *   - a later audit event on the task resolves it (a manual reopen, a claim,
 *     an unblock, an explicit escalation_resolved), or
 *   - a later decision blocker (a groom/triage task) completed — the groom
 *     flow re-evaluates blocked tasks by adding a groom task as a blocker,
 *     and its completion is the decision to reopen. */

import { GROOM_TASK_TYPES } from "./worker-scope.js";

/** Task audit actions, logged after a `blocked` escalation, that resolve it. */
export const ESCALATION_RESOLVING_ACTIONS: readonly string[] = ["status:open", "claimed", "unblocked", "escalation_resolved"];

/** Actions that mark a blocker task finished. */
const COMPLETION_ACTIONS: readonly string[] = ["completed", "status:done"];

/** Most blocked tasks a single sweep tick re-checks. */
export const BLOCKED_SWEEP_BATCH = 50;

/** Portable prefilter for the sweep: DB-blocked tasks with at least one
 *  dependency and no blocker outside done/in_review. A superset — the store
 *  re-checks with its full dependency rules (in_review only satisfies review
 *  dependents) and the escalation hold. */
export const BLOCKED_SWEEP_CANDIDATES_SQL = `SELECT t.id, t.type FROM tasks t WHERE t.status='blocked'
  AND EXISTS (SELECT 1 FROM task_dependencies d WHERE d.task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocker_id
    WHERE d.task_id=t.id AND b.status NOT IN ('done','in_review'))`;

/** Random bounded slice: held tasks never change, so a stable-ordered head
 *  would re-check the same escalations forever and starve the rest. */
export function sweepSlice<T>(rows: T[], size = BLOCKED_SWEEP_BATCH): T[] {
  return [...rows].sort(() => Math.random() - 0.5).slice(0, size);
}

/** Events JSON comes back as text (SQLite) or parsed (Postgres JSONB). */
export function eventData(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether text names one of the ids as a whole token (gh-1 does not match gh-12). */
export function citesBlocker(content: string | null | undefined, blockerIds: readonly string[]): boolean {
  if (!content) return false;
  return blockerIds.some(id => id && new RegExp(`(^|[^\\w-])${escapeRe(id)}($|[^\\w-])`).test(content));
}

/** A blocker whose completion is a decision about the dependent (groom/triage). */
export function isDecisionBlocker(b: { id: string; type?: string | null }): boolean {
  return b.id.startsWith("groom-") || (!!b.type && GROOM_TASK_TYPES.includes(b.type));
}

/** True when the escalation recorded by the latest blocked artifact still
 *  stands. `laterEvents` are task events with id greater than the escalation's
 *  `blocked` event, for the task itself and for its blockers. */
export function escalationOpen(input: {
  taskId: string;
  artifactContent: string | null | undefined;
  blockers: readonly { id: string; type?: string | null }[];
  laterEvents: readonly { entity_id: string; action: string }[];
}): boolean {
  if (citesBlocker(input.artifactContent, input.blockers.map(b => b.id))) return false;
  const decisions = new Set(input.blockers.filter(isDecisionBlocker).map(b => b.id));
  return !input.laterEvents.some(e =>
    (e.entity_id === input.taskId && ESCALATION_RESOLVING_ACTIONS.includes(e.action)) ||
    (decisions.has(e.entity_id) && COMPLETION_ACTIONS.includes(e.action)));
}
