// gh-306: first-class deploy lifecycle — shared, backend-neutral logic.
//
// Both stores (SQLite + Postgres) persist deploys through their own Store
// methods; everything that is not a query lives here so the two backends
// cannot drift: argument validation, the audit action for each terminal
// status, and the "deployed but not validated" reconciliation, which runs
// over plain rows in TypeScript (no engine-specific date SQL).

import { DEPLOY_STATUSES, type DeployStatus } from "./schema.js";

/** Epoch ms for a timestamp from either backend: Postgres TIMESTAMPTZ arrives
 *  as a Date, SQLite as ISO text or `datetime('now')` UTC ("YYYY-MM-DD HH:MM:SS").
 *  Kept local (not digest.ts) so istore → deploys stays acyclic. */
function epochMs(raw: unknown): number | null {
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : null;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const s = raw.trim();
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s) ? `${s.replace(" ", "T")}Z` : s);
  return Number.isFinite(t) ? t : null;
}

export interface StartDeployArgs {
  /** Idempotency key. Omit to mint one; retrying with the same id + payload
   *  returns the existing deploy instead of creating a second. */
  id?: string;
  target: string;
  build_stamp?: string;
  commit_sha?: string;
  deployed_by: string;
  /** Work items this deploy carries. */
  task_ids?: string[];
}

export interface FinishDeployArgs {
  id: string;
  status: Exclude<DeployStatus, "in_progress">;
  actor: string;
}

export interface AttachDeployTasksArgs {
  id: string;
  task_ids: string[];
  actor: string;
}

export interface ListDeploysArgs {
  target?: string;
  status?: DeployStatus;
  /** Only deploys that carried this task. */
  task_id?: string;
  /** created_at window (ISO-8601), inclusive start / exclusive end. */
  since?: string;
  until?: string;
  limit?: number;
}

export interface DeployedNotValidatedArgs {
  /** Sprint window over a deploy's success time (finished_at): [since, until). */
  since?: string;
  until?: string;
  target?: string;
  /** Evidence kinds that count as post-deploy validation. */
  validation_kinds?: string[];
}

export interface DeployRow {
  id: string;
  target: string;
  build_stamp: string | null;
  commit_sha: string | null;
  status: DeployStatus;
  deployed_by: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface DeployWithTasks extends DeployRow { task_ids: string[] }

export interface DeployGap {
  deploy_id: string;
  target: string;
  commit_sha: string | null;
  build_stamp: string | null;
  deployed_at: string;
  task_id: string;
  task_title: string;
  task_status: string;
}

export interface DeployedNotValidatedReport {
  window: { since: string | null; until: string | null };
  target: string | null;
  validation_kinds: string[];
  deploys: number;
  carried: number;
  validated: number;
  not_validated: DeployGap[];
  summary: string;
}

/** Evidence that proves a deploy landed working: a post-deploy smoke test or
 *  an explicit deploy-verification record. */
export const DEFAULT_VALIDATION_KINDS = ["smoke_test", "deploy"] as const;

const FINISH_ACTIONS: Record<FinishDeployArgs["status"], string> = {
  succeeded: "deploy_succeeded",
  failed: "deploy_failed",
  rolled_back: "deploy_rolled_back",
};

/** Legal transitions. A succeeded deploy can still be rolled back. */
const TRANSITIONS: Record<DeployStatus, readonly DeployStatus[]> = {
  in_progress: ["succeeded", "failed", "rolled_back"],
  succeeded: ["rolled_back"],
  failed: [],
  rolled_back: [],
};

export function validateFinishDeploy(a: FinishDeployArgs): string | null {
  if (!a.id?.trim()) return "id is required";
  if (!a.actor?.trim()) return "actor is required";
  if (!Object.prototype.hasOwnProperty.call(FINISH_ACTIONS, a.status)) return "status must be one of succeeded, failed, rolled_back";
  return null;
}

export function finishAction(status: FinishDeployArgs["status"]): string {
  return FINISH_ACTIONS[status];
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

export function uniqueTaskIds(ids: readonly string[] | undefined): string[] {
  return [...new Set((ids ?? []).map(s => String(s).trim()).filter(Boolean))];
}

/** Returns an error message, or null when the start request is well-formed. */
export function validateStartDeploy(a: StartDeployArgs): string | null {
  if (a.id !== undefined && !ID_RE.test(a.id)) return "id must be 1-128 chars of [A-Za-z0-9._:@/-]";
  if (!a.target?.trim()) return "target is required";
  if (!a.deployed_by?.trim()) return "deployed_by is required";
  if ((a.task_ids?.length ?? 0) > 500) return "task_ids exceeds 500 entries";
  return null;
}

/** Idempotent retry check: same id must carry the same identifying payload. */
export function sameDeployPayload(prior: DeployRow, a: StartDeployArgs): boolean {
  return prior.target === a.target
    && (prior.build_stamp ?? null) === (a.build_stamp ?? null)
    && (prior.commit_sha ?? null) === (a.commit_sha ?? null)
    && prior.deployed_by === a.deployed_by;
}

/** Returns an error message, or null when `from → to` is allowed. Same-status
 *  finishes are idempotent no-ops and are handled by the caller. */
export function checkTransition(from: DeployStatus, to: DeployStatus): string | null {
  if (!(DEPLOY_STATUSES as readonly string[]).includes(to) || to === "in_progress")
    return `status must be one of succeeded, failed, rolled_back`;
  return TRANSITIONS[from].includes(to) ? null : `cannot move deploy from ${from} to ${to}`;
}

/** Validate an optional ISO-ish bound; returns the normalized ISO string. */
export function normalizeBound(raw: string | undefined, name: string): { value: string | null } | { error: string } {
  if (raw === undefined || raw === "") return { value: null };
  const t = epochMs(raw);
  if (t === null) return { error: `${name} must be an ISO-8601 timestamp` };
  return { value: new Date(t).toISOString() };
}

/** Normalize a row from either backend into the public deploy shape. */
export function toDeployRow(r: any): DeployRow {
  return {
    id: r.id, target: r.target, build_stamp: r.build_stamp ?? null, commit_sha: r.commit_sha ?? null,
    status: r.status, deployed_by: r.deployed_by, created_at: r.created_at, updated_at: r.updated_at,
    finished_at: r.finished_at ?? null,
  };
}

function inWindow(iso: string | null, since: string | null, until: string | null): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  if (since && t < Date.parse(since)) return false;
  if (until && t >= Date.parse(until)) return false;
  return true;
}

/** The reconciliation: every (succeeded deploy in window × carried task) that
 *  has no validation evidence reported at or after the deploy finished. */
export function computeDeployedNotValidated(input: {
  since: string | null;
  until: string | null;
  target: string | null;
  validation_kinds: string[];
  deploys: DeployRow[];
  links: { deploy_id: string; task_id: string }[];
  tasks: { id: string; title: string; status: string }[];
  evidence: { task_id: string; kind: string; created_at: unknown }[];
}): DeployedNotValidatedReport {
  const deploys = input.deploys.filter(d => d.status === "succeeded"
    && (!input.target || d.target === input.target)
    && inWindow(d.finished_at, input.since, input.until));
  const kinds = new Set(input.validation_kinds);
  const taskById = new Map(input.tasks.map(t => [t.id, t]));
  const proofTimes = new Map<string, number[]>();
  for (const e of input.evidence) {
    if (!kinds.has(e.kind)) continue;
    const t = epochMs(e.created_at);
    if (t === null) continue;
    const list = proofTimes.get(e.task_id) ?? [];
    list.push(t);
    proofTimes.set(e.task_id, list);
  }
  const byDeploy = new Map<string, string[]>();
  for (const l of input.links) {
    const list = byDeploy.get(l.deploy_id) ?? [];
    list.push(l.task_id);
    byDeploy.set(l.deploy_id, list);
  }
  let carried = 0;
  let validated = 0;
  const gaps: DeployGap[] = [];
  for (const d of deploys) {
    const at = Date.parse(d.finished_at!);
    for (const taskId of (byDeploy.get(d.id) ?? []).sort()) {
      carried++;
      if ((proofTimes.get(taskId) ?? []).some(t => t >= at)) { validated++; continue; }
      const t = taskById.get(taskId);
      gaps.push({
        deploy_id: d.id, target: d.target, commit_sha: d.commit_sha, build_stamp: d.build_stamp,
        deployed_at: d.finished_at!, task_id: taskId, task_title: t?.title ?? "", task_status: t?.status ?? "",
      });
    }
  }
  gaps.sort((a, b) => a.deployed_at.localeCompare(b.deployed_at) || a.deploy_id.localeCompare(b.deploy_id) || a.task_id.localeCompare(b.task_id));
  const window = input.since || input.until ? ` in [${input.since ?? "-∞"}, ${input.until ?? "now"})` : "";
  return {
    window: { since: input.since, until: input.until },
    target: input.target,
    validation_kinds: [...kinds],
    deploys: deploys.length,
    carried,
    validated,
    not_validated: gaps,
    summary: `${deploys.length} succeeded deploy(s)${window}${input.target ? ` to ${input.target}` : ""} carried ${carried} task(s): `
      + `${validated} validated, ${gaps.length} deployed but not validated`,
  };
}
