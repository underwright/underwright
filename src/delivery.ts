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
