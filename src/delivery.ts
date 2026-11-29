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
