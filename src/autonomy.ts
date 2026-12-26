import { createHash } from "node:crypto";
import { getAutoMergePolicy, type Policy } from "./policy.js";
import type { IStore } from "./istore.js";

export type AutonomyMode = "off" | "assist" | "guarded" | "full";

export interface AutonomyMergeRule {
  enabled?: boolean;
  method?: "merge" | "squash" | "rebase";
  delete_branch?: boolean;
  /** Require CI/check gate green before autonomous merge. Default true. */
  require_green_checks?: boolean;
  /** Require current-head independent review before autonomous merge. Default true. */
  require_independent_review?: boolean;
  /** Require at least one passing validation/test evidence row. Default true. */
  require_validation_evidence?: boolean;
}

export interface AutonomyRiskRule {
  /** Task types that require human approval (e.g. deploy, security). */
  task_types?: string[];
  /** Path prefixes/globs (simple prefix match) that require human approval. */
  paths?: string[];
  /** When true (default), a match blocks autonomous merge. */
  require_human?: boolean;
}

export interface AutonomyRepoRule {
  mode?: AutonomyMode;
  merge?: AutonomyMergeRule;
  risk_exceptions?: AutonomyRiskRule;
  /** Break-glass: force human approval for this repo even in full mode. */
  require_human?: boolean;
}

export interface AutonomyPolicyBlock {
  version?: number;
  /** Default mode when a repo has no explicit entry. */
  mode?: AutonomyMode;
  merge?: AutonomyMergeRule;
  risk_exceptions?: AutonomyRiskRule;
  repos?: Record<string, AutonomyRepoRule>;
}

export interface ResolvedAutonomyPolicy {
  version: number;
  repo: string;
  mode: AutonomyMode;
  merge: {
    enabled: boolean;
    method: "merge" | "squash" | "rebase";
    delete_branch: boolean;
    require_green_checks: boolean;
    require_independent_review: boolean;
    require_validation_evidence: boolean;
  };
  risk_exceptions: {
    task_types: string[];
    paths: string[];
    require_human: boolean;
  };
  require_human: boolean;
  /** Canonical digest of the resolved policy for audit. */
  digest: string;
}

export interface AutonomyGateInput {
  repo: string;
  taskId: string;
  task?: any;
  checksOk: boolean;
  checkReason?: string;
  reviewOk: boolean;
  reviewReason?: string;
  headSha?: string | null;
  validationOk: boolean;
  validationReason?: string;
  /** Files changed / touched paths for risk evaluation (optional). */
  touchedPaths?: string[];
  /** Set when touched-path lookup failed; path risk rules then fail closed. */
  touchedPathsError?: string;
  fleetPaused?: boolean;
  repoPaused?: boolean;
}

export type AutonomyGateReason =
  | "eligible"
  | "autonomy_off"
  | "autonomy_assist_only"
  | "fleet_paused"
  | "repo_paused"
  | "checks_not_green"
  | "missing_review"
  | "self_review"
  | "weaker_reviewer"
  | "stale_review"
  | "stale_review_head_sha"
  | "review_failed"
  | "missing_validation"
  | "risk_exception_requires_human"
  | "policy_exception_requires_human"
  | "head_sha_unresolved"
  | "no_pr_linked"
  | "task_not_found"
  | "merge_conflict"
  | "merge_failed";

export interface AutonomyGateDecision {
  ok: boolean;
  reason: AutonomyGateReason;
  mode: AutonomyMode;
  policy_digest: string;
  details: Record<string, unknown>;
}

function asMode(v: unknown): AutonomyMode | undefined {
  return v === "off" || v === "assist" || v === "guarded" || v === "full" ? v : undefined;
}

function strArr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
}

function mergeRule(base: AutonomyMergeRule | undefined, over: AutonomyMergeRule | undefined): Required<AutonomyMergeRule> {
  const b = base ?? {};
  const o = over ?? {};
  return {
    enabled: o.enabled ?? b.enabled ?? true,
    method: o.method ?? b.method ?? "merge",
    delete_branch: o.delete_branch ?? b.delete_branch ?? false,
    require_green_checks: o.require_green_checks ?? b.require_green_checks ?? true,
    require_independent_review: o.require_independent_review ?? b.require_independent_review ?? true,
    require_validation_evidence: o.require_validation_evidence ?? b.require_validation_evidence ?? true,
  };
}

function riskRule(base: AutonomyRiskRule | undefined, over: AutonomyRiskRule | undefined): { task_types: string[]; paths: string[]; require_human: boolean } {
  const b = base ?? {};
  const o = over ?? {};
  return {
    task_types: strArr(o.task_types).length ? strArr(o.task_types) : strArr(b.task_types),
    paths: strArr(o.paths).length ? strArr(o.paths) : strArr(b.paths),
    require_human: (o.require_human ?? b.require_human ?? true) !== false,
  };
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") + "}";
}

export function autonomyPolicyDigest(policy: Omit<ResolvedAutonomyPolicy, "digest">): string {
  return createHash("sha256").update(canonical(policy)).digest("hex").slice(0, 16);
}

/** Resolve effective autonomy policy for a repo. Backward compat: legacy
 *  `automerge` config maps to mode guarded (enabled) or assist (disabled). */
export function getAutonomyPolicy(repo: string, policy: Policy = {} as Policy): ResolvedAutonomyPolicy {
  const hasAutonomyBlock = !!(policy as any).autonomy && typeof (policy as any).autonomy === "object";
  const block = ((policy as any).autonomy ?? {}) as AutonomyPolicyBlock;
  const repoRule = (block.repos && (block.repos[repo] ?? block.repos["*"])) || {};
  const legacy = getAutoMergePolicy(repo, policy);

  let mode: AutonomyMode;
  if (asMode(repoRule.mode)) mode = asMode(repoRule.mode)!;
  else if (asMode(block.mode)) mode = asMode(block.mode)!;
  else mode = legacy.enabled ? "guarded" : "assist";

  const merge = mergeRule(block.merge, repoRule.merge);
  // Legacy automerge settings win when no explicit autonomy merge is given.
  if (block.merge?.method === undefined && repoRule.merge?.method === undefined) merge.method = legacy.method;
  if (block.merge?.delete_branch === undefined && repoRule.merge?.delete_branch === undefined) merge.delete_branch = legacy.delete_branch;
  if (block.merge?.enabled === undefined && repoRule.merge?.enabled === undefined) merge.enabled = legacy.enabled || mode === "guarded" || mode === "full";
  // Backward compat: legacy automerge-only config did not require a separate
  // validation evidence gate; explicit autonomy blocks default it on.
  if (!hasAutonomyBlock) {
    if (block.merge?.require_validation_evidence === undefined && repoRule.merge?.require_validation_evidence === undefined) {
      merge.require_validation_evidence = false;
    }
  }

  const risk = riskRule(block.risk_exceptions, repoRule.risk_exceptions);
  const require_human = repoRule.require_human === true || (block as any).require_human === true;

  const base = {
    version: typeof block.version === "number" ? block.version : 1,
    repo,
    mode,
    merge,
    risk_exceptions: risk,
    require_human,
  };
  return { ...base, digest: autonomyPolicyDigest(base) };
}

export function normalizeReviewReason(reason: string | undefined): AutonomyGateReason {
  switch (reason) {
    case "missing_review": return "missing_review";
    case "self_review": return "self_review";
    case "weaker_reviewer": return "weaker_reviewer";
    case "stale_review": return "stale_review_head_sha";
    case "review_failed": return "review_failed";
    case "head_sha_unresolved": return "head_sha_unresolved";
    default: return "missing_review";
  }
}

export function validationEvidenceRows(evidence: any[]): any[] {
  return evidence.filter((e: any) => {
    const kind = String(e?.kind ?? "");
    // CI status checks are covered by the green-checks gate; validation evidence
    // is an explicit validation artifact (test/smoke/coverage/contract/mutation).
    if (!["test_run", "smoke_test", "coverage", "contract_test", "mutation"].includes(kind)) return false;
    // exit_code 0 or null (some evidence uses null for informational pass)
    return e.exit_code === 0 || e.exit_code === null || e.exit_code === undefined;
  });
}

export function hasValidationEvidence(evidence: any[]): boolean {
  return validationEvidenceRows(evidence).length > 0;
}

export function riskExceptionMatch(policy: ResolvedAutonomyPolicy, task: any, touchedPaths: string[] = []): string | null {
  const risk = policy.risk_exceptions;
  if (!risk.require_human) return null;
  const type = String(task?.type ?? "");
  if (type && risk.task_types.includes(type)) return `task_type:${type}`;
  for (const p of touchedPaths) {
    for (const prefix of risk.paths) {
      if (p === prefix || p.startsWith(prefix.replace(/\*+$/, "")) || p.startsWith(prefix)) return `path:${prefix}`;
    }
  }
  return null;
}

export function evaluateAutonomyGate(policy: ResolvedAutonomyPolicy, input: AutonomyGateInput): AutonomyGateDecision {
  const details: Record<string, unknown> = {
    repo: input.repo,
    task_id: input.taskId,
    head_sha: input.headSha ?? null,
    mode: policy.mode,
    policy_digest: policy.digest,
  };

  if (input.fleetPaused) {
    return { ok: false, reason: "fleet_paused", mode: policy.mode, policy_digest: policy.digest, details };
  }
  if (input.repoPaused) {
    return { ok: false, reason: "repo_paused", mode: policy.mode, policy_digest: policy.digest, details };
  }
  if (policy.mode === "off") {
    return { ok: false, reason: "autonomy_off", mode: policy.mode, policy_digest: policy.digest, details };
  }
  if (policy.mode === "assist" || !policy.merge.enabled) {
    // assist (or autonomous mode with merge explicitly disabled): never
    // auto-merge; stage for human acceptance instead.
    return { ok: false, reason: "autonomy_assist_only", mode: policy.mode, policy_digest: policy.digest, details };
  }

  // guarded/full: evaluate gates.
  if (policy.merge.require_green_checks && !input.checksOk) {
    return { ok: false, reason: (input.checkReason as AutonomyGateReason) || "checks_not_green", mode: policy.mode, policy_digest: policy.digest, details: { ...details, check_reason: input.checkReason } };
  }
  if (policy.merge.require_independent_review && !input.reviewOk) {
    return { ok: false, reason: normalizeReviewReason(input.reviewReason), mode: policy.mode, policy_digest: policy.digest, details: { ...details, review_reason: input.reviewReason } };
  }
  if (policy.merge.require_validation_evidence && !input.validationOk) {
    return { ok: false, reason: "missing_validation", mode: policy.mode, policy_digest: policy.digest, details: { ...details, validation_reason: input.validationReason } };
  }

  if (policy.require_human) {
    return { ok: false, reason: "policy_exception_requires_human", mode: policy.mode, policy_digest: policy.digest, details };
  }
  if (policy.risk_exceptions.require_human && policy.risk_exceptions.paths.length > 0 && input.touchedPathsError) {
    return { ok: false, reason: "risk_exception_requires_human", mode: policy.mode, policy_digest: policy.digest, details: { ...details, risk_match: "path_lookup_failed", path_lookup_error: input.touchedPathsError } };
  }
  const riskMatch = riskExceptionMatch(policy, input.task, input.touchedPaths ?? []);
  if (riskMatch) {
    return { ok: false, reason: "risk_exception_requires_human", mode: policy.mode, policy_digest: policy.digest, details: { ...details, risk_match: riskMatch } };
  }

  return { ok: true, reason: "eligible", mode: policy.mode, policy_digest: policy.digest, details };
}


export function autonomyPaused(state: unknown): boolean {
  return !!(state as any)?.paused;
}

export async function getAutonomyPauseState(store: IStore, repo: string): Promise<{ fleetPaused: boolean; repoPaused: boolean; states: any[] }> {
  const states = await store.listAutonomyStates();
  const fleet = states.find((s) => s.scope === "fleet");
  const repoState = states.find((s) => s.scope === repo);
  return {
    fleetPaused: !!fleet?.paused,
    repoPaused: !!repoState?.paused,
    states,
  };
}

export function formatAutonomyDecision(input: {
  decision: "merge" | "refuse" | "stage";
  policy: ResolvedAutonomyPolicy;
  gate: AutonomyGateDecision;
  repo: string;
  pr?: number;
  taskId: string;
  headSha?: string | null;
  checks?: unknown;
  review?: unknown;
  validation?: unknown;
  result?: unknown;
}) {
  return {
    decision: input.decision,
    reason: input.gate.reason,
    repo: input.repo,
    pr: input.pr ?? null,
    task_id: input.taskId,
    head_sha: input.headSha ?? null,
    policy_version: input.policy.version,
    policy_digest: input.policy.digest,
    mode: input.policy.mode,
    merge: input.policy.merge,
    details: input.gate.details ?? {},
    checks: input.checks ?? null,
    review: input.review ?? null,
    validation: input.validation ?? null,
    result: input.result ?? null,
    at: new Date().toISOString(),
  };
}
