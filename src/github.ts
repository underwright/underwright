import { execSync } from "node:child_process";
import type { CreateTaskArgs, IStore, TaskStatus } from "./istore.js";
import {
  getAutoMergePolicy,
  getGithubLabelRule,
  getGithubSyncPolicy,
  labelsToTaskFields,
  loadPolicy,
  type Policy,
} from "./policy.js";
import { repoSlugOf, githubTaskId, githubPrimaryRepo } from "./github-ids.js";
import { reviewerMeetsTierFloor, tierOf } from "./dispatcher.js";
import { reviewedHeadSha, shaMatches } from "./review-sha.js";

export { reviewedHeadSha, shaMatches };

export { repoSlugOf, githubTaskId, githubPrimaryRepo };

// GitHub adapter v1: issue & PR sync + review gates via the `gh` CLI.
// Requires `gh` to be installed and authenticated — no token plumbing here.

export type GhRunner = (cmd: string, input?: string) => any;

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
  baseRefName?: string;
  mergedAt?: string | null;
  headRefOid?: string;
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
  const labelRule = getGithubLabelRule(repo, options.policy ?? loadPolicy());
  // --state all is capped newest-first, so on repos where open+closed exceed
  // the limit older opens never import (3586 issues on covasant/Aura vs cap
  // 1000 → ~500 open missed). Fetch opens (bounded at 2000) and recent closes
  // (bounded at 1000 — reconciliation only needs recent ones) separately.
  const fields = "number,title,body,url,state,labels";
  const issues = [
    ...(await runner(`issue list --repo ${repo} --state open --limit 2000 --json ${fields}`) as Issue[]),
    ...(await runner(`issue list --repo ${repo} --state closed --limit 1000 --json ${fields}`) as Issue[]),
  ];
  const out = { imported: 0, updated: [] as string[], closed_tasks: [] as string[], closed_issues: [] as number[], skipped: 0, migrated: [] as string[] };
  // gh-321: bare gh-N belongs to the primary repo; every other repo's issues
  // live under gh-<slug>-N. Resolved once per sync — never per issue.
  const primary = await githubPrimaryRepo(store, repo, options.policy ?? loadPolicy());

  for (const issue of issues) {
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
          await runner(`issue close ${issue.number} --repo ${repo} --comment "Completed via underwright evidence gate."`);
          out.closed_issues.push(issue.number);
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
    const task = await store.getTask(id);

    if (!task) {
      if (issue.state === "CLOSED") { out.skipped++; continue; }
      const mapped = labelsToTaskFields(issue.labels, labelRule);
      await store.createTask({
        id,
        title: `[#${issue.number}] ${issue.title}`,
        description: issue.body ?? "",
        spec_ref: issue.url,
        priority: mapped.priority ?? 2,
        ...(mapped.estimate ? { estimate: mapped.estimate } : {}),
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

    // Reconcile: issue closed → task done; task done → close issue.
    if (issue.state === "CLOSED" && task.status !== "done") {
      await store.setTaskStatus(id, "done", actor);
      out.closed_tasks.push(id);
    } else if (task.status === "done" && issue.state === "OPEN") {
      await runner(`issue close ${issue.number} --repo ${repo} --comment "Completed via underwright evidence gate."`);
      out.closed_issues.push(issue.number);
    }
  }
  return out;
}

/** Import and map PRs to tasks; link PRs with marker or branch references;
 *  report pr-link evidence when acceptance criteria require it;
 *  evaluate auto-merge when repo is opted in via policy. */
export async function syncPRs(
  store: IStore,
  repo: string,
  actor = "github-pr-sync",
  options: { runner?: GhRunner; policy?: Policy } = {}
) {
  const runner = options.runner ?? defaultGhRunner;
  const policy = options.policy ?? loadPolicy();
  const amPolicy = getAutoMergePolicy(repo, policy);
  const prs = (await runner(
    `pr list --repo ${repo} --state all --limit 1000 --json number,title,body,url,state,labels,headRefName,baseRefName,mergedAt,headRefOid`
  )) as PullRequest[];

  const out = {
    imported: 0,
    linked: [] as { taskId: string; pr: number }[],
    closed_tasks: [] as string[],
    merged: [] as { taskId: string; pr: number }[],
    conflicts: [] as { taskId: string; pr: number }[],
    duplicates: [] as { taskId: string; prs: number[]; flagged: boolean }[],
    reviews_requested: [] as { taskId: string; pr: number; review_id: string; reason: string }[],
    skipped: 0,
  };
  // gh-545: open PRs grouped by the task they map to — >1 is a duplicate.
  const openByTask = new Map<string, PullRequest[]>();

  for (const pr of prs) {
    const bodyMarker = pr.body?.match(/uw:([\w-]+)/)?.[1];
    const branchMarker = pr.headRefName?.match(/(?:feat\/|fix\/)?((?:task-[a-f0-9]+|gh-\d+))/)?.[1];
    const marker = bodyMarker ?? branchMarker;

    if (marker) {
      const task = await store.getTask(marker);
      if (task) {
        if (task.spec_ref !== pr.url) {
          await store.linkTask(marker, pr.url);
        }
        if (task.ac_ids && (task.ac_ids as string[]).includes("pr-link")) {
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
              output: `Linked to PR ${pr.url}`,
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

        if ((pr.state === "MERGED" || pr.state === "CLOSED") && task.status !== "done") {
          await store.setTaskStatus(marker, "done", actor);
          out.closed_tasks.push(marker);
        } else if (pr.state === "OPEN" && amPolicy.enabled) {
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
        }
        continue;
      }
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
    if ((pr.state === "MERGED" || pr.state === "CLOSED") && task.status !== "done") {
      await store.setTaskStatus(id, "done", actor);
      out.closed_tasks.push(id);
    } else if (pr.state === "OPEN" && amPolicy.enabled) {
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
    } else {
      out.skipped++;
    }
  }

  const mergedNow = new Set(out.merged.map((m) => m.pr));
  for (const [taskId, all] of openByTask) {
    const group = all.filter((p) => !mergedNow.has(p.number));
    if (group.length < 2) continue;
    const res = await flagDuplicatePRs(store, taskId, group, actor);
    out.duplicates.push({ taskId, prs: res.prs, flagged: res.flagged });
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

/** Directly link a task to a PR URL or number, reporting pr-link evidence if required. */
export async function linkPR(
  store: IStore,
  taskId: string,
  prNumberOrUrl: number | string,
  repo?: string,
  options: { actor?: string; runner?: GhRunner } = {}
) {
  const actor = options.actor ?? "github-adapter";
  const prUrl =
    typeof prNumberOrUrl === "number" || /^\d+$/.test(String(prNumberOrUrl))
      ? `https://github.com/${repo}/pull/${prNumberOrUrl}`
      : String(prNumberOrUrl);

  const task = await store.getTask(taskId);
  if (!task) return { error: `task ${taskId} not found` };

  await store.linkTask(taskId, prUrl);

  if (task.ac_ids && (task.ac_ids as string[]).includes("pr-link")) {
    await store.reportEvidence({
      task_id: taskId,
      agent_id: actor,
      kind: "ci_check",
      command: `linkPR ${taskId} -> ${prUrl}`,
      exit_code: 0,
      output: `Linked task ${taskId} to ${prUrl}`,
      ac_ids: ["pr-link"],
    });
  }

  return { linked: taskId, url: prUrl };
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
}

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

const NON_AUTHORS = new Set(["github-adapter", "github-pr-sync", "github-sync", "automerge-bot", "human", "cli", "rubric"]);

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

/** Evaluate PR gate and independent review evidence for a task's linked PR;
 *  when opted-in per repo via policy and both pass, merge via `gh pr merge`.
 *  On merge conflict, comment on the PR, notify task watchers, and leave to agent. */
export async function autoMergePR(
  store: IStore,
  repo: string,
  taskId: string,
  options: {
    actor?: string;
    runner?: GhRunner;
    policy?: Policy;
    prNumber?: number | string;
    /** PR head commit; fetched via `gh pr view --json headRefOid` when omitted. */
    headSha?: string | null;
    mergeable?: string;
    mergeStateStatus?: string;
  } = {}
): Promise<AutoMergeResult> {
  const actor = options.actor ?? "automerge-bot";
  const runner = options.runner ?? defaultGhRunner;
  const policy = options.policy ?? loadPolicy();
  const amPolicy = getAutoMergePolicy(repo, policy);

  if (!amPolicy.enabled) {
    return { merged: false, skipped: true, reason: "policy_disabled", taskId };
  }

  const task = await store.getTask(taskId);
  if (!task) {
    return { merged: false, reason: "task_not_found", taskId, error: `task ${taskId} not found` };
  }

  const m = options.prNumber
    ? [String(options.prNumber), String(options.prNumber)]
    : String(task.spec_ref ?? "").match(/\/pull\/(\d+)/);
  if (!m) {
    return {
      merged: false,
      reason: "no_pr_linked",
      taskId,
      error: `task ${taskId} has no linked pull request`,
    };
  }
  const prNumber = Number(m[1]);

  const gate = await checkPRGate(store, repo, taskId, { actor, runner });
  if (!gate.ok) {
    return { merged: false, reason: "checks_not_green", pr: prNumber, taskId, gate };
  }

  let headSha = options.headSha ?? null;
  if (!headSha) {
    try {
      const view = await runner(`pr view ${prNumber} --repo ${repo} --json headRefOid`);
      headSha = typeof view?.headRefOid === "string" ? view.headRefOid : null;
    } catch {
      headSha = null;
    }
  }

  const verdict = await evaluateReviewGate(store, task, headSha, actor);
  const authorAgent = verdict.author;
  if (!verdict.ok) {
    if (REVIEW_RESPAWN_REASONS.has(verdict.reason ?? "")) {
      await ensureFreshReview(store, taskId, {
        actor,
        headSha,
        prNumber,
        prUrl: `https://github.com/${repo}/pull/${prNumber}`,
        reason: verdict.reason!,
      });
    }
    return { merged: false, reason: verdict.reason, pr: prNumber, taskId, gate, head_sha: headSha };
  }
  const independentReview = verdict.review!;

  const handleConflict = async (errMsg: string): Promise<AutoMergeResult> => {
    const comment = `Auto-merge aborted for PR #${prNumber} (task \`${taskId}\`): merge conflict detected (${errMsg}). Leaving to assigned agent to resolve.`;
    await runner(`pr comment ${prNumber} --repo ${repo} --body-file -`, comment);
    await store.notifyWatchers(
      taskId,
      `task ${taskId}: PR #${prNumber} (${repo}) auto-merge failed due to merge conflict — left to agent`
    );
    await store.log("task", taskId, "automerge_conflict", actor, {
      repo,
      pr: prNumber,
      task_id: taskId,
      author: authorAgent,
      reviewer: independentReview.agent_id,
      error: errMsg,
    });
    return {
      merged: false,
      conflict: true,
      reason: "merge_conflict",
      pr: prNumber,
      taskId,
      gate,
      error: errMsg,
    };
  };

  if (options.mergeable === "CONFLICTING" || options.mergeStateStatus === "DIRTY") {
    return handleConflict("PR is CONFLICTING / DIRTY");
  }

  const mergeCmd = `pr merge ${prNumber} --repo ${repo} --${amPolicy.method}${
    amPolicy.delete_branch ? " --delete-branch" : ""
  }`;
  try {
    await runner(mergeCmd);
  } catch (err: any) {
    return handleConflict(err?.message ?? String(err));
  }

  await store.log("task", taskId, "automerge", actor, {
    repo,
    pr: prNumber,
    task_id: taskId,
    method: amPolicy.method,
    merged_by: actor,
    reviewer: independentReview.agent_id,
    reviewer_tier: tierOf(independentReview.agent_id),
    author: authorAgent,
    author_tier: authorAgent ? tierOf(authorAgent) : null,
    head_sha: headSha,
  });

  if (task.ac_ids && (task.ac_ids as string[]).includes("automerge")) {
    await store.reportEvidence({
      task_id: taskId,
      agent_id: actor,
      kind: "ci_check",
      command: `gh ${mergeCmd}`,
      exit_code: 0,
      output: `Auto-merged PR #${prNumber} (${repo}) after green checks and independent review by ${independentReview.agent_id}`,
      ac_ids: ["automerge"],
    });
  }

  if (task.status !== "done") {
    await store.setTaskStatus(taskId, "done", actor);
  }

  return { merged: true, pr: prNumber, taskId, gate };
}
