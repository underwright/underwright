// gh-543: the automerge review gate and review re-dispatch, shared by the
// GitHub adapter (PR sync) and the webhook receiver. No `gh` calls here — the
// callers supply the PR head SHA.
import type { IStore } from "./istore.js";
import { reviewerMeetsTierFloor } from "./dispatcher.js";
import { reviewedHeadSha, shaMatches } from "./review-sha.js";

/** Gate outcomes that a fresh review task can resolve. `review_failed` is not
 *  one — the implementer must push a fix, which then reads as stale. */
export const REVIEW_RESPAWN_REASONS = new Set(["missing_review", "self_review", "weaker_reviewer", "stale_review"]);

export interface ReviewRecord {
  agent_id: string;
  exit_code: number | null;
  head_sha: string | null;
  created_at: string;
  task_id: string;
}

/** Review evidence on the task itself plus on its linked review tasks
 *  (reviewers report on the review task their token is scoped to). */
export async function collectReviews(store: IStore, task: any): Promise<ReviewRecord[]> {
  const ids = [task.id as string, ...((task.reviews as string[] | undefined) ?? [])];
  const out: ReviewRecord[] = [];
  for (const id of ids) {
    for (const e of await store.getEvidence(id)) {
      if (e.kind !== "review" || !e.agent_id) continue;
      out.push({
        agent_id: e.agent_id,
        exit_code: e.exit_code === undefined ? null : e.exit_code,
        head_sha: reviewedHeadSha(e),
        created_at: String(e.created_at ?? ""),
        task_id: id,
      });
    }
  }
  return out.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** Actors that never author implementation work (shared with lifecycle.ts). */
export const NON_AUTHORS: ReadonlySet<string> = new Set(["github-adapter", "github-pr-sync", "github-sync", "automerge-bot", "human", "cli", "rubric"]);

/** gh-543 review gate, in order: any passing review → missing_review; an
 *  independent one → self_review; reviewer tier ≥ implementer tier →
 *  weaker_reviewer; bound to the PR head → stale_review; newest qualifying
 *  verdict at head passes → review_failed. */
export async function evaluateReviewGate(
  store: IStore,
  task: any,
  headSha: string | null,
  actor = "automerge-bot",
): Promise<{ ok: boolean; reason?: string; author: string | null; review?: ReviewRecord }> {
  const evidence = await store.getEvidence(task.id);
  const nonReviewAuthor = evidence.find(
    (e: any) => e.kind !== "review" && e.kind !== "ci_check" && e.agent_id && !NON_AUTHORS.has(e.agent_id) && e.agent_id !== actor
  )?.agent_id;
  const createdByAuthor =
    task.created_by && !["human", "github-sync", "github-pr-sync", "cli"].includes(task.created_by)
      ? task.created_by
      : null;
  const author: string | null = task.claim?.agent_id ?? nonReviewAuthor ?? createdByAuthor ?? null;

  const all = await collectReviews(store, task);
  const passing = (r: ReviewRecord) => r.exit_code === null || r.exit_code === 0;
  if (!all.some(passing)) return { ok: false, reason: "missing_review", author };
  const independent = all.filter((r) => !author || r.agent_id !== author);
  if (!independent.some(passing)) return { ok: false, reason: "self_review", author };
  const qualified = independent.filter((r) => reviewerMeetsTierFloor(r.agent_id, author));
  if (!qualified.some(passing)) return { ok: false, reason: "weaker_reviewer", author };
  const fresh = qualified.filter((r) => shaMatches(r.head_sha, headSha));
  if (!fresh.length) return { ok: false, reason: "stale_review", author };
  const newest = fresh[fresh.length - 1];
  if (!passing(newest)) return { ok: false, reason: "review_failed", author, review: newest };
  return { ok: true, author, review: newest };
}

/** gh-543: open a review task bound to the PR head unless one is already open
 *  or was already requested for this exact head (no respawn loop). An `open`
 *  subject moves to in_review so the code review is not blocked on it. */
export async function ensureFreshReview(
  store: IStore,
  taskId: string,
  args: { actor: string; headSha: string | null; prNumber: number; prUrl?: string; reason: string },
): Promise<{ spawned: boolean; review_id?: string; reason: string }> {
  const task = await store.getTask(taskId);
  if (!task || task.type === "review") return { spawned: false, reason: "not_reviewable" };
  const marker = args.headSha ? `head_sha: ${args.headSha}` : null;
  for (const id of (task.reviews as string[] | undefined) ?? []) {
    const rt = await store.getTask(id);
    if (!rt) continue;
    if (rt.status !== "done") return { spawned: false, review_id: id, reason: "review_open" };
    if (marker && String(rt.description ?? "").includes(marker)) {
      return { spawned: false, review_id: id, reason: "already_requested" };
    }
  }
  if (task.status === "open") {
    const moved = (await store.setTaskStatus(taskId, "in_review", args.actor)) as any;
    if (moved?.error) {
      // in_review is reserved for delivered work; an open PR is the delivery.
      await store.reportEvidence({
        task_id: taskId,
        agent_id: args.actor,
        kind: "ci_check",
        command: `gh pr view ${args.prNumber}`,
        exit_code: 0,
        output: `PR #${args.prNumber} open${args.headSha ? ` at ${args.headSha}` : ""}${args.prUrl ? ` — ${args.prUrl}` : ""}`,
        ac_ids: [],
      });
      await store.setTaskStatus(taskId, "in_review", args.actor);
    }
  }
  const sha7 = args.headSha ? args.headSha.slice(0, 7) : "unknown";
  const created = (await store.createTask({
    title: `Review PR #${args.prNumber} @ ${sha7}: ${String(task.title ?? taskId)}`.slice(0, 200),
    description: [
      `Independent code review of PR #${args.prNumber}${args.prUrl ? ` (${args.prUrl})` : ""} for ${taskId}.`,
      `Requested because the automerge gate reported \`${args.reason}\`.`,
      marker ? `Review exactly this commit — ${marker}` : "PR head commit unknown — review the current head.",
      "Post a review artifact with a per-criterion verdict, then report_evidence kind=review with head_sha set to the commit you reviewed (exit_code 0 = PASS, non-zero = FAIL).",
      "A review from a weaker tier than the implementer, or of an older commit, does not satisfy the merge gate.",
    ].join("\n"),
    spec_ref: args.prUrl ?? task.spec_ref ?? undefined,
    type: "review",
    review_of: taskId,
    review_kind: "code",
    estimate: "M",
    ac_ids: ["review-verdict"],
    created_by: args.actor,
  })) as any;
  if (!created?.id || created.error) {
    await store.log("task", taskId, "review_spawn_failed", args.actor, { error: created?.error, pr: args.prNumber });
    return { spawned: false, reason: "create_failed" };
  }
  await store.log("task", taskId, "review_spawned", args.actor, {
    review_id: created.id,
    pr: args.prNumber,
    head_sha: args.headSha,
    reason: args.reason,
  });
  return { spawned: true, review_id: created.id, reason: args.reason };
}
