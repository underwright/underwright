/** gh-89: PR-stage rubric evaluation — score a linked PR against the per-type
 *  quality rubric (policy `rubrics.<repo>.pr`, best-practice defaults in
 *  policy.ts) using the PR's diff, the task's evidence record, and the CI
 *  rollup. Pure: callers gather the inputs and own all I/O (artifacts,
 *  comments, the merge gate itself). */
import type { PrCriterion, PrTypeRubric } from "./policy.js";

export type PrEnforcement = "observe" | "warn" | "block";

/** Normalized CI rollup for the PR; null when it could not be fetched. */
export interface PrChecksSummary {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  pending: number;
}

export type CriterionStatus = "pass" | "fail" | "warn";

export interface CriterionResult {
  id: string;
  check: PrCriterion["check"];
  severity: "block" | "warn";
  status: CriterionStatus;
  desc?: string;
  detail: string;
}

export interface PrRubricEvaluation {
  type: string;
  verdict: "pass" | "fail";
  enforcement: PrEnforcement;
  /** verdict fail at block enforcement — the merge gate must refuse. */
  blocked: boolean;
  passed: number;
  failed: number;
  warned: number;
  criteria: CriterionResult[];
  /** Stable identity of this outcome — artifact/comment dedupe key. */
  fingerprint: string;
}

function evidenceHit(evidence: any[], c: PrCriterion): { hit: boolean; detail: string } {
  const kind = c.kind ?? "";
  const rows = evidence.filter((e) => e.kind === kind);
  if (!c.pattern) {
    return rows.length
      ? { hit: true, detail: `${rows.length} ${kind} evidence row(s)` }
      : { hit: false, detail: `missing evidence kind: ${kind}` };
  }
  let re: RegExp;
  try {
    re = new RegExp(c.pattern);
  } catch {
    return { hit: false, detail: `invalid pattern: ${c.pattern}` };
  }
  const field = c.field ?? "any";
  const hit = rows.some(
    (e) =>
      (field !== "command" && re.test(String(e.output ?? ""))) ||
      (field !== "output" && re.test(String(e.command ?? "")))
  );
  return hit
    ? { hit: true, detail: `${kind} evidence matches /${c.pattern}/` }
    : { hit: false, detail: `no ${kind} evidence matching /${c.pattern}/` };
}

/** Score one task's PR inputs against its resolved type rubric. Unverifiable
 *  inputs (CI or diff unavailable, invalid patterns) degrade to warnings —
 *  a flaky gh call must not fail the gate. */
export function evaluatePrRubric(args: {
  type: string;
  evidence: any[];
  checks: PrChecksSummary | null;
  diff: string | null;
  rubric: PrTypeRubric;
  enforcement: PrEnforcement;
}): PrRubricEvaluation {
  const { type, evidence, checks, diff, rubric, enforcement } = args;
  const criteria: CriterionResult[] = [];

  // A missed warn-severity criterion records "warn", never "fail" — it
  // annotates the score without failing it.
  const push = (c: PrCriterion, status: CriterionStatus, detail: string) => {
    const severity = c.severity ?? "block";
    criteria.push({
      id: c.id,
      check: c.check,
      severity,
      status: status === "fail" && severity === "warn" ? "warn" : status,
      desc: c.desc,
      detail,
    });
  };

  for (const kind of rubric.evidence ?? []) {
    const c: PrCriterion = { id: `evidence:${kind}`, check: "evidence", kind };
    const { hit, detail } = evidenceHit(evidence, c);
    push(c, hit ? "pass" : "fail", detail);
  }

  for (const c of rubric.criteria ?? []) {
    if (!c?.id || !c.check) continue;
    if (c.check === "evidence") {
      const { hit, detail } = evidenceHit(evidence, c);
      push(c, hit ? "pass" : "fail", detail);
    } else if (c.check === "ci_green") {
      if (!checks) push(c, "warn", "CI status unavailable");
      else if (checks.ok) push(c, "pass", `${checks.passed}/${checks.total} checks green`);
      else push(c, "fail", `${checks.failed} failed, ${checks.pending} pending of ${checks.total} checks`);
    } else if (c.check === "diff_match") {
      if (diff === null) {
        push(c, "warn", "diff unavailable");
      } else {
        let re: RegExp | null = null;
        try {
          re = new RegExp(c.pattern ?? "");
        } catch {
          push(c, "warn", `invalid pattern: ${c.pattern}`);
        }
        if (re) {
          const hit = re.test(diff);
          push(c, hit ? "pass" : "fail", hit ? `diff matches /${c.pattern}/` : `diff does not match /${c.pattern}/`);
        }
      }
    }
  }

  const failedBlock = criteria.filter((c) => c.status === "fail" && c.severity === "block");
  const warned = criteria.filter((c) => c.status === "warn");
  const verdict = failedBlock.length ? "fail" : "pass";
  const ids = (rows: CriterionResult[]) => rows.map((c) => c.id).sort().join(",");
  return {
    type,
    verdict,
    enforcement,
    blocked: verdict === "fail" && enforcement === "block",
    passed: criteria.filter((c) => c.status === "pass").length,
    failed: failedBlock.length,
    warned: warned.length,
    criteria,
    fingerprint: [type, verdict, enforcement, `f:${ids(failedBlock)}`, `w:${ids(warned)}`].join("|"),
  };
}

/** PR comment summarizing the rubric score for every evaluated task (one
 *  comment per PR, even when a clustered PR carries several member tasks). */
export function renderRubricComment(
  repo: string,
  prNumber: number | string,
  rows: { taskId: string; evaluation: PrRubricEvaluation }[]
): string {
  const mark = { pass: "PASS", fail: "FAIL", warn: "WARN" } as const;
  const lines = [`### Rubric gate — PR #${prNumber} (${repo})`, ""];
  for (const { taskId, evaluation: e } of rows) {
    lines.push(
      `**${taskId}** (${e.type}) — ${e.verdict.toUpperCase()} · ${e.passed} passed, ${e.failed} failed, ${e.warned} warnings (enforcement: ${e.enforcement})`
    );
    for (const c of e.criteria) {
      lines.push(`- ${mark[c.status]} \`${c.id}\`${c.desc ? ` — ${c.desc}` : ""}: ${c.detail}`);
    }
    lines.push("");
  }
  const blocked = rows.filter((r) => r.evaluation.blocked).map((r) => r.taskId);
  if (blocked.length) {
    lines.push(
      `Merge gate: **blocked** for ${blocked.join(", ")} — automerge requires a rubric pass, not just green checks. ` +
        `Findings are artifacted on the task; it reopens until they clear.`
    );
  } else {
    lines.push("Merge gate: rubric pass — automerge may proceed once checks and review are green.");
  }
  return lines.join("\n");
}
