// task-3507c835: rubric validation gate. Self-reported evidence is re-verified
// server-side: a repo rubric's `validate` block declares the commands (build,
// test, coverage …) that are re-run on the task's claimed head_sha through the
// job queue. The result lands as ci_check evidence from actor "rubric" and is
// compared against what the agent reported. Pure helpers only — the store
// backends own the transitions (see completeTask / finishJob).

import { parseCoverage, COVERAGE_METRICS, type CoverageSummary } from "./coverage.js";
import { getRubric, type Policy, type RubricRule } from "./policy.js";
import { reviewedHeadSha, shaMatches, HEAD_SHA_RE } from "./review-sha.js";

export const RUBRIC_ACTOR = "rubric";
export const VALIDATE_DEDUPE_PREFIX = "validate:";
export const DEFAULT_VALIDATE_TIMEOUT_SECONDS = 900;
export const DEFAULT_COVERAGE_TOLERANCE = 1;

export interface ValidateCommand { name?: string; command: string }

/** `rubrics.<repo>.validate`. `types` limits which task types are verified
 *  (default: all); `by_type[<type>]` overrides fields for one type. */
export interface RubricValidate {
  commands?: (string | ValidateCommand)[];
  /** Per-command timeout (seconds). */
  timeout_seconds?: number;
  types?: string[];
  /** Max allowed gap (percentage points) between reported and re-run coverage. */
  coverage_tolerance?: number;
  /** Pin validation jobs to a runner host. */
  host?: string;
  by_type?: Record<string, Omit<RubricValidate, "by_type" | "types">>;
}

export interface ResolvedValidation {
  repo: string | null;
  commands: Required<ValidateCommand>[];
  timeout_seconds: number;
  coverage_tolerance: number;
  host?: string;
  enforcement: "observe" | "warn" | "block";
}

/** Resolve the validation config for a task: repo rubric wins over "*" (same
 *  as getRubric), `types` scopes it, `by_type` overrides per type. Returns
 *  undefined when nothing is to be validated. */
export function getValidation(repo: string | null, taskType: string, policy: Policy): ResolvedValidation | undefined {
  const rubric: RubricRule | undefined = getRubric(repo, policy);
  const v = rubric?.validate;
  if (!v || typeof v !== "object") return undefined;
  const override = v.by_type?.[taskType];
  if (!override && v.types && !v.types.includes(taskType)) return undefined;
  const merged = { ...v, ...(override ?? {}) };
  const commands = (merged.commands ?? [])
    .map((c, i) => typeof c === "string" ? { name: `cmd${i + 1}`, command: c } : { name: c.name || `cmd${i + 1}`, command: c.command })
    .filter(c => typeof c.command === "string" && c.command.trim().length > 0)
    .map(c => ({ name: c.name.replace(/[^\w.-]/g, "_"), command: c.command }));
  if (!commands.length) return undefined;
  return {
    repo,
    commands,
    timeout_seconds: positive(merged.timeout_seconds) ?? DEFAULT_VALIDATE_TIMEOUT_SECONDS,
    coverage_tolerance: nonNegative(merged.coverage_tolerance) ?? DEFAULT_COVERAGE_TOLERANCE,
    ...(merged.host ? { host: merged.host } : {}),
    enforcement: rubric?.enforcement ?? policy.enforcement,
  };
}

const positive = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
const nonNegative = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;

export const isRejected = (e: any) => !!e?.rejected_at;
export const isRubricEvidence = (e: any) => e?.agent_id === RUBRIC_ACTOR;

/** The head the agent claims its evidence covers: the latest `head_sha:` line
 *  on live (non-rejected) agent evidence. */
export function claimedHeadSha(evidence: any[]): string | null {
  for (let i = evidence.length - 1; i >= 0; i--) {
    const e = evidence[i];
    if (isRejected(e) || isRubricEvidence(e)) continue;
    const sha = reviewedHeadSha(e);
    if (sha && HEAD_SHA_RE.test(sha)) return sha;
  }
  return null;
}

/** The latest rubric verification recorded for `sha`, if any. */
export function verificationFor(evidence: any[], sha: string): any | null {
  for (let i = evidence.length - 1; i >= 0; i--) {
    const e = evidence[i];
    if (isRubricEvidence(e) && e.kind === "ci_check" && !isRejected(e) && shaMatches(reviewedHeadSha(e), sha)) return e;
  }
  return null;
}

export const validationDedupeKey = (taskId: string, sha: string) => `${VALIDATE_DEDUPE_PREFIX}${taskId}:${sha.toLowerCase()}`;

export function parseDedupeKey(key: string | null | undefined): { task_id: string; sha: string } | null {
  if (!key || !key.startsWith(VALIDATE_DEDUPE_PREFIX)) return null;
  const rest = key.slice(VALIDATE_DEDUPE_PREFIX.length);
  const i = rest.lastIndexOf(":");
  if (i <= 0) return null;
  return { task_id: rest.slice(0, i), sha: rest.slice(i + 1) };
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const MARK = "::uw-validate::";

/** Shell script the runner executes (job type 'test', run with a shell in the
 *  runner's repo checkout). It checks the claimed sha out into a throwaway
 *  detached worktree — the runner's own checkout is never touched — runs each
 *  command under `timeout`, and prints one marker line per command so the
 *  result can be parsed back regardless of command output. */
export function buildValidationScript(cfg: ResolvedValidation, sha: string): string {
  if (!HEAD_SHA_RE.test(sha)) throw new Error(`invalid head sha: ${sha}`);
  const lines = [
    `set -u`,
    `UW_SHA=${shq(sha.toLowerCase())}`,
    `UW_WT=$(mktemp -d "\${TMPDIR:-/tmp}/uw-validate-XXXXXX")`,
    `trap 'git worktree remove --force "$UW_WT" >/dev/null 2>&1; rm -rf "$UW_WT"' EXIT`,
    `git fetch -q origin "$UW_SHA" >/dev/null 2>&1 || true`,
    `if ! git worktree add -q --detach "$UW_WT" "$UW_SHA"; then echo "${MARK} checkout exit=128"; exit 128; fi`,
    `cd "$UW_WT" || exit 128`,
    `echo "${MARK} head $(git rev-parse HEAD)"`,
    `UW_FAIL=0`,
  ];
  for (const c of cfg.commands) {
    lines.push(
      `echo "${MARK} begin ${c.name}"`,
      `timeout ${Math.ceil(cfg.timeout_seconds)} sh -c ${shq(c.command)}; UW_RC=$?`,
      `echo "${MARK} ${c.name} exit=$UW_RC"`,
      `[ "$UW_RC" -eq 0 ] || UW_FAIL=1`,
    );
  }
  lines.push(`exit $UW_FAIL`);
  return lines.join("\n");
}

export interface ValidationRun {
  head: string | null;
  results: { name: string; exit_code: number }[];
  checkout_failed: boolean;
  coverage: CoverageSummary | null;
  ok: boolean;
}

/** Parse a validation job's captured output back into per-command results.
 *  A declared command with no exit marker (killed runner, truncated log)
 *  counts as failed — absence of proof is not a pass. */
export function parseValidationRun(cfg: { commands: { name: string }[] }, output: string, jobStatus: "done" | "failed"): ValidationRun {
  const text = String(output ?? "");
  const head = text.match(/::uw-validate:: head ([0-9a-f]{7,40})/)?.[1] ?? null;
  const checkout_failed = /::uw-validate:: checkout exit=/.test(text);
  const exits = new Map<string, number>();
  for (const m of text.matchAll(/::uw-validate:: ([\w.-]+) exit=(\d+)/g)) exits.set(m[1], Number(m[2]));
  const results = cfg.commands.map(c => ({ name: c.name, exit_code: exits.has(c.name) ? exits.get(c.name)! : -1 }));
  const coverage = parseCoverage(text.replace(/^::uw-validate::.*$/gm, ""));
  const ok = !checkout_failed && jobStatus === "done" && results.every(r => r.exit_code === 0);
  return { head, results, checkout_failed, coverage, ok };
}

export interface ValidationFinding { evidence_id?: string; message: string }

/** Compare the re-run against the agent's live evidence for `sha`.
 *  - every failing command is a finding;
 *  - a reported passing test_run/ci_check/smoke_test/contract_test while the
 *    re-run failed implicates that row;
 *  - a reported coverage figure more than `tolerance` points above the
 *    re-run's for any metric implicates that row.
 *  Returns findings plus the evidence rows to reject. */
export function compareValidation(evidence: any[], run: ValidationRun, tolerance = DEFAULT_COVERAGE_TOLERANCE) {
  const findings: ValidationFinding[] = [];
  const reject = new Set<string>();
  const live = evidence.filter(e => !isRejected(e) && !isRubricEvidence(e));
  if (run.checkout_failed) findings.push({ message: "claimed head_sha could not be checked out on the runner" });
  for (const r of run.results) {
    if (r.exit_code !== 0) findings.push({ message: r.exit_code === -1 ? `validation command ${r.name} produced no result` : `validation command ${r.name} failed (exit ${r.exit_code})` });
  }
  if (!run.ok) {
    for (const e of live) {
      if (["test_run", "ci_check", "smoke_test", "contract_test", "coverage"].includes(e.kind) && e.exit_code === 0) {
        reject.add(e.id);
        findings.push({ evidence_id: e.id, message: `reported ${e.kind} passed (exit 0) but the re-run failed` });
      }
    }
  }
  if (run.coverage) {
    for (const e of live.filter(e => e.kind === "coverage")) {
      const reported: CoverageSummary | null = e.coverage ?? parseCoverage(String(e.output ?? ""));
      if (!reported) continue;
      for (const m of COVERAGE_METRICS) {
        const a = reported[m], b = run.coverage[m];
        if (typeof a === "number" && typeof b === "number" && a - b > tolerance) {
          reject.add(e.id);
          findings.push({ evidence_id: e.id, message: `reported ${m} coverage ${a}% exceeds re-run ${b}% by more than ${tolerance} points` });
        }
      }
    }
  }
  return { ok: findings.length === 0, findings, reject: [...reject] };
}

/** Evidence output recorded for the rubric's ci_check row. */
export function formatVerification(sha: string, run: ValidationRun, cmp: { ok: boolean; findings: ValidationFinding[] }, jobId: string, output: string): string {
  const lines = [
    `head_sha: ${sha.toLowerCase()}`,
    `rubric validation ${cmp.ok ? "PASS" : "FAIL"} (job ${jobId})`,
    ...run.results.map(r => `  ${r.name}: exit ${r.exit_code}`),
    ...(run.coverage ? [`  coverage: ${JSON.stringify(run.coverage)}`] : []),
    ...cmp.findings.map(f => `  finding: ${f.message}${f.evidence_id ? ` [${f.evidence_id}]` : ""}`),
    "",
    "--- output (tail) ---",
    String(output ?? "").slice(-8000),
  ];
  return lines.join("\n");
}

export function formatFindings(taskId: string, sha: string, cmp: { findings: ValidationFinding[] }, enforcement: string, jobId: string): string {
  return [
    `Rubric validation of ${taskId} at head_sha ${sha} (job ${jobId}) did not match the reported evidence.`,
    `Enforcement: ${enforcement}${enforcement === "block" ? " — implicated evidence rejected, task returned to open for re-claim." : " — recorded as a DoD warning only."}`,
    "",
    ...cmp.findings.map(f => `- ${f.message}${f.evidence_id ? ` (evidence ${f.evidence_id})` : ""}`),
  ].join("\n");
}

export type ValidationDecision =
  | { action: "proceed"; sha: string; verification_id: string }
  | { action: "submit"; sha: string }
  | { action: "refuse"; reason: string }
  | { action: "warn"; reason: string };

/** What complete_task does for a task whose rubric declares `validate`:
 *  proceed on a passing verification of the claimed head; otherwise submit a
 *  validation job, or — when there is nothing verifiable / a failed
 *  verification for the same head — refuse (block) or warn (warn/observe). */
export function validationDecision(evidence: any[], cfg: Pick<ResolvedValidation, "enforcement">): ValidationDecision {
  const block = cfg.enforcement === "block";
  const sha = claimedHeadSha(evidence);
  if (!sha) {
    const reason = "rubric validate requires a head_sha on reported evidence (report_evidence head_sha) — self-reported evidence cannot be verified";
    return block ? { action: "refuse", reason } : { action: "warn", reason: `unverified: ${reason}` };
  }
  const ver = verificationFor(evidence, sha);
  if (ver && ver.exit_code === 0) return { action: "proceed", sha, verification_id: ver.id };
  if (ver) {
    const reason = `rubric validation failed for head_sha ${sha} (evidence ${ver.id}); push a fix and report evidence for the new head`;
    return block ? { action: "refuse", reason } : { action: "warn", reason };
  }
  return { action: "submit", sha };
}

/** Command names declared in a validation script (its `begin` markers) — the
 *  job carries its own command list, so a policy edit between submit and
 *  finish cannot change how the result is read. */
export function scriptCommandNames(script: string): { name: string }[] {
  return [...String(script ?? "").matchAll(/::uw-validate:: begin ([\w.-]+)/g)].map(m => ({ name: m[1] }));
}
