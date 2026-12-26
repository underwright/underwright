import { execSync } from "node:child_process";
import type { CreateTaskArgs, IStore, TaskStatus } from "./istore.js";
import {
  getGithubLabelRule,
  getGithubSyncPolicy,
  getIssueClosePolicy,
  labelsToTaskFields,
  loadPolicy,
  type IssueClosePolicy,
  type Policy,
} from "./policy.js";
import { repoSlugOf, githubTaskId, githubPrimaryRepo } from "./github-ids.js";
import { tierOf } from "./dispatcher.js";
import { deriveIssueFields } from "./issue-derive.js";
import { closeEligibility, MERGED_FIX_COMMENT_MARKER, type CloseGateVerdict } from "./close-gate.js";
import { ensureFreshReview, evaluateReviewGate, REVIEW_RESPAWN_REASONS } from "./review-gate.js";
import {
  evaluateAutonomyGate,
  formatAutonomyDecision,
  getAutonomyPauseState,
  getAutonomyPolicy,
  hasValidationEvidence,
  normalizeReviewReason,
  riskExceptionMatch,
  validationEvidenceRows,
  type AutonomyGateDecision,
  type ResolvedAutonomyPolicy,
} from "./autonomy.js";
import { ghJsonWithOptionalHead, resolvePrHeadSha } from "./gh-compat.js";

export { ensureFreshReview, evaluateReviewGate, REVIEW_RESPAWN_REASONS };

export { repoSlugOf, githubTaskId, githubPrimaryRepo };

// GitHub adapter v1: issue & PR sync + review gates via the `gh` CLI.
// Requires `gh` to be installed and authenticated — no token plumbing here.

export type GhRunner = (cmd: string, input?: string) => any;

function mergeHeadGuard(headSha: string | null | undefined): string {
  return typeof headSha === "string" && /^[0-9a-f]{40}$/i.test(headSha) ? ` --match-head-commit ${headSha}` : "";
}

async function resolveMergeCommitSha(runner: GhRunner, repo: string, prNumber: number): Promise<string | null> {
  try {
    const detail = await runner(`pr view ${prNumber} --repo ${repo} --json mergeCommit`);
    const oid = detail?.mergeCommit?.oid;
    return typeof oid === "string" && oid ? oid : null;
  } catch {
    return null;
  }
}

const defaultGhRunner: GhRunner = (args: string, input?: string) => {
  const opts = { encoding: "utf8" as const, maxBuffer: 64 * 1024 * 1024 };
  if (input !== undefined) {
    return execSync(`gh ${args}`, { ...opts, input });
  }
  const out = execSync(`gh ${args}`, opts);
  return args.includes("--json") ? JSON.parse(out) : out;
};

export type Issue = {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  labels: { name: string }[];
};

export type PullRequest = {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  labels: { name: string }[];
  headRefName?: string;
  headRefOid?: string;
  baseRefName?: string;
  mergedAt?: string | null;
  mergeCommit?: { oid?: string } | null;
};

export interface CheckStatus {
  name: string;
  status: string;
  conclusion: string | null;
  url?: string;
}

export interface CheckGateResult {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  pending: number;
  checks: CheckStatus[];
  evidenceId?: string;
  error?: string;
}

const priorityFromLabels = (labels: { name: string }[]) => {
  for (const l of labels) {
    const m = l.name.match(/^p([0-4])$/i);
    if (m) return Number(m[1]);
  }
  return 2;
};

const taskStatusToIssueState = (s: TaskStatus) =>
  s === "done" ? "closed" : "open";

/** Open issues for the intake digest's unsynced lane (gh-292). Read-only. */
export async function listOpenIssues(repo: string, options: { runner?: GhRunner } = {}) {
  const runner = options.runner ?? defaultGhRunner;
  return (await runner(`issue list --repo ${repo} --state open --limit 2000 --json number,title,body,url`)) as
    { number: number; title: string; body: string; url: string }[];
}

const CLOSE_GATE_ACTION_TITLE = "close_gate_action";

/** Read-only `gh` memoization for one sync pass. The close gate otherwise
 *  re-fetches the same 1000-PR inventory once per done/open issue. Mutations
 *  and stdin-bearing calls always pass through. */
function cachingGhRunner(runner: GhRunner): GhRunner {
  const cache = new Map<string, any>();
  return (cmd: string, input?: string) => {
    const cacheable = input === undefined && (
      cmd.startsWith("pr list ") || cmd.startsWith("pr view ") || cmd.startsWith("api repos/")
    );
    if (!cacheable) return runner(cmd, input);
    if (!cache.has(cmd)) cache.set(cmd, runner(cmd, input));
    return cache.get(cmd);
  };
}

function shellArg(s: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function closeActionKey(mode: string, verdict: CloseGateVerdict, label = ""): string {
  return `${mode}:issue-pr:${verdict.pr}:sha:${verdict.sha}:label:${label}`;
}

async function hasCloseAction(store: IStore, taskId: string, key: string): Promise<boolean> {
  const artifacts = await store.listArtifacts(taskId);
  return artifacts.some((a: any) => a.title === CLOSE_GATE_ACTION_TITLE && String(a.content ?? "").includes(key));
}

async function recordCloseAction(
  store: IStore,
  taskId: string,
  actor: string,
  key: string,
  content: string[]
): Promise<void> {
  await store.postArtifact({
    task_id: taskId,
    agent_id: actor,
    kind: "note",
    title: CLOSE_GATE_ACTION_TITLE,
    content: [key, ...content].join("\n"),
  });
}

type DoneIssueResult = "closed" | "labeled" | "refused" | "skipped";

/** gh-725 shared write gate for both legacy close sites. Board/task state can
 *  only trigger evaluation; it can never prove delivery. The write itself is
 *  idempotent per mode+PR+merge-SHA through a task artifact, with GitHub label
 *  state and the comment marker as second copies of the same fact. */
async function reconcileDoneIssue(args: {
  store: IStore;
  repo: string;
  taskId: string;
  issue: Issue;
  actor: string;
  runner: GhRunner;
  policy: Policy;
}): Promise<DoneIssueResult> {
  const { store, repo, taskId, issue, actor, runner, policy } = args;
  const closePolicy: IssueClosePolicy = getIssueClosePolicy(repo, policy);
  if (closePolicy.mode === "never") {
    await store.log("task", taskId, "close_refused", actor, {
      repo, issue: issue.number, mode: closePolicy.mode, reason: "policy_never",
    });
    return "refused";
  }

  const priorAction = (await store.listArtifacts(taskId)).some((a: any) => a.title === "close_gate_action");
  if (priorAction) return "skipped";

  const verdict = await closeEligibility(repo, issue.number, closePolicy.base, runner);
  const audit = {
    repo,
    issue: issue.number,
    mode: closePolicy.mode,
    reason: verdict.reason,
    pr: verdict.pr ?? null,
    sha: verdict.sha ?? null,
    base: verdict.base ?? closePolicy.base ?? null,
    compare: verdict.compare ?? null,
    candidates: verdict.candidates,
    errors: verdict.errors,
  };
  if (!verdict.eligible) {
    await store.log("task", taskId, "close_refused", actor, audit);
    return "refused";
  }
  if (closePolicy.mode === "on_merged_fix") {
    const key = closeActionKey(closePolicy.mode, verdict);
    if (await hasCloseAction(store, taskId, key)) return "skipped";
    await store.log("task", taskId, "close_gate", actor, audit);
    const comment = [
      "Completed via underwright evidence gate.",
      `PR #${verdict.pr} merge commit ${verdict.sha} is reachable from ${verdict.base} (${verdict.compare}).`,
      `— ${actor}`,
    ].join(" ");
    await runner(`issue close ${issue.number} --repo ${repo} --comment ${shellArg(comment)}`);
    await recordCloseAction(store, taskId, actor, key, [
      `closed issue #${issue.number}`,
      `pr: #${verdict.pr}`,
      `merge_sha: ${verdict.sha}`,
      `base: ${verdict.base}`,
    ]);
    return "closed";
  }

  // label_only: never close. Before the first action artifact, reconcile
  // whichever external half is missing. Once that artifact exists it is the
  // exactly-once fence: repeated syncs must not reissue writes merely because
  // GitHub eventually reads the issue as still OPEN.
  const key = closeActionKey(closePolicy.mode, verdict, closePolicy.label);
  const actionRecorded = await hasCloseAction(store, taskId, key);
  if (actionRecorded) return "skipped";
  await store.log("task", taskId, "close_gate", actor, audit);
  const hasLabel = (issue.labels ?? []).some((l) => String(l?.name ?? "").toLowerCase() === closePolicy.label.toLowerCase());
  let wrote = false;
  if (!hasLabel) {
    await runner(`issue edit ${issue.number} --repo ${repo} --add-label ${shellArg(closePolicy.label)}`);
    wrote = true;
  }
  if (!verdict.evidenceCommentPresent) {
    const body = [
      MERGED_FIX_COMMENT_MARKER,
      "",
      `Merged fix evidence: PR #${verdict.pr} merged with merge SHA \`${verdict.sha}\`; the merge commit is reachable from \`${verdict.base}\` (compare: \`${verdict.compare}\`).`,
      "",
      `Underwright issue-close policy for \`${repo}\` is \`label_only\`: added \`${closePolicy.label}\` and left OPEN pending deployed validation.`,
      "",
      `— ${actor}`,
    ].join("\n");
    await runner(`issue comment ${issue.number} --repo ${repo} --body-file -`, body);
    wrote = true;
  }
  if (!actionRecorded) {
    await recordCloseAction(store, taskId, actor, key, [
      `label-only issue #${issue.number}`,
      `label: ${closePolicy.label}${hasLabel ? " (already present)" : ""}`,
      `comment: ${verdict.evidenceCommentPresent ? "already present" : "posted"}`,
      `pr: #${verdict.pr}`,
      `merge_sha: ${verdict.sha}`,
      `base: ${verdict.base}`,
    ]);
  }
  await store.log("task", taskId, "label_only_action", actor, {
    ...audit,
    label: closePolicy.label,
    label_already_present: hasLabel,
    comment_already_present: verdict.evidenceCommentPresent,
    wrote,
    action_recorded: actionRecorded,
  });
  return wrote || !actionRecorded ? "labeled" : "skipped";
}

/** ADR-0017 follow-through: expiry-applied defaults are decided inside the
 *  store gate, outside the MCP record_decision path, and an interactive mirror
 *  write can fail transiently. Sweep every decided row that has no recorded
 *  mirror target during normal GitHub sync. Best-effort: failures are audited
 *  here and retried on the next sync. */
async function mirrorUnmirroredDecisions(store: IStore, runner: GhRunner, actor: string) {
  let decisions: any[] = [];
  try {
    decisions = await store.listDecisions();
  } catch {
    return;
  }
  for (const decision of decisions) {
    if (!decision || decision.status !== "decided") continue;
    if (decision.github_comment_url || decision.github_target) continue;
    let task: any = null;
    try { task = await store.getTask(decision.task_id); } catch { task = null; }
    if (!parseGithubIssueRef(task?.spec_ref)) continue;
    try {
      const result = await mirrorDecisionToGithub(store, decision, runner, actor);
      if (!result.mirrored) {
        await store.log("decision", String(decision.id), "mirror_failed", actor, { error: result.error ?? "mirror not written" });
      }
    } catch (error) {
      try {
        await store.log("decision", String(decision.id), "mirror_failed", actor, {
          error: error instanceof Error ? error.message : String(error),
        });
      } catch { /* never fail issue sync on a mirror sweep */ }
    }
  }
}

/** Import open issues as tasks; close tasks whose issues were closed;
 *  close issues whose tasks are done. Labels map onto task fields
 *  (sp→estimate, P→priority, cluster:→cluster, type labels→type) via the
 *  per-repo `github_labels` policy table; re-sync updates drifted fields.
 *  A label the mapping has no opinion on never clears a triaged value. */
export async function syncIssues(
  store: IStore,
  repo: string,
  actor = "github-sync",
  options: { runner?: GhRunner; policy?: Policy } = {}
) {
  const runner = options.runner ?? defaultGhRunner;
  // One read-model snapshot for every close-gate evaluation in this pass;
  // write commands pass through unmemoized.
  const gateRunner = cachingGhRunner(runner);
  const policy = options.policy ?? loadPolicy();
  const labelRule = getGithubLabelRule(repo, policy);
  // --state all is capped newest-first, so on repos where open+closed exceed
  // the limit older opens never import (3586 issues on covasant/Aura vs cap
  // 1000 → ~500 open missed). Fetch opens (bounded at 2000) and recent closes
  // (bounded at 1000 — reconciliation only needs recent ones) separately.
  const fields = "number,title,body,url,state,labels";
  const issues = [
    ...(await runner(`issue list --repo ${repo} --state open --limit 2000 --json ${fields}`) as Issue[]),
    ...(await runner(`issue list --repo ${repo} --state closed --limit 1000 --json ${fields}`) as Issue[]),
  ];
  const out = {
    imported: 0,
    updated: [] as string[],
    closed_tasks: [] as string[],
    closed_issues: [] as number[],
    labeled_issues: [] as number[],
    close_refusals: [] as { issue: number; taskId: string }[],
    skipped: 0,
    migrated: [] as string[],
    errors: [] as { item: string; error: string }[],
  };
  // gh-321: bare gh-N belongs to the primary repo; every other repo's issues
  // live under gh-<slug>-N. Resolved once per sync — never per issue.
  const primary = await githubPrimaryRepo(store, repo, policy);

  for (const issue of issues) {
    try {
    // Marker link: "uw:<task-id>" in the body binds the issue to an existing
    // task instead of importing a duplicate.
    const marker = issue.body?.match(/uw:([\w-]+)/)?.[1];
    if (marker) {
      const task = await store.getTask(marker);
      if (task) {
        if (task.spec_ref !== issue.url) await store.linkTask(marker, issue.url);
        if (issue.state === "CLOSED" && task.status !== "done") {
          await store.setTaskStatus(marker, "done", actor);
          out.closed_tasks.push(marker);
        } else if (task.status === "done" && issue.state === "OPEN") {
          const action = await reconcileDoneIssue({ store, repo, taskId: marker, issue, actor, runner: gateRunner, policy });
          if (action === "closed") out.closed_issues.push(issue.number);
          else if (action === "labeled") out.labeled_issues.push(issue.number);
          else if (action === "refused") out.close_refusals.push({ issue: issue.number, taskId: marker });
        }
        out.skipped++;
        continue;
      }
    }

    const id = githubTaskId(repo, issue.number, primary);
    // Migration: a bare gh-N whose spec_ref is this issue's URL is foreign
    // state parked on a primary-reserved id (the gh-321 corruption shape).
    // Re-key it under the namespaced id — history follows the row, and the
    // primary repo's next sync re-imports its own issue N cleanly.
    if (repo !== primary) {
      const bare = await store.getTask(`gh-${issue.number}`);
      if (bare && bare.spec_ref === issue.url) {
        const renamed = await store.renameTask(bare.id, id, actor);
        if (!renamed.error) out.migrated.push(id);
      }
    }
    let task = await store.getTask(id);
    // gh-321 covered non-primary repos only. When the task under `id` is
    // bound to a different issue URL — a foreign import, or a same-numbered
    // issue written while the board's repos were misconfigured — re-key the
    // occupant under its own repo's namespaced id before proceeding. Without
    // this, the drift patch and reconcile paths merge two repos' state into
    // one row (kraftina board composite corruption, 2026-12-17).
    if (task && task.spec_ref && task.spec_ref !== issue.url) {
      const fm = String(task.spec_ref).match(/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)/);
      const fid = fm ? githubTaskId(fm[1], Number(fm[2]), primary) : null;
      if (fid && fid !== id) {
        const occupied = await store.getTask(fid);
        if (!occupied) {
          const renamed = await store.renameTask(id, fid, actor);
          if (!renamed.error) out.migrated.push(fid);
        }
        task = null;
      } else {
        await store.linkTask(id, issue.url);
      }
    }

    if (!task) {
      if (issue.state === "CLOSED") { out.skipped++; continue; }
      const mapped = labelsToTaskFields(issue.labels, labelRule);
      // gh-568: new tasks only — derive ac_ids/estimate from the issue's own
      // structure. Re-sync below never touches ac_ids, so triage survives.
      const derived = labelRule.derive_from_body ? deriveIssueFields(issue) : {};
      const estimate = mapped.estimate ?? derived.estimate;
      await store.createTask({
        id,
        title: `[#${issue.number}] ${issue.title}`,
        description: issue.body ?? "",
        spec_ref: issue.url,
        priority: mapped.priority ?? 2,
        ...(derived.ac_ids ? { ac_ids: derived.ac_ids } : {}),
        ...(estimate ? { estimate } : {}),
        ...(mapped.type ? { type: mapped.type } : {}),
        ...(mapped.cluster ? { cluster: mapped.cluster } : {}),
        created_by: actor,
      });
      out.imported++;
      continue;
    }

    // Re-sync drift: apply what the labels dictate; fields with no matching
    // label keep their (possibly hand-triaged) value. Type only moves while
    // it still holds the schema default — a triaged type is never rewritten.
    const mapped = labelsToTaskFields(issue.labels, labelRule);
    const patch: Partial<CreateTaskArgs> = {};
    if (mapped.estimate && mapped.estimate !== task.estimate) patch.estimate = mapped.estimate;
    if (mapped.priority !== undefined && mapped.priority !== task.priority) patch.priority = mapped.priority;
    if (mapped.cluster && mapped.cluster !== task.cluster) patch.cluster = mapped.cluster;
    if (mapped.type && task.type === "feature" && mapped.type !== task.type) patch.type = mapped.type;
    if (Object.keys(patch).length) {
      await store.updateTask(id, patch, actor);
      out.updated.push(id);
    }

    // Reconcile: issue closed → task done; task done → evaluate the
    // delivery-gated close/label write.
    if (issue.state === "CLOSED" && task.status !== "done") {
      await store.setTaskStatus(id, "done", actor);
      out.closed_tasks.push(id);
    } else if (task.status === "done" && issue.state === "OPEN") {
      const action = await reconcileDoneIssue({ store, repo, taskId: id, issue, actor, runner: gateRunner, policy });
      if (action === "closed") out.closed_issues.push(issue.number);
      else if (action === "labeled") out.labeled_issues.push(issue.number);
      else if (action === "refused") out.close_refusals.push({ issue: issue.number, taskId: id });
    }
    } catch (error) {
      // gh-682: one bad issue must not abort the pass — a deadlock or transient
      // failure here used to silently kill every later item in the sync.
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[underwright] syncIssues ${repo} #${issue.number}: ${msg}`);
      out.errors.push({ item: `issue-${issue.number}`, error: msg });
    }
  }
  if (out.errors.length) {
    try { await store.log("sync", repo, "sync_partial", actor, { errors: out.errors }); } catch { /* never mask the result */ }
  }

  await mirrorUnmirroredDecisions(store, runner, actor);

  // gh-626: reconcile non-gh-* rows (groom/review/mirror tasks) whose spec_ref
  // points at a closed issue. The gh-N keying above can't see them, so they
  // sat blocked forever after their issue's work landed elsewhere.
  const closedUrls = new Set(issues.filter(i => i.state === "CLOSED").map(i => i.url));
  if (closedUrls.size) {
    for (const t of await store.listTasks()) {
      if (t.status !== "done" && t.spec_ref && closedUrls.has(t.spec_ref)) {
        await store.setTaskStatus(t.id, "done", actor);
        out.closed_tasks.push(t.id);
      }
    }
  }
  return out;
}

const prIsMerged = (pr: PullRequest): boolean =>
  String(pr.state ?? "").toUpperCase() === "MERGED" || !!pr.mergedAt;
const prIsClosedUnmerged = (pr: PullRequest): boolean =>
  String(pr.state ?? "").toUpperCase() === "CLOSED" && !prIsMerged(pr);

/** gh-725: a closed-unmerged PR is a negative delivery signal, not a success
 *  path. Park the task on first observation, post one durable explanation,
 *  and audit the reason. Later syncs do not re-block a human reopen, and an
 *  already-active replacement PR means there is nothing to park. */
async function recordClosedUnmergedPR(
  store: IStore,
  taskId: string,
  pr: PullRequest,
  actor: string,
  options: { hasLiveSibling?: boolean } = {},
): Promise<boolean> {
  const task = await store.getTask(taskId);
  if (!task || task.status === "done") return false;
  const key = `PR #${pr.number} closed without merging`;
  const artifacts = await store.listArtifacts(taskId);
  const already = artifacts.some((a: any) => a.title === "pr_closed_unmerged" && String(a.content ?? "").includes(key));
  if (!already) {
    await store.postArtifact({
      task_id: taskId,
      agent_id: actor,
      kind: "note",
      title: "pr_closed_unmerged",
      content: [
        `${key}; it cannot satisfy delivery evidence.`,
        `url: ${pr.url}`,
        `branch: ${pr.headRefName ?? "unknown"}`,
        options.hasLiveSibling
          ? "Another open or merged PR maps to this task, so the task remains active rather than blocked."
          : "Reopen or supersede the implementation before this task can complete.",
      ].join("\n"),
    });
    await store.log("task", taskId, "pr_closed_unmerged", actor, {
      pr: pr.number,
      url: pr.url,
      branch: pr.headRefName ?? null,
      reason: "pr_closed_unmerged",
      active_sibling: options.hasLiveSibling === true,
    });
  }
  const blocked = !options.hasLiveSibling && (task.status === "blocked" || !already);
  if (!already && !options.hasLiveSibling && task.status !== "blocked") {
    await store.setTaskStatus(taskId, "blocked", actor);
  }
  return blocked;
}

function branchTaskRefs(headRefName: string | undefined, repo: string, primary: string): string[] {
  if (!headRefName) return [];
  const refs: string[] = [];
  const taskRef = headRefName.match(/(?:^|\/)(task-[a-f0-9]+)(?:[-_]|$)/)?.[1];
  if (taskRef) refs.push(taskRef);
  const explicit = headRefName.match(/(?:^|\/)(?:groom-)?(gh(?:-[a-z0-9]+)*-\d+)(?:[-_]|$)/)?.[1];
  if (explicit) refs.push(explicit);
  const issueNumber = headRefName.match(/(?:^|\/)(?:fix|feat)\/(?:gh-)?(\d+)(?:[-_]|$)/)?.[1];
  if (issueNumber) {
    const inferred = githubTaskId(repo, Number(issueNumber), primary);
    if (!refs.includes(inferred)) refs.push(inferred);
  }
  return refs;
}

/** Import and map PRs to tasks; link PRs with marker or branch references;
 *  report pr-link as delivery evidence only once that linked PR is merged;
 *  evaluate auto-merge when repo is opted in via policy. */

function parseGithubIssueRef(specRef?: string | null): { repo: string; number: number; kind: "issue" | "pr" } | null {
  if (!specRef) return null;
  const m = specRef.match(/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)/i);
  if (!m) return null;
  return { repo: m[1], number: Number(m[3]), kind: m[2].toLowerCase() === "pull" ? "pr" : "issue" };
}

/** ADR-0017: mirror a decided record to the linked GitHub issue/PR as a signed comment. */
export async function mirrorDecisionToGithub(store: IStore, decision: any, runner: GhRunner = defaultGhRunner, syncActor?: string): Promise<{ mirrored: boolean; url?: string; target?: string; error?: string }> {
  const task = await store.getTask(decision.task_id);
  if (!task) return { mirrored: false, error: `task ${decision.task_id} not found` };
  const ref = parseGithubIssueRef(task.spec_ref);
  if (!ref) return { mirrored: false, error: "no linked GitHub issue/PR in task.spec_ref" };
  const jobId = process.env.UNDERWRIGHT_JOB_ID ?? "unknown";
  // The decider is decision content, not the GitHub writer. Sign with the
  // recording agent when the MCP caller supplied one, otherwise with the sync
  // actor or the control-plane identity — never impersonate the human decider.
  const actor = String(decision.mirror?.recording_actor ?? syncActor ?? "underwright");
  const chosenLabel = decision.mirror?.chosen_label ?? decision.chosen_option;
  const lines: Array<string | null> = [
    "## Human decision (ADR-0017)",
    "",
    `- decision_id: \`${decision.id ?? decision.decision_id}\``,
    `- task: \`${decision.task_id}\``,
    `- question: ${decision.question}`,
    `- chosen: \`${decision.chosen_option}\` — ${chosenLabel}`,
    `- decider: ${decision.decider}`,
    `- recorded_by: ${decision.recorded_by}${decision.recorded_by === "agent" && decision.recorded_source ? ` (source: ${decision.recorded_source})` : ""}`,
    decision.supersedes ? `- supersedes: \`${decision.supersedes}\`` : null,
    decision.gate ? `- gate: \`${decision.gate}\`` : null,
    "",
    `— ${actor} (job ${jobId})`,
  ];
  const body = lines.filter((x): x is string => x !== null).join("\n");
  const target = `${ref.repo}#${ref.number}`;
  try {
    const out = await runner(`issue comment ${ref.number} --repo ${ref.repo} --body-file -`, body);
    const url = String(out ?? "").trim().split(/\s+/).find((s: string) => s.startsWith("https://")) || undefined;
    await store.log("decision", String(decision.id ?? decision.decision_id), "mirrored_github", actor, { target, url: url ?? null });
    await store.markDecisionMirrored(String(decision.id ?? decision.decision_id), url ?? null, target);
    return { mirrored: true, url, target };
  } catch (e: any) {
    return { mirrored: false, target, error: e?.message ?? String(e) };
  }
}
export async function syncPRs(
  store: IStore,
  repo: string,
  actor = "github-pr-sync",
  options: { runner?: GhRunner; policy?: Policy } = {}
) {
  const runner = options.runner ?? defaultGhRunner;
  const policy = options.policy ?? loadPolicy();
  const autonomy = getAutonomyPolicy(repo, policy);
  const autonomyMergeEnabled = (autonomy.mode === "guarded" || autonomy.mode === "full") && autonomy.merge.enabled;
  // gh-727: old `gh` rejects headRefOid — retry the list without it and
  // resolve the head lazily, only for open PRs whose gate needs it.
  const listed = await ghJsonWithOptionalHead(
    runner,
    `pr list --repo ${repo} --state all --limit 1000`,
    ["number", "title", "body", "url", "state", "labels", "headRefName", "headRefOid", "baseRefName", "mergedAt"]
  );
  const prs = listed.result as PullRequest[];

  const out = {
    imported: 0,
    linked: [] as { taskId: string; pr: number }[],
    closed_tasks: [] as string[],
    blocked_tasks: [] as string[],
    merged: [] as { taskId: string; pr: number }[],
    conflicts: [] as { taskId: string; pr: number }[],
    duplicates: [] as { taskId: string; prs: number[]; flagged: boolean }[],
    reviews_requested: [] as { taskId: string; pr: number; review_id: string; reason: string }[],
    awaiting_acceptance: [] as { taskId: string; pr: number }[],
    skipped: 0,
    errors: [] as { item: string; error: string }[],
    head_sha_fallback: [] as { pr: number; sha: string | null; source: string | null }[],
  };
  /** gh-727: true when the PR's exact head is known (fetched lazily on old
   *  `gh`). False means fail closed: audit, record an error, skip the gate. */
  const ensureHead = async (pr: PullRequest, taskId: string): Promise<boolean> => {
    if (pr.headRefOid || listed.headRefOidSupported) return true;
    const res = await resolvePrHeadSha(runner, repo, pr.number);
    out.head_sha_fallback.push({ pr: pr.number, sha: res.sha, source: res.source });
    if (res.sha) {
      pr.headRefOid = res.sha;
      return true;
    }
    const error = `head sha unresolved for PR #${pr.number} (gh lacks headRefOid; ${res.errors.join("; ")}) — review/merge gate skipped`;
    out.errors.push({ item: `pr-${pr.number}`, error });
    await store.log("task", taskId, "pr_head_unresolved", actor, { repo, pr: pr.number, errors: res.errors });
    return false;
  };
  // gh-545: open PRs grouped by the task they map to — >1 is a duplicate.
  const openByTask = new Map<string, PullRequest[]>();
  const primary = await githubPrimaryRepo(store, repo, policy);
  const liveTaskRefs = new Set<string>();
  for (const pr of prs) {
    if (pr.state !== "OPEN" && !prIsMerged(pr)) continue;
    const bodyMarker = pr.body?.match(/uw:([\w-]+)/)?.[1];
    for (const ref of [...(bodyMarker ? [bodyMarker] : []), ...branchTaskRefs(pr.headRefName, repo, primary)]) {
      liveTaskRefs.add(ref);
    }
  }

  for (const pr of prs) {
    try {
    const bodyMarker = pr.body?.match(/uw:([\w-]+)/)?.[1];
    const refs = [...(bodyMarker ? [bodyMarker] : []), ...branchTaskRefs(pr.headRefName, repo, primary)];
    let marker: string | undefined;
    let markerTask: any;
    for (const ref of refs) {
      const found = await store.getTask(ref);
      if (found) { marker = ref; markerTask = found; break; }
    }

    if (marker && markerTask) {
      if (markerTask.spec_ref !== pr.url) {
        await store.linkTask(marker, pr.url);
      }
      if (prIsMerged(pr) && markerTask.ac_ids && (markerTask.ac_ids as string[]).includes("pr-link")) {
        const existing = await store.getEvidence(marker);
        const proven = new Set(
          existing.flatMap((e: any) =>
            typeof e.ac_ids === "string" ? JSON.parse(e.ac_ids) : e.ac_ids
          )
        );
        if (!proven.has("pr-link")) {
          await store.reportEvidence({
            task_id: marker,
            agent_id: actor,
            kind: "ci_check",
            command: `gh pr view ${pr.number}`,
            exit_code: 0,
            output: `Merged delivery PR linked: ${pr.url}`,
            ac_ids: ["pr-link"],
          });
        }
      }
      out.linked.push({ taskId: marker, pr: pr.number });
      if (pr.state === "OPEN") {
        const group = openByTask.get(marker) ?? [];
        group.push(pr);
        openByTask.set(marker, group);
      }

      if (prIsClosedUnmerged(pr) && markerTask.status !== "done") {
        const blocked = await recordClosedUnmergedPR(store, marker, pr, actor, { hasLiveSibling: liveTaskRefs.has(marker) });
        if (blocked && !out.blocked_tasks.includes(marker)) out.blocked_tasks.push(marker);
      } else if (prIsMerged(pr) && markerTask.status !== "done") {
        await store.setTaskStatus(marker, "done", actor);
        out.closed_tasks.push(marker);
      } else if (pr.state === "OPEN" && !(await ensureHead(pr, marker))) {
        // gh-727: no trustworthy head — fail closed (audited in ensureHead).
      } else if (pr.state === "OPEN" && autonomyMergeEnabled) {
        await requestReviewIfNeeded(store, marker, pr, actor, out);
        const mRes = await autoMergePR(store, repo, marker, {
          actor,
          runner,
          policy,
          prNumber: pr.number,
          headSha: pr.headRefOid,
          mergeable: (pr as any).mergeable,
          mergeStateStatus: (pr as any).mergeStateStatus,
        });
        if (mRes.merged) {
          out.merged.push({ taskId: marker, pr: pr.number });
          out.closed_tasks.push(marker);
        } else if (mRes.conflict) {
          out.conflicts.push({ taskId: marker, pr: pr.number });
        }
      } else if (pr.state === "OPEN") {
        const sRes = await stageForAcceptance(store, repo, marker, { actor, runner, policy, pr });
        if (sRes.staged) out.awaiting_acceptance.push({ taskId: marker, pr: pr.number });
      }
      continue;
    }

    const id = `pr-${pr.number}`;
    const task = await store.getTask(id);

    if (!task) {
      if (pr.state === "CLOSED") {
        out.skipped++;
        continue;
      }
      await store.createTask({
        id,
        title: `[PR #${pr.number}] ${pr.title}`,
        description: pr.body ?? "",
        spec_ref: pr.url,
        priority: priorityFromLabels(pr.labels),
        type: "feature",
        created_by: actor,
      });
      out.imported++;
      continue;
    }

    if (task.spec_ref !== pr.url) {
      await store.linkTask(id, pr.url);
    }
    if (prIsClosedUnmerged(pr) && task.status !== "done") {
      const blocked = await recordClosedUnmergedPR(store, id, pr, actor, { hasLiveSibling: liveTaskRefs.has(id) });
      if (blocked && !out.blocked_tasks.includes(id)) out.blocked_tasks.push(id);
    } else if (prIsMerged(pr) && task.status !== "done") {
      await store.setTaskStatus(id, "done", actor);
      out.closed_tasks.push(id);
    } else if (pr.state === "OPEN" && !(await ensureHead(pr, id))) {
      out.skipped++;
    } else if (pr.state === "OPEN" && autonomyMergeEnabled) {
      await requestReviewIfNeeded(store, id, pr, actor, out);
      const mRes = await autoMergePR(store, repo, id, {
        actor,
        runner,
        policy,
        prNumber: pr.number,
        headSha: pr.headRefOid,
        mergeable: (pr as any).mergeable,
        mergeStateStatus: (pr as any).mergeStateStatus,
      });
      if (mRes.merged) {
        out.merged.push({ taskId: id, pr: pr.number });
        out.closed_tasks.push(id);
      } else if (mRes.conflict) {
        out.conflicts.push({ taskId: id, pr: pr.number });
      } else {
        out.skipped++;
      }
    } else if (pr.state === "OPEN") {
      const sRes = await stageForAcceptance(store, repo, id, { actor, runner, policy, pr });
      if (sRes.staged) out.awaiting_acceptance.push({ taskId: id, pr: pr.number });
      else out.skipped++;
    } else {
      out.skipped++;
    }
    } catch (error) {
      // gh-682: one bad PR must not abort the pass — a deadlock here used to
      // strand every later PR's review spawn and automerge eval silently.
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[underwright] syncPRs ${repo} #${pr.number}: ${msg}`);
      out.errors.push({ item: `pr-${pr.number}`, error: msg });
    }
  }
  if (out.errors.length) {
    try { await store.log("sync", repo, "sync_partial", actor, { errors: out.errors }); } catch { /* never mask the result */ }
  }

  const mergedNow = new Set(out.merged.map((m) => m.pr));
  for (const [taskId, all] of openByTask) {
    try {
      const group = all.filter((p) => !mergedNow.has(p.number));
      if (group.length < 2) continue;
      const res = await flagDuplicatePRs(store, taskId, group, actor);
      out.duplicates.push({ taskId, prs: res.prs, flagged: res.flagged });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[underwright] syncPRs ${repo} dup-flag ${taskId}: ${msg}`);
      out.errors.push({ item: `dup-${taskId}`, error: msg });
    }
  }

  return out;
}

export const DUPLICATE_PR_TITLE = "duplicate_pr";

/** gh-545: record a `duplicate_pr` note on a task when several open PRs map
 *  to it. Visibility only — nothing is blocked or closed. Idempotent per set of
 *  PR numbers, so repeated sync cycles don't spam the task; a changed set
 *  (new racer, or one closed) posts a fresh note. */
export async function flagDuplicatePRs(
  store: IStore,
  taskId: string,
  prs: Pick<PullRequest, "number" | "url" | "title" | "headRefName">[],
  actor = "github-pr-sync"
): Promise<{ flagged: boolean; prs: number[] }> {
  const sorted = [...prs].sort((a, b) => a.number - b.number);
  const numbers = sorted.map((p) => p.number);
  if (numbers.length < 2) return { flagged: false, prs: numbers };
  const signature = `open-prs: ${numbers.map((n) => `#${n}`).join(",")}`;
  const existing = await store.listArtifacts(taskId);
  if (existing.some((a: any) => a.title === DUPLICATE_PR_TITLE && String(a.content ?? "").includes(signature))) {
    return { flagged: false, prs: numbers };
  }
  const lines = sorted.map(
    (p) => `- #${p.number} ${p.url}${p.headRefName ? ` (branch ${p.headRefName})` : ""}${p.title ? ` — ${p.title}` : ""}`
  );
  await store.postArtifact({
    task_id: taskId,
    agent_id: actor,
    kind: "note",
    title: DUPLICATE_PR_TITLE,
    content: [
      `${numbers.length} open PRs map to task ${taskId} — only one can merge.`,
      signature,
      ...lines,
      "",
      "Pick one to carry forward and close the rest (or rebase them onto the winner).",
    ].join("\n"),
  });
  return { flagged: true, prs: numbers };
}

/** gh-543 spawn-on-PR: an open PR on an opted-in repo with no fresh, qualified
 *  review gets a review task — including PRs whose task already closed. */
async function requestReviewIfNeeded(
  store: IStore,
  taskId: string,
  pr: PullRequest,
  actor: string,
  out: { reviews_requested: { taskId: string; pr: number; review_id: string; reason: string }[] },
) {
  const task = await store.getTask(taskId);
  if (!task || task.type === "review") return;
  const verdict = await evaluateReviewGate(store, task, pr.headRefOid ?? null);
  if (!REVIEW_RESPAWN_REASONS.has(verdict.reason ?? "")) return;
  const res = await ensureFreshReview(store, taskId, {
    actor,
    headSha: pr.headRefOid ?? null,
    prNumber: pr.number,
    prUrl: pr.url,
    reason: verdict.reason!,
  });
  if (res.review_id && res.spawned) {
    out.reviews_requested.push({ taskId, pr: pr.number, review_id: res.review_id, reason: verdict.reason! });
  }
}

/** Directly link a task to a PR URL or number. Linking is only a relation;
 *  pr-link delivery evidence is reported after checking that the PR is merged. */
export async function linkPR(
  store: IStore,
  taskId: string,
  prNumberOrUrl: number | string,
  repo?: string,
  options: { actor?: string; runner?: GhRunner } = {}
) {
  const actor = options.actor ?? "github-adapter";
  const runner = options.runner ?? defaultGhRunner;
  const prUrl =
    typeof prNumberOrUrl === "number" || /^\d+$/.test(String(prNumberOrUrl))
      ? `https://github.com/${repo}/pull/${prNumberOrUrl}`
      : String(prNumberOrUrl);

  const task = await store.getTask(taskId);
  if (!task) return { error: `task ${taskId} not found` };

  await store.linkTask(taskId, prUrl);

  let evidence: "reported" | "withheld_not_merged" | "withheld_unknown" | "not_required" = "not_required";
  if (task.ac_ids && (task.ac_ids as string[]).includes("pr-link")) {
    const number = Number(String(prNumberOrUrl).match(/(?:pull\/)?(\d+)(?:[/?#].*)?$/)?.[1]);
    const effectiveRepo = repo ?? prUrl.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1];
    let merged = false;
    let stateKnown = false;
    if (Number.isInteger(number) && effectiveRepo) {
      try {
        const detail = await runner(
          `pr view ${number} --repo ${effectiveRepo} --json number,url,state,mergedAt,mergeCommit`
        ) as PullRequest;
        merged = prIsMerged(detail) || !!detail?.mergeCommit?.oid;
        stateKnown = true;
      } catch {
        merged = false;
      }
    }
    if (merged) {
      await store.reportEvidence({
        task_id: taskId,
        agent_id: actor,
        kind: "ci_check",
        command: `gh pr view ${number}`,
        exit_code: 0,
        output: `Merged delivery PR linked: ${prUrl}`,
        ac_ids: ["pr-link"],
      });
      evidence = "reported";
    } else {
      evidence = stateKnown ? "withheld_not_merged" : "withheld_unknown";
      await store.log("task", taskId, "pr_link_evidence_withheld", actor, {
        pr: Number.isInteger(number) ? number : null,
        url: prUrl,
        reason: evidence === "withheld_unknown" ? "pr_state_unavailable" : "pr_not_merged",
      });
    }
  }

  return { linked: taskId, url: prUrl, pr_link_evidence: evidence };
}

/** Check PR check-runs / CI status, gating task completion on required checks.
 *  Reports passing ci_check evidence proving checks-gate when all checks pass,
 *  or exit_code 1 failure without proving checks-gate when checks fail/pending. */
export async function checkPRGate(
  store: IStore,
  repo: string,
  taskId: string,
  options: { actor?: string; requiredOnly?: boolean; runner?: GhRunner } = {}
): Promise<CheckGateResult> {
  const actor = options.actor ?? "github-adapter";
  const runner = options.runner ?? defaultGhRunner;

  const task = await store.getTask(taskId);
  if (!task) {
    return { ok: false, total: 0, passed: 0, failed: 0, pending: 0, checks: [], error: `task ${taskId} not found` };
  }

  if (!task.spec_ref) {
    return { ok: false, total: 0, passed: 0, failed: 0, pending: 0, checks: [], error: `task ${taskId} has no spec_ref` };
  }

  const m = String(task.spec_ref).match(/\/pull\/(\d+)/);
  if (!m) {
    return { ok: false, total: 0, passed: 0, failed: 0, pending: 0, checks: [], error: `spec_ref ${task.spec_ref} is not a pull request URL` };
  }
  const prNumber = m[1];

  let rawChecks: any = null;
  try {
    rawChecks = await runner(`pr view ${prNumber} --repo ${repo} --json statusCheckRollup`);
  } catch (err: any) {
    return {
      ok: false,
      total: 0,
      passed: 0,
      failed: 0,
      pending: 0,
      checks: [],
      error: `Failed to fetch PR checks: ${err.message}`,
    };
  }

  const rollup = Array.isArray(rawChecks?.statusCheckRollup)
    ? rawChecks.statusCheckRollup
    : Array.isArray(rawChecks)
      ? rawChecks
      : [];

  const checks: CheckStatus[] = rollup.map((c: any) => {
    if (c.__typename === "StatusContext") {
      const state = (c.state ?? "").toUpperCase();
      const passed = state === "SUCCESS";
      const pending = state === "PENDING" || state === "EXPECTED";
      return {
        name: c.context ?? "unknown",
        status: state,
        conclusion: passed ? "SUCCESS" : pending ? null : "FAILURE",
        url: c.targetUrl,
      };
    }
    const status = (c.status ?? "").toUpperCase();
    const conclusion = (c.conclusion ?? "").toUpperCase() || null;
    return {
      name: c.name ?? "unknown",
      status,
      conclusion,
      url: c.detailsUrl,
    };
  });

  let passed = 0;
  let failed = 0;
  let pending = 0;

  for (const c of checks) {
    if (c.conclusion === "SUCCESS" || c.conclusion === "NEUTRAL" || c.conclusion === "SKIPPED") {
      passed++;
    } else if (
      c.status === "IN_PROGRESS" ||
      c.status === "QUEUED" ||
      c.status === "WAITING" ||
      c.status === "PENDING" ||
      !c.conclusion
    ) {
      pending++;
    } else {
      failed++;
    }
  }

  const total = checks.length;
  const ok = total > 0 && failed === 0 && pending === 0;

  let evidenceId: string | undefined;
  if (ok) {
    const ev = await store.reportEvidence({
      task_id: taskId,
      agent_id: actor,
      kind: "ci_check",
      command: `gh pr checks ${prNumber} --repo ${repo}`,
      exit_code: 0,
      output: `PR #${prNumber} checks passed: ${passed}/${total} checks succeeded.`,
      ac_ids: (task.ac_ids as string[])?.includes("checks-gate") ? ["checks-gate"] : [],
    });
    evidenceId = ev?.id;
  } else {
    const summary = failed > 0 ? `${failed} checks failed` : `${pending} checks pending`;
    const details = checks
      .filter((c) => c.conclusion !== "SUCCESS" && c.conclusion !== "SKIPPED" && c.conclusion !== "NEUTRAL")
      .map((c) => `- ${c.name}: status=${c.status}, conclusion=${c.conclusion ?? "none"}`)
      .join("\n");

    const ev = await store.reportEvidence({
      task_id: taskId,
      agent_id: actor,
      kind: "ci_check",
      command: `gh pr checks ${prNumber} --repo ${repo}`,
      exit_code: 1,
      output: `PR #${prNumber} checks gate failed: ${summary} (total: ${total}).\n${details}`,
      ac_ids: [],
    });
    evidenceId = ev?.id;
  }

  return {
    ok,
    total,
    passed,
    failed,
    pending,
    checks,
    evidenceId,
    ...(ok ? {} : { error: `PR #${prNumber} checks gate: ${failed} failed, ${pending} pending.` }),
  };
}

/** Render a task's evidence pack as markdown (for PR/issue comments or review gates). */
export async function evidencePack(store: IStore, taskId: string) {
  const task = await store.getTask(taskId);
  if (!task) return null;
  const rows = await store.getEvidence(taskId);
  const lines = [
    `### Evidence pack — ${task.id}`,
    `**${task.title}**`,
    "",
    ...rows.map(
      (e) =>
        `- **${e.kind}** by ${e.agent_id} — \`${e.command}\` → exit ${e.exit_code}` +
        (e.ac_ids !== "[]" ? ` (proves: ${e.ac_ids})` : "") +
        (e.output ? `\n  \`\`\`\n  ${String(e.output).slice(0, 500)}\n  \`\`\`` : "")
    ),
  ];
  return lines.join("\n");
}

/** Post a task's evidence pack as a comment on its linked issue/PR. */
export async function postEvidenceComment(
  store: IStore,
  repo: string,
  taskId: string,
  options: { actor?: string; runner?: GhRunner } = {}
) {
  const actor = options.actor ?? "github-adapter";
  const runner = options.runner ?? defaultGhRunner;

  const task = await store.getTask(taskId);
  if (!task?.spec_ref) return { error: `task ${taskId} has no spec_ref` };
  const m = String(task.spec_ref).match(/\/(?:issues|pull)\/(\d+)/);
  if (!m) return { error: `spec_ref ${task.spec_ref} is not an issue/PR URL` };
  const number = m[1];
  const body = (await evidencePack(store, taskId)) ?? "";
  const target = task.spec_ref.includes("/pull/") ? "pr" : "issue";

  await runner(`${target} comment ${number} --repo ${repo} --body-file -`, body);

  if (task.ac_ids && (task.ac_ids as string[]).includes("evidence-comment")) {
    await store.reportEvidence({
      task_id: taskId,
      agent_id: actor,
      kind: "ci_check",
      command: `gh ${target} comment ${number} --repo ${repo}`,
      exit_code: 0,
      output: `Posted evidence pack to ${target}#${number}`,
      ac_ids: ["evidence-comment"],
    });
  }

  return { posted: `${target}#${number}` };
}

interface AcceptanceEligibility {
  ok: boolean;
  reason?: AutonomyGateDecision["reason"];
  headSha: string | null;
  gate?: CheckGateResult;
  verdict?: Awaited<ReturnType<typeof evaluateReviewGate>>;
  validationOk: boolean;
  validationReason?: string;
  validationEvidence: any[];
  touchedPaths: string[];
  touchedPathsError?: string;
  riskMatch: string | null;
}

async function evaluateAcceptanceEligibility(
  store: IStore,
  repo: string,
  task: any,
  prNumber: number,
  autonomy: ResolvedAutonomyPolicy,
  runner: GhRunner,
  actor: string,
  explicitHeadSha?: string | null,
): Promise<AcceptanceEligibility> {
  let headSha = explicitHeadSha ?? null;
  if (!headSha) {
    const resolved = await resolvePrHeadSha(runner, repo, prNumber);
    headSha = resolved.sha;
  }
  const evidence = await store.getEvidence(task.id);
  const validationEvidence = validationEvidenceRows(evidence);
  const validationOk = validationEvidence.length > 0;
  const validationReason = validationOk ? undefined : "no_passing_validation_evidence";
  if (!headSha) {
    return { ok: false, reason: "head_sha_unresolved", headSha: null, validationOk, validationReason, validationEvidence, touchedPaths: [], riskMatch: null };
  }

  const verdict = await evaluateReviewGate(store, task, headSha, actor);
  if (autonomy.merge.require_independent_review && !verdict.ok) {
    return { ok: false, reason: normalizeReviewReason(verdict.reason), headSha, verdict, validationOk, validationReason, validationEvidence, touchedPaths: [], riskMatch: null };
  }

  const gate = await checkPRGate(store, repo, task.id, { actor, runner });
  if (autonomy.merge.require_green_checks && !gate.ok) {
    return { ok: false, reason: "checks_not_green", headSha, gate, verdict, validationOk, validationReason, validationEvidence, touchedPaths: [], riskMatch: null };
  }
  if (autonomy.merge.require_validation_evidence && !validationOk) {
    return { ok: false, reason: "missing_validation", headSha, gate, verdict, validationOk, validationReason, validationEvidence, touchedPaths: [], riskMatch: null };
  }

  const touched = autonomy.risk_exceptions.paths.length > 0
    ? await resolvePrTouchedPaths(runner, repo, prNumber)
    : { paths: [] as string[], error: undefined };
  const riskMatch = riskExceptionMatch(autonomy, task, touched.paths);
  return { ok: true, headSha, gate, verdict, validationOk, validationReason, validationEvidence, touchedPaths: touched.paths, touchedPathsError: touched.error, riskMatch };
}

export interface AutoMergeResult {
  merged: boolean;
  skipped?: boolean;
  conflict?: boolean;
  reason?: string;
  pr?: number;
  taskId?: string;
  gate?: CheckGateResult;
  error?: string;
  head_sha?: string | null;
  merge_sha?: string | null;
}

/** Evaluate PR gate and independent review evidence for a task's linked PR;
 *  when opted-in per repo via policy and both pass, merge via `gh pr merge`.
 *  On merge conflict, comment on the PR, notify task watchers, and leave to agent. */
async function postAutonomyArtifact(
  store: IStore,
  taskId: string,
  actor: string,
  title: string,
  decision: ReturnType<typeof formatAutonomyDecision>,
) {
  // PR sync re-evaluates the same head many times. Keep the board-visible
  // reason durable without flooding the task with duplicate decision artifacts.
  try {
    const existing = await store.listArtifacts(taskId);
    const duplicate = existing.some((a: any) => {
      if (!String(a.title ?? "").startsWith("autonomy:")) return false;
      try {
        const prior = JSON.parse(String(a.content ?? ""));
        return prior.decision === decision.decision
          && prior.reason === decision.reason
          && prior.head_sha === decision.head_sha
          && prior.policy_digest === decision.policy_digest;
      } catch { return false; }
    });
    if (duplicate) return;
  } catch { /* artifact dedupe is best-effort; posting is the audit fallback */ }
  await store.postArtifact({
    task_id: taskId,
    agent_id: actor,
    kind: "note",
    title,
    content: JSON.stringify(decision, null, 2),
  });
}

function gateDecisionMeta(gate: CheckGateResult | undefined, review: any, validationOk: boolean, validationReason?: string, validationEvidence: any[] = []) {
  const excerpt = (value: unknown, max = 1200) => {
    const text = String(value ?? "").trim();
    return text.length > max ? `${text.slice(0, max)}…` : text || null;
  };
  return {
    checks: gate ? { ok: gate.ok, total: gate.total, passed: gate.passed, reason: gate.ok ? null : "checks_not_green", checks: gate.checks ?? [] } : null,
    review: review ? {
      ok: !!review.ok,
      reason: review.reason ?? null,
      author: review.author ?? null,
      reviewer: review.review?.agent_id ?? null,
      review_task_id: review.review?.task_id ?? null,
      head_sha: review.review?.head_sha ?? null,
      exit_code: review.review?.exit_code ?? null,
      output_excerpt: excerpt(review.review?.output),
    } : null,
    validation: {
      ok: validationOk,
      reason: validationReason ?? null,
      evidence: validationEvidence.slice(0, 5).map((e: any) => ({
        kind: e.kind ?? null,
        agent_id: e.agent_id ?? null,
        command: e.command ?? null,
        exit_code: e.exit_code ?? null,
        created_at: e.created_at ?? null,
        output_excerpt: excerpt(e.output, 500),
      })),
    },
  };
}

/** Paths touched by a PR, used only for autonomy risk exceptions. Best effort
 *  in shape, fail-closed in semantics: callers pass the error into the gate so
 *  configured path rules require a human when the lookup cannot prove safety. */
async function resolvePrTouchedPaths(runner: GhRunner, repo: string, prNumber: number): Promise<{ paths: string[]; error?: string }> {
  try {
    const out = await runner(`api repos/${repo}/pulls/${prNumber}/files --paginate --jq .[].filename`);
    if (Array.isArray(out)) {
      return { paths: out.map((x: any) => String(x?.filename ?? x?.path ?? x ?? "")).filter(Boolean) };
    }
    if (typeof out === "string") {
      return { paths: out.split(/\r?\n/).map((x) => x.trim().replace(/^"|"$/g, "")).filter(Boolean) };
    }
    return { paths: [] };
  } catch (error: any) {
    return { paths: [], error: error?.message ?? String(error) };
  }
}

export async function autoMergePR(
  store: IStore,
  repo: string,
  taskId: string,
  options: {
    actor?: string;
    runner?: GhRunner;
    policy?: Policy;
    prNumber?: number | string;
    /** PR head commit; resolved via `resolvePrHeadSha` (headRefOid, then the
     *  REST API, then commits — gh-727) when omitted. */
    headSha?: string | null;
    mergeable?: string;
    mergeStateStatus?: string;
  } = {}
): Promise<AutoMergeResult> {
  const actor = options.actor ?? "automerge-bot";
  const runner = options.runner ?? defaultGhRunner;
  const policy = options.policy ?? loadPolicy();
  const autonomy = getAutonomyPolicy(repo, policy);
  const pause = await getAutonomyPauseState(store, repo);

  const task = await store.getTask(taskId);
  if (!task) {
    const gateDecision = evaluateAutonomyGate(autonomy, {
      repo, taskId, task: null, checksOk: false, reviewOk: false, validationOk: false,
      fleetPaused: pause.fleetPaused, repoPaused: pause.repoPaused,
    });
    const decision = formatAutonomyDecision({ decision: "refuse", policy: autonomy, gate: { ...gateDecision, reason: "task_not_found" }, repo, taskId, result: { error: `task ${taskId} not found` } });
    await store.log("task", taskId, "autonomy_refused", actor, decision as any);
    return { merged: false, reason: "task_not_found", taskId, error: `task ${taskId} not found` };
  }

  const m = options.prNumber
    ? [String(options.prNumber), String(options.prNumber)]
    : String(task.spec_ref ?? "").match(/\/pull\/(\d+)/);
  if (!m) {
    const gateDecision = evaluateAutonomyGate(autonomy, {
      repo, taskId, task, checksOk: false, reviewOk: false, validationOk: false,
      fleetPaused: pause.fleetPaused, repoPaused: pause.repoPaused,
    });
    const decision = formatAutonomyDecision({ decision: "refuse", policy: autonomy, gate: { ...gateDecision, reason: "no_pr_linked" }, repo, taskId, result: { error: `task ${taskId} has no linked pull request` } });
    await store.log("task", taskId, "autonomy_refused", actor, decision as any);
    await postAutonomyArtifact(store, taskId, actor, `autonomy: refuse (no_pr_linked)`, decision);
    return { merged: false, reason: "no_pr_linked", taskId, error: `task ${taskId} has no linked pull request` };
  }
  const prNumber = Number(m[1]);

  // Pause/mode gate first — no side effects when paused or not autonomous.
  if (pause.fleetPaused || pause.repoPaused || autonomy.mode === "off" || autonomy.mode === "assist") {
    const gateDecision = evaluateAutonomyGate(autonomy, {
      repo, taskId, task, checksOk: false, reviewOk: false, validationOk: false,
      fleetPaused: pause.fleetPaused, repoPaused: pause.repoPaused,
    });
    const decision = formatAutonomyDecision({ decision: "refuse", policy: autonomy, gate: gateDecision, repo, pr: prNumber, taskId });
    await store.log("task", taskId, "autonomy_refused", actor, decision as any);
    await postAutonomyArtifact(store, taskId, actor, `autonomy: ${gateDecision.reason}`, decision);
    const hasAutonomyBlock = !!(policy as any).autonomy && typeof (policy as any).autonomy === "object";
    const compatReason = (!hasAutonomyBlock && gateDecision.reason === "autonomy_assist_only") ? "policy_disabled" : gateDecision.reason;
    return { merged: false, skipped: gateDecision.reason === "autonomy_off" || gateDecision.reason === "autonomy_assist_only" || compatReason === "policy_disabled", reason: compatReason, pr: prNumber, taskId };
  }

  const gate = await checkPRGate(store, repo, taskId, { actor, runner });
  let headSha = options.headSha ?? null;
  let headErrors: string[] = [];
  if (!headSha) {
    const resolved = await resolvePrHeadSha(runner, repo, prNumber);
    headSha = resolved.sha;
    headErrors = resolved.errors;
  }

  const verdict = await evaluateReviewGate(store, task, headSha, actor);
  const authorAgent = verdict.author;
  const evidence = await store.getEvidence(taskId);
  const validationOk = hasValidationEvidence(evidence);
  const validationReason = validationOk ? undefined : "no_passing_validation_evidence";
  const touched: { paths: string[]; error?: string } = autonomy.risk_exceptions.paths.length > 0
    ? await resolvePrTouchedPaths(runner, repo, prNumber)
    : { paths: [] };

  const gateDecision = evaluateAutonomyGate(autonomy, {
    repo,
    taskId,
    task,
    checksOk: gate.ok,
    checkReason: gate.ok ? undefined : "checks_not_green",
    reviewOk: verdict.ok,
    reviewReason: verdict.reason,
    headSha,
    validationOk,
    validationReason,
    touchedPaths: touched.paths,
    touchedPathsError: touched.error,
    fleetPaused: pause.fleetPaused,
    repoPaused: pause.repoPaused,
  });

  const meta = gateDecisionMeta(gate, verdict, validationOk, validationReason, validationEvidenceRows(evidence));

  if (!gateDecision.ok) {
    // Preserve legacy precedence: checks_not_green is reported before head/review
    // ambiguity. The unresolved-head special case only applies when checks passed
    // and the only blocker is a stale/unverifiable review due to unknown head.
    if (!headSha && verdict.reason === "stale_review" && gate.ok) {
      const error = `head sha unresolved for PR #${prNumber}: ${headErrors.join("; ")}`;
      await store.log("task", taskId, "automerge_head_unresolved", actor, { repo, pr: prNumber, errors: headErrors, policy_digest: autonomy.digest });
      const decision = formatAutonomyDecision({ decision: "refuse", policy: autonomy, gate: { ...gateDecision, reason: "head_sha_unresolved" }, repo, pr: prNumber, taskId, headSha: null, ...meta, result: { error } });
      await store.log("task", taskId, "autonomy_refused", actor, decision as any);
      await postAutonomyArtifact(store, taskId, actor, `autonomy: refuse (head_sha_unresolved)`, decision);
      return { merged: false, reason: "head_sha_unresolved", pr: prNumber, taskId, gate, head_sha: null, error };
    }
    if (REVIEW_RESPAWN_REASONS.has(verdict.reason ?? "")) {
      await ensureFreshReview(store, taskId, {
        actor,
        headSha,
        prNumber,
        prUrl: `https://github.com/${repo}/pull/${prNumber}`,
        reason: verdict.reason!,
      });
    }
    const decision = formatAutonomyDecision({ decision: "refuse", policy: autonomy, gate: gateDecision, repo, pr: prNumber, taskId, headSha, ...meta, result: { merged: false } });
    await store.log("task", taskId, "autonomy_refused", actor, decision as any);
    await postAutonomyArtifact(store, taskId, actor, `autonomy: refuse (${gateDecision.reason})`, decision);
    return { merged: false, reason: gateDecision.reason, pr: prNumber, taskId, gate, head_sha: headSha };
  }

  const independentReview = verdict.review ?? null;

  const handleConflict = async (errMsg: string): Promise<AutoMergeResult> => {
    const comment = `Auto-merge aborted for PR #${prNumber} (task \`${taskId}\`): merge conflict detected (${errMsg}). Leaving to assigned agent to resolve.`;
    await runner(`pr comment ${prNumber} --repo ${repo} --body-file -`, comment);
    await store.notifyWatchers(taskId, `task ${taskId}: PR #${prNumber} (${repo}) auto-merge failed due to merge conflict — left to agent`);
    await store.log("task", taskId, "automerge_conflict", actor, {
      repo,
      pr: prNumber,
      task_id: taskId,
      author: authorAgent,
      reviewer: independentReview?.agent_id ?? null,
      error: errMsg,
      policy_digest: autonomy.digest,
    });
    const decision = formatAutonomyDecision({ decision: "refuse", policy: autonomy, gate: { ...gateDecision, reason: "merge_conflict" }, repo, pr: prNumber, taskId, headSha, ...meta, result: { error: errMsg } });
    await store.log("task", taskId, "autonomy_refused", actor, decision as any);
    await postAutonomyArtifact(store, taskId, actor, `autonomy: refuse (merge_conflict)`, decision);
    return { merged: false, conflict: true, reason: "merge_conflict", pr: prNumber, taskId, gate, error: errMsg };
  };

  if (options.mergeable === "CONFLICTING" || options.mergeStateStatus === "DIRTY") {
    return handleConflict("PR is CONFLICTING / DIRTY");
  }

  const mergeCmd = `pr merge ${prNumber} --repo ${repo} --${autonomy.merge.method}${autonomy.merge.delete_branch ? " --delete-branch" : ""}${mergeHeadGuard(headSha)}`;
  try {
    await runner(mergeCmd);
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    if (/conflict|dirty|merge state|cannot be cleanly created/i.test(msg)) return handleConflict(msg);
    const decision = formatAutonomyDecision({ decision: "refuse", policy: autonomy, gate: { ...gateDecision, reason: "merge_failed" }, repo, pr: prNumber, taskId, headSha, ...meta, result: { error: msg } });
    await store.log("task", taskId, "autonomy_refused", actor, decision as any);
    await postAutonomyArtifact(store, taskId, actor, `autonomy: refuse (merge_failed)`, decision);
    return { merged: false, reason: "merge_failed", pr: prNumber, taskId, gate, error: msg };
  }

  const mergeSha = await resolveMergeCommitSha(runner, repo, prNumber);
  const decision = formatAutonomyDecision({ decision: "merge", policy: autonomy, gate: gateDecision, repo, pr: prNumber, taskId, headSha, ...meta, result: { merged: true, method: autonomy.merge.method, merge_sha: mergeSha } });
  await store.log("task", taskId, "automerge", actor, {
    repo,
    pr: prNumber,
    task_id: taskId,
    method: autonomy.merge.method,
    merged_by: actor,
    reviewer: independentReview?.agent_id ?? null,
    reviewer_tier: independentReview?.agent_id ? tierOf(independentReview.agent_id) : null,
    author: authorAgent,
    author_tier: authorAgent ? tierOf(authorAgent) : null,
    head_sha: headSha,
    merge_sha: mergeSha,
    policy_digest: autonomy.digest,
    autonomy_mode: autonomy.mode,
  });
  await store.log("task", taskId, "autonomy_merged", actor, decision as any);
  await postAutonomyArtifact(store, taskId, actor, `autonomy: merged (policy ${autonomy.digest})`, decision);

  if (task.ac_ids && (task.ac_ids as string[]).includes("automerge")) {
    await store.reportEvidence({
      task_id: taskId,
      agent_id: actor,
      kind: "ci_check",
      command: `gh ${mergeCmd}`,
      exit_code: 0,
      output: `Auto-merged PR #${prNumber} (${repo}) after green checks${independentReview?.agent_id ? ` and independent review by ${independentReview.agent_id}` : " without an independent-review requirement"}`,
      ac_ids: ["automerge"],
    });
  }

  if (task.status !== "done") {
    await store.setTaskStatus(taskId, "done", actor);
  }

  return { merged: true, pr: prNumber, taskId, gate, merge_sha: mergeSha };
}

/** gh-544: PR label + artifact title marking the user-acceptance stage. */
export const AWAITING_ACCEPTANCE = "awaiting-acceptance";

export interface AcceptanceResult {
  staged?: boolean;
  merged?: boolean;
  reason?: string;
  pr?: number;
  taskId: string;
  gate?: CheckGateResult;
  error?: string;
  merge_sha?: string | null;
}

function prNumberFor(task: any, explicit?: number | string): number | null {
  if (explicit !== undefined && explicit !== null && String(explicit) !== "") return Number(explicit);
  const m = String(task?.spec_ref ?? "").match(/\/pull\/(\d+)/);
  return m ? Number(m[1]) : null;
}

/** gh-544: with automerge off for `repo`, a PR that would pass the merge gate
 *  (green checks + independent review) halts at a user-acceptance stage:
 *  labelled `awaiting-acceptance`, recorded as an artifact + `awaiting_acceptance`
 *  audit event, and the human is messaged with the accept command. This path
 *  never issues `gh pr merge` — only acceptPR does, on an explicit action. */
export async function stageForAcceptance(
  store: IStore,
  repo: string,
  taskId: string,
  options: { actor?: string; runner?: GhRunner; policy?: Policy; pr?: PullRequest; prNumber?: number | string } = {}
): Promise<AcceptanceResult> {
  const actor = options.actor ?? "github-pr-sync";
  const runner = options.runner ?? defaultGhRunner;
  const policy = options.policy ?? loadPolicy();
  const autonomy = getAutonomyPolicy(repo, policy);
  const pause = await getAutonomyPauseState(store, repo);
  if ((autonomy.mode === "guarded" || autonomy.mode === "full") && autonomy.merge.enabled) {
    const route = {
      decision: "route",
      reason: "automerge_enabled",
      repo,
      task_id: taskId,
      mode: autonomy.mode,
      policy_digest: autonomy.digest,
      message: "autonomous merge is enabled; syncPRs evaluates autoMergePR instead of manual-acceptance staging",
    };
    await store.log("task", taskId, "autonomy_routed", actor, route);
    const routedTask = await store.getTask(taskId);
    if (routedTask) {
      const content = JSON.stringify(route, null, 2);
      const existing = await store.listArtifacts(taskId);
      if (!existing.some((a: any) => a.title === "autonomy: automerge_enabled" && String(a.content ?? "") === content)) {
        await store.postArtifact({ task_id: taskId, agent_id: actor, kind: "note", title: "autonomy: automerge_enabled", content });
      }
    }
    return { staged: false, reason: "automerge_enabled", taskId };
  }
  const task = await store.getTask(taskId);
  if (!task) return { staged: false, reason: "task_not_found", taskId, error: `task ${taskId} not found` };
  const prNumber = prNumberFor(task, options.pr?.number ?? options.prNumber);
  if (prNumber === null) return { staged: false, reason: "no_pr_linked", taskId };
  if (pause.fleetPaused || pause.repoPaused) {
    const reason = pause.fleetPaused ? "fleet_paused" : "repo_paused";
    const gateDecision: AutonomyGateDecision = { ok: false, reason, mode: autonomy.mode, policy_digest: autonomy.digest, details: { repo, task_id: taskId } };
    const decision = formatAutonomyDecision({ decision: "refuse", policy: autonomy, gate: gateDecision, repo, pr: prNumber, taskId, headSha: options.pr?.headRefOid ?? null });
    await store.log("task", taskId, "autonomy_refused", actor, decision as any);
    await postAutonomyArtifact(store, taskId, actor, `autonomy: ${reason}`, decision);
    return { staged: false, reason, pr: prNumber, taskId };
  }
  if (autonomy.mode === "off") {
    const gateDecision: AutonomyGateDecision = { ok: false, reason: "autonomy_off", mode: autonomy.mode, policy_digest: autonomy.digest, details: { repo, task_id: taskId } };
    const decision = formatAutonomyDecision({ decision: "refuse", policy: autonomy, gate: gateDecision, repo, pr: prNumber, taskId, headSha: options.pr?.headRefOid ?? null });
    await store.log("task", taskId, "autonomy_refused", actor, decision as any);
    await postAutonomyArtifact(store, taskId, actor, "autonomy: autonomy_off", decision);
    return { staged: false, reason: "autonomy_off", pr: prNumber, taskId };
  }

  // Idempotence: once per PR head. The label is the GitHub-side marker; the
  // artifact is the board-side record (survives label removal / label failure).
  if (options.pr?.labels?.some((l) => l.name === AWAITING_ACCEPTANCE)) {
    return { staged: false, reason: "already_staged", pr: prNumber, taskId };
  }
  const listedHead = options.pr?.headRefOid ?? "";
  const prior = (await store.listArtifacts(taskId)).filter(
    (a: any) => a.kind === "note" && a.title === AWAITING_ACCEPTANCE && String(a.content).includes(`PR #${prNumber} `)
  );
  if (listedHead && prior.some((a: any) => String(a.content).includes(`head=${listedHead}`))) {
    return { staged: false, reason: "already_staged", pr: prNumber, taskId };
  }

  const eligibility = await evaluateAcceptanceEligibility(
    store,
    repo,
    task,
    prNumber,
    autonomy,
    runner,
    actor,
    options.pr?.headRefOid ?? null,
  );
  const head = eligibility.headSha ?? options.pr?.headRefOid ?? "";
  if (!listedHead && head && prior.some((a: any) => String(a.content).includes(`head=${head}`))) {
    return { staged: false, reason: "already_staged", pr: prNumber, taskId };
  }
  if (!eligibility.ok) {
    const reason = eligibility.reason ?? "missing_review";
    const gateDecision: AutonomyGateDecision = {
      ok: false,
      reason,
      mode: autonomy.mode,
      policy_digest: autonomy.digest,
      details: { repo, task_id: taskId, acceptance_path: "stage" },
    };
    const meta = gateDecisionMeta(eligibility.gate, eligibility.verdict, eligibility.validationOk, eligibility.validationReason, eligibility.validationEvidence);
    const decision = formatAutonomyDecision({
      decision: "refuse",
      policy: autonomy,
      gate: gateDecision,
      repo,
      pr: prNumber,
      taskId,
      headSha: eligibility.headSha,
      ...meta,
      result: { staged: false },
    });
    await store.log("task", taskId, "autonomy_refused", actor, decision as any);
    await postAutonomyArtifact(store, taskId, actor, `autonomy: refuse (${reason})`, decision);
    if (eligibility.verdict && REVIEW_RESPAWN_REASONS.has(eligibility.verdict.reason ?? "")) {
      await ensureFreshReview(store, taskId, {
        actor,
        headSha: eligibility.headSha,
        prNumber,
        prUrl: `https://github.com/${repo}/pull/${prNumber}`,
        reason: eligibility.verdict.reason!,
      });
    }
    return { staged: false, reason, pr: prNumber, taskId, gate: eligibility.gate };
  }
  const gate = eligibility.gate!;
  const verdict = eligibility.verdict!;

  let labelError: string | undefined;
  try {
    await runner(
      `label create ${AWAITING_ACCEPTANCE} --repo ${repo} --color FBCA04 --description "Green + reviewed; waiting for explicit user acceptance" --force`
    );
    await runner(`pr edit ${prNumber} --repo ${repo} --add-label ${AWAITING_ACCEPTANCE}`);
  } catch (err: any) {
    labelError = err?.message ?? String(err);
  }

  const reviewer = verdict.review?.agent_id ?? "not-required";
  const authorAgent = verdict.author;
  const acceptCmd = `underwright github accept --repo ${repo} --task ${taskId}`;
  const riskNote = eligibility.riskMatch ? ` Risk exception ${eligibility.riskMatch} requires this explicit human acceptance.` : "";
  const riskLookupNote = eligibility.touchedPathsError ? ` Warning: PR touched-path lookup failed (${eligibility.touchedPathsError}); risk-path evaluation could not be proven from GitHub.` : "";
  const summary =
    `PR #${prNumber} (${repo}) for ${taskId} is awaiting acceptance: checks ${gate.passed}/${gate.total} green, ` +
    `independently reviewed by ${reviewer}${authorAgent ? ` (author ${authorAgent})` : ""}.` +
    `${riskNote}${riskLookupNote} automerge is off — nothing merges until you accept: ${acceptCmd}`;
  await store.postArtifact({
    task_id: taskId,
    agent_id: actor,
    kind: "note",
    title: AWAITING_ACCEPTANCE,
    content: `PR #${prNumber} head=${head || "unknown"}\n${summary}${labelError ? `\nlabel error: ${labelError}` : ""}`,
  });
  await store.log("task", taskId, "awaiting_acceptance", actor, {
    repo,
    pr: prNumber,
    head: head || null,
    reviewer,
    author: authorAgent,
    policy_digest: autonomy.digest,
    autonomy_mode: autonomy.mode,
    validation_ok: eligibility.validationOk,
    risk_match: eligibility.riskMatch,
    touched_paths_error: eligibility.touchedPathsError ?? null,
    ...(labelError ? { label_error: labelError } : {}),
  });
  await store.sendMessage("human", actor, summary, taskId);
  await store.notifyWatchers(taskId, `task ${taskId}: PR #${prNumber} → awaiting user acceptance (no merge until accepted)`);
  return { staged: true, reason: "awaiting_acceptance", pr: prNumber, taskId, gate };
}

/** gh-544 explicit accept action: re-verifies the gate (green checks +
 *  independent review), merges via `gh pr merge`, and records an `accepted`
 *  audit event naming the accepting actor. The task's own implementer cannot
 *  accept their own PR. */
export async function acceptPR(
  store: IStore,
  repo: string,
  taskId: string,
  options: { actor: string; runner?: GhRunner; policy?: Policy; prNumber?: number | string }
): Promise<AcceptanceResult> {
  const actor = String(options.actor ?? "").trim();
  const runner = options.runner ?? defaultGhRunner;
  const policy = options.policy ?? loadPolicy();
  const autonomy = getAutonomyPolicy(repo, policy);
  const pause = await getAutonomyPauseState(store, repo);
  if (!actor) return { merged: false, reason: "actor_required", taskId, error: "accept requires an explicit actor" };
  const task = await store.getTask(taskId);
  if (!task) return { merged: false, reason: "task_not_found", taskId, error: `task ${taskId} not found` };
  const prNumber = prNumberFor(task, options.prNumber);
  if (prNumber === null) return { merged: false, reason: "no_pr_linked", taskId, error: `task ${taskId} has no linked pull request` };

  const refuse = async (reason: string, gate?: CheckGateResult, headSha: string | null = null, details: Record<string, unknown> = {}): Promise<AcceptanceResult> => {
    const decision = { decision: "refuse", reason, repo, pr: prNumber, task_id: taskId, actor, head_sha: headSha, policy_digest: autonomy.digest, mode: autonomy.mode, ...details };
    const content = JSON.stringify(decision, null, 2);
    const title = `accept: refused (${reason})`;
    await store.log("task", taskId, "accept_refused", actor, { repo, pr: prNumber, reason, head_sha: headSha, policy_digest: autonomy.digest, mode: autonomy.mode, ...details });
    const existing = await store.listArtifacts(taskId);
    if (!existing.some((a: any) => a.title === title && String(a.content ?? "") === content)) {
      await store.postArtifact({ task_id: taskId, agent_id: actor, kind: "note", title, content });
    }
    return { merged: false, reason, pr: prNumber, taskId, gate, error: `accept refused: ${reason}` };
  };

  if (pause.fleetPaused || pause.repoPaused) {
    return refuse(pause.fleetPaused ? "fleet_paused" : "repo_paused");
  }
  const eligibility = await evaluateAcceptanceEligibility(store, repo, task, prNumber, autonomy, runner, actor, null);
  if (!eligibility.ok) {
    const details = {
      ...gateDecisionMeta(eligibility.gate, eligibility.verdict, eligibility.validationOk, eligibility.validationReason, eligibility.validationEvidence),
      risk_match: eligibility.riskMatch,
      touched_paths_error: eligibility.touchedPathsError ?? null,
    };
    return refuse(eligibility.reason ?? "missing_review", eligibility.gate, eligibility.headSha, details);
  }
  const verdict = eligibility.verdict!;
  if (verdict.author && verdict.author === actor) return refuse("self_accept", eligibility.gate, eligibility.headSha);
  const gate = eligibility.gate!;

  const mergeCmd = `pr merge ${prNumber} --repo ${repo} --${autonomy.merge.method}${autonomy.merge.delete_branch ? " --delete-branch" : ""}${mergeHeadGuard(eligibility.headSha)}`;
  try {
    await runner(mergeCmd);
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    await store.log("task", taskId, "accept_failed", actor, { repo, pr: prNumber, error: msg });
    return { merged: false, reason: "merge_failed", pr: prNumber, taskId, gate, error: msg };
  }
  const mergeSha = await resolveMergeCommitSha(runner, repo, prNumber);
  try {
    await runner(`pr edit ${prNumber} --repo ${repo} --remove-label ${AWAITING_ACCEPTANCE}`);
  } catch {
    // label may never have been applied; the merge is what matters
  }
  const acceptedDecision = {
    decision: "merge",
    reason: "accepted",
    repo,
    pr: prNumber,
    task_id: taskId,
    head_sha: eligibility.headSha,
    policy_digest: autonomy.digest,
    policy_version: autonomy.version,
    mode: autonomy.mode,
    reviewer: verdict.review?.agent_id ?? null,
    author: verdict.author,
    checks: { ok: gate.ok, total: gate.total, passed: gate.passed },
    validation: { ok: eligibility.validationOk, reason: eligibility.validationReason ?? null },
    risk_match: eligibility.riskMatch,
    touched_paths: eligibility.touchedPaths,
    touched_paths_error: eligibility.touchedPathsError ?? null,
    merge_sha: mergeSha,
    at: new Date().toISOString(),
  };
  await store.log("task", taskId, "accepted", actor, {
    repo,
    pr: prNumber,
    method: autonomy.merge.method,
    accepted_by: actor,
    reviewer: verdict.review?.agent_id ?? null,
    author: verdict.author,
    head_sha: eligibility.headSha,
    policy_digest: autonomy.digest,
    autonomy_mode: autonomy.mode,
    validation_ok: eligibility.validationOk,
    risk_match: eligibility.riskMatch,
    touched_paths_error: eligibility.touchedPathsError ?? null,
    merge_sha: mergeSha,
  });
  await store.postArtifact({ task_id: taskId, agent_id: actor, kind: "note", title: `autonomy: accepted merge (policy ${autonomy.digest})`, content: JSON.stringify(acceptedDecision, null, 2) });
  if (task.status !== "done") await store.setTaskStatus(taskId, "done", actor);
  return { merged: true, reason: "accepted", pr: prNumber, taskId, gate, merge_sha: mergeSha };
}
