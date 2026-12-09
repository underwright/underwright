/** gh-286: in_review means "delivered work awaiting acceptance". A task is
 *  delivered iff it has completion evidence and no `blocked` artifact was
 *  posted after its latest evidence. Anything else that would park in
 *  in_review is undelivered — it goes to the first-class `blocked` status
 *  (visible, claimable, out of the dispatch pool) instead of fossilizing.
 *
 *  `t` is the tasks alias the predicate is embedded under. */
export function undeliveredSql(dialect: "sqlite" | "pg", t = "t"): string {
  const ts = (col: string) => (dialect === "sqlite" ? `datetime(${col})` : col);
  return `(NOT EXISTS (SELECT 1 FROM evidence e WHERE e.task_id=${t}.id)
    OR EXISTS (SELECT 1 FROM artifacts a WHERE a.task_id=${t}.id AND a.kind='blocked'
      AND ${ts("a.created_at")} > (SELECT MAX(${ts("e2.created_at")}) FROM evidence e2 WHERE e2.task_id=${t}.id)))`;
}

export const UNDELIVERED_IN_REVIEW_ERROR = (id: string) =>
  `task ${id} has no completion evidence (or was blocked after it) — in_review is reserved for delivered work`;

/** Actor the lease sweeper completes in_review tasks as (sweeper.ts). */
export const SWEEPER_ACTOR = "sweeper";

/** gh-282: the sweeper is a close-out drain, not an agent. It may only close
 *  a task whose explicit acceptance criteria are all proven — never one whose
 *  latest ledger entry says the work is blocked, and never one with no ac_ids
 *  (an empty list is vacuously "proven" and produced `dod: []` completions).
 *  `ledger` is newest-first, as returned by listLedger/getTask on both
 *  backends. Returns an error string, or null when the sweeper may proceed. */
export function sweeperCompletionGate(task: { id: string; ac_ids: unknown; ledger?: { status?: string }[] }, acIds: string[]): string | null {
  const latest = task.ledger?.[0];
  if (latest?.status === "blocked") {
    return `task ${task.id}: latest ledger status is blocked — the sweeper cannot complete it; an agent must complete_task with evidence`;
  }
  if (acIds.length === 0) {
    return `task ${task.id} has no ac_ids — the sweeper only closes tasks whose acceptance criteria are all proven by evidence`;
  }
  return null;
}

/** gh-167: `done` closes the GitHub issue, so it must mean *delivered* — an
 *  unpushed commit is undelivered work. For code tasks synced from a GitHub
 *  issue, completion evidence must show the work left the node: a PR URL or
 *  real `git push` output. A node without push credentials therefore fails
 *  the gate and must post a `blocked` artifact instead of closing the issue.
 *
 *  Policy `delivery: { enabled?: boolean, types?: string[] }` tunes it;
 *  defaults: enabled, code types + untyped tasks. Independent of DoD
 *  `enforcement` — warn mode must not let an issue close on stranded work. */
export interface DeliveryRule { enabled?: boolean; types?: string[] }

export const DEFAULT_DELIVERY_TYPES = ["feature", "bug", "tdd", "docs"];

const ISSUE_REF = /^https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/i;
const DELIVERY_PROOF: RegExp[] = [
  // PR URL (also matches `pr=https://github.com/o/r/pull/12`; `pr=none` does not).
  /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i,
  // git push output: new branch or fast-forward/forced update to a ref.
  /\*?\s*\[new branch\]\s+\S+\s+->\s+\S+/,
  /\b[0-9a-f]{7,40}\.\.\.?[0-9a-f]{7,40}\s+\S+\s+->\s+\S+/,
];

/** True when any evidence row's command/output proves delivery. */
export function hasDeliveryProof(evidence: Array<{ command?: unknown; output?: unknown }>): boolean {
  return evidence.some((e) => {
    const text = `${String(e.command ?? "")}\n${String(e.output ?? "")}`;
    return DELIVERY_PROOF.some((re) => re.test(text));
  });
}

/** Does this task owe delivery proof before `done`? */
export function requiresDelivery(task: { type?: string | null; spec_ref?: string | null }, rule: DeliveryRule = {}): boolean {
  if (rule.enabled === false) return false;
  if (!ISSUE_REF.test(String(task.spec_ref ?? ""))) return false;
  if (!task.type) return true;
  return (rule.types ?? DEFAULT_DELIVERY_TYPES).includes(task.type);
}

/** Error for completeTask when delivery is owed but unproven, else null. */
export function deliveryGap(
  task: { id: string; type?: string | null; spec_ref?: string | null },
  evidence: Array<{ command?: unknown; output?: unknown }>,
  rule: DeliveryRule = {},
): string | null {
  if (!requiresDelivery(task, rule) || hasDeliveryProof(evidence)) return null;
  return `undelivered: task ${task.id} closes ${task.spec_ref} but no evidence shows the work left this node. ` +
    `Push the branch and report_evidence with the PR URL (or the \`git push\` output). ` +
    `If this node cannot push, post_artifact kind=blocked and release_task instead — an unpushed commit is undelivered work.`;
}
