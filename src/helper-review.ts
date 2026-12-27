import type { IStore } from "./istore.js";

/** Same shape as github.ts's GhRunner — declared locally so this module stays
 *  out of the github-adapter-only depcruise lane. Structurally compatible:
 *  callers pass the entrypoint's injected runner. */
export type GhRunner = (cmd: string, input?: string) => any;

function shellArg(s: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export const HELPER_REVIEW_LABEL = "helper-review";
export const HELPER_REVIEW_TITLE_PREFIX = "Review helper candidates";

/** Helpers sitting in `in_review`, oldest first — the human review queue. */
export async function helperReviewQueue(store: IStore, limit = 100): Promise<any[]> {
  const all = await store.listHelpers({ status: "in_review", limit });
  return (all as any[]).sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));
}

/** Markdown body for a review-batch issue: one checkbox line per helper with
 *  id, path#symbol, rubric score, and verdict syntax instructions. */
export function helperReviewIssueBody(helpers: any[]): string {
  const lines = helpers.map((h) =>
    `- [ ] \`${h.id}\` ${h.path}${h.symbol ? `#${h.symbol}` : ""} — score ${h.rubric_score ?? "?"} — ${h.summary ?? ""}`);
  return [
    "Human review batch for the reusable-code helper library (gh-766 / #729).",
    "",
    "For each helper, fetch source via `get_helper {id}` (or `score_helper {id}` for the rubric breakdown), then leave ONE verdict comment:",
    "",
    "- `helper-review: approve <id>` → curated",
    "- `helper-review: revise <id> <what must change>` → needs_revision (rework)",
    "- `helper-review: reject <id> <reason>` → deprecated",
    "",
    "Verdicts are applied by `sync_helper_reviews`; a human comment is the authority — the sync never approves on its own.",
    "",
    "## Helpers",
    "",
    ...lines,
  ].join("\n");
}

export type HelperVerdict = { action: "approve" | "revise" | "reject"; id: string; reason?: string };

/** Parse `helper-review: approve|revise|reject <id> [reason]` lines from a
 *  comment body. Ignores everything else; later lines for the same id win. */
export function parseHelperVerdicts(body: string): HelperVerdict[] {
  const out = new Map<string, HelperVerdict>();
  for (const m of body.matchAll(/helper-review:[ \t]*(approve|revise|reject)[ \t]+(hlp-[A-Za-z0-9]+)[ \t]*([^\n]*)/g)) {
    out.set(m[2], { action: m[1] as HelperVerdict["action"], id: m[2], reason: m[3]?.trim() || undefined });
  }
  return [...out.values()];
}

/** File a GitHub issue listing the current `in_review` helpers as a checklist.
 *  Returns {issue_url, helpers} or {error}. No-op error when queue is empty. */
export async function enqueueHelperReview(
  store: IStore,
  opts: { repo: string; runner?: GhRunner; limit?: number; agent_id?: string },
): Promise<any> {
  const helpers = await helperReviewQueue(store, opts.limit ?? 50);
  if (!helpers.length) return { error: "no helpers in_review" };
  const title = `${HELPER_REVIEW_TITLE_PREFIX} ${new Date().toISOString().slice(0, 10)} (${helpers.length})`;
  const body = helperReviewIssueBody(helpers);
  const runner = opts.runner;
  if (!runner) return { error: "github adapter not wired by this entrypoint" };
  const out = runner(`issue create --repo ${shellArg(opts.repo)} --title ${shellArg(title)} --label ${shellArg(HELPER_REVIEW_LABEL)} --body-file -`, body);
  const url = String(out).trim().split(/\s/).pop() ?? "";
  return { issue_url: url, helpers: helpers.map((h) => h.id), count: helpers.length };
}

/** Scan open `helper-review` issues, apply human verdict comments to
 *  `curate_helper`, and check off / annotate each resolved line.
 *  Idempotent: a verdict is skipped when the helper already sits in the
 *  verdict's target status (or beyond it). */
export async function syncHelperReviews(
  store: IStore,
  opts: { repo: string; runner?: GhRunner; agent_id?: string; dry_run?: boolean },
): Promise<any> {
  const runner = opts.runner;
  if (!runner) return { error: "github adapter not wired by this entrypoint" };
  let issues: any[];
  try {
    issues = runner(`issue list --repo ${shellArg(opts.repo)} --label ${HELPER_REVIEW_LABEL} --state open --json number,title,url --limit 50`) ?? [];
  } catch (e: any) {
    return { error: `gh issue list failed: ${e?.message ?? e}` };
  }
  const applied: any[] = []; const errors: any[] = [];
  for (const issue of issues ?? []) {
    let comments: any[];
    try {
      comments = runner(`api repos/${opts.repo}/issues/${issue.number}/comments --jq '.[] | {body: .body, user: .user.login}'`) ?? [];
    } catch (e: any) {
      errors.push({ issue: issue.number, error: `gh api comments failed: ${e?.message ?? e}` });
      continue;
    }
    for (const c of comments ?? []) {
      for (const v of parseHelperVerdicts(c.body ?? "")) {
        const cur = store.getHelper({ id: v.id, include_unlisted: true });
        if (cur.error) { errors.push({ id: v.id, error: cur.error }); continue; }
        const target = v.action === "approve" ? "curated" : v.action === "revise" ? "needs_revision" : "deprecated";
        if (cur.status === target) continue; // already applied
        if (opts.dry_run) { applied.push({ id: v.id, from: cur.status, to: target, by: c.user, dry_run: true }); continue; }
        const res = store.curateHelper({
          id: v.id, status: target, agent_id: c.user ?? "github-review",
          note: v.reason ?? `helper-review ${v.action} on ${issue.url}`,
        });
        if (res.error) errors.push({ id: v.id, error: res.error });
        else applied.push({ id: v.id, from: cur.status, to: target, by: c.user });
      }
    }
  }
  return { scanned: (issues ?? []).length, applied, errors };
}
