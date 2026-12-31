/** gh-802: lease_lost retry, branch/heartbeat snapshot, and rate-health helpers.
 *  Pure/shared module consumed by SqliteStore, PgStore, node-run, fleet-status,
 *  and scripts/validate/velocity-impediments.mjs — zero engine-specific SQL. */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseUwResult } from "./node-hooks.js";

/** Rolling 7d ceiling on lease_lost share of finished node jobs (gh-802). */
export const LEASE_LOST_MAX_SHARE = 0.02;

/** Per-node 24h lease_lost count above which fleet_status raises a named
 *  health blocker (`excessive_lease_loss`, #799 DoR input). */
export const LEASE_LOST_DAILY_BLOCKER_THRESHOLD = 5;

/** Default bounded drain wait when a node daemon receives SIGTERM. */
export const DEFAULT_DAEMON_DRAIN_MS = 15_000;

export const isLeaseLostOutcome = (reason: string | null | undefined): boolean =>
  typeof reason === "string" && reason.startsWith("lease_lost");

/** gh-802: decide whether a lease_lost node job should requeue. launch-agent
 *  defaults to requeue (up to 3 attempts, zero strike) when node_retry is
 *  unconfigured; explicit node_retry policies govern all kinds. */
export function shouldRequeueLeaseLost(
  kind: string | undefined,
  retryDepth: number,
  retry: { kinds: string[]; max_attempts: number },
): boolean {
  if (!kind) return false;
  if (kind === "launch-agent" && retry.max_attempts === 0 && retry.kinds.length === 0) {
    return retryDepth + 1 < 3;
  }
  return retry.max_attempts > 1 && retry.kinds.includes(kind) && retryDepth + 1 < retry.max_attempts;
}

/** Expected worktree branch name for a task — matches prepareLaunchDir. */
export function expectedTaskBranch(taskId: string | null | undefined): string | null {
  if (!taskId) return null;
  return `uw/${taskId}`.replace(/[^\w/-]/g, "-");
}

export interface BranchStateSnapshot {
  name: string | null;
  state: "present" | "missing" | "unverified" | "none";
  head?: string | null;
  dirty?: boolean | null;
  commits?: number | null;
}

export interface HeartbeatSnapshot {
  at: string;
  branch?: BranchStateSnapshot;
  output?: string;
}

const HEARTBEAT_MARKER_RE = /^\[uw-heartbeat\s+([^\]]+)\]\n?/;

/** Format a compact heartbeat/renew snapshot stored in jobs.result while a job
 *  runs so even a hard SIGKILL leaves last heartbeat time, branch state, and
 *  output tail durable on the job row. */
export function formatHeartbeatSnapshot(input: {
  at: string;
  branch?: BranchStateSnapshot;
  output?: string;
  maxBytes?: number;
}): string {
  const fields: string[] = [`at=${input.at}`];
  if (input.branch?.name) {
    fields.push(`branch=${input.branch.name}`);
    fields.push(`state=${input.branch.state}`);
    if (input.branch.head) fields.push(`head=${input.branch.head}`);
    if (typeof input.branch.dirty === "boolean") fields.push(`dirty=${input.branch.dirty ? "1" : "0"}`);
    if (typeof input.branch.commits === "number" && Number.isFinite(input.branch.commits)) {
      fields.push(`commits=${Math.max(0, Math.floor(input.branch.commits))}`);
    }
  }
  const header = `[uw-heartbeat ${fields.join(" ")}]`;
  const body = (input.output ?? "").trim();
  const limit = input.maxBytes ?? 60_000;
  if (!body) return header;
  const budget = Math.max(0, limit - header.length - 1);
  return `${header}\n${body.slice(-budget)}`;
}

/** Parse a leading `[uw-heartbeat ...]` header written by formatHeartbeatSnapshot. */
export function parseHeartbeatSnapshot(result: string | null | undefined): HeartbeatSnapshot | null {
  if (!result) return null;
  const m = result.match(HEARTBEAT_MARKER_RE);
  if (!m) return null;
  const pairs: Record<string, string> = {};
  for (const token of m[1].split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) pairs[token.slice(0, eq)] = token.slice(eq + 1);
  }
  if (!pairs.at) return null;
  const branch: BranchStateSnapshot | undefined = pairs.branch ? {
    name: pairs.branch,
    state: (pairs.state === "present" || pairs.state === "missing" || pairs.state === "unverified" || pairs.state === "none")
      ? pairs.state : "unverified",
    ...(pairs.head ? { head: pairs.head } : {}),
    ...(pairs.dirty !== undefined ? { dirty: pairs.dirty === "1" } : {}),
    ...(pairs.commits !== undefined && Number.isFinite(Number(pairs.commits)) ? { commits: Number(pairs.commits) } : {}),
  } : undefined;
  const output = result.slice(m[0].length).trim();
  return { at: pairs.at, ...(branch ? { branch } : {}), ...(output ? { output } : {}) };
}

/** Strip a leading heartbeat marker so raw output tails stay readable. */
export function stripHeartbeatMarker(result: string | null | undefined): string {
  if (!result) return "";
  return result.replace(HEARTBEAT_MARKER_RE, "").trim();
}

/** Best-effort daemon-side git probe for a job's worktree or workspace branch.
 *  Never throws: returns `unverified` if git is unavailable or the workspace is
 *  not a git repo. */
export function probeWorktreeBranchState(
  workspaceRoot: string | undefined,
  jobId: string | undefined,
  taskId: string | null | undefined,
): BranchStateSnapshot {
  const branch = expectedTaskBranch(taskId);
  if (!branch) return { name: null, state: "none" };
  if (!workspaceRoot || !existsSync(workspaceRoot)) return { name: branch, state: "unverified" };
  const git = (cwd: string, args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 3_000 }).trim();
  const jobKey = jobId ? jobId.replace(/[^a-zA-Z0-9_-]/g, "-") : "";
  const wtDir = jobKey ? join(workspaceRoot, ".uw", "wt", jobKey) : "";
  const probeDir = wtDir && existsSync(wtDir) ? wtDir : workspaceRoot;
  try {
    let head: string | null = null;
    try {
      head = git(probeDir, ["rev-parse", "--short", `refs/heads/${branch}`]);
    } catch {
      // Branch ref may not exist yet if the job died before worktree setup.
      try {
        git(workspaceRoot, ["rev-parse", "--git-dir"]);
        return { name: branch, state: "missing" };
      } catch {
        return { name: branch, state: "unverified" };
      }
    }
    let dirty: boolean | null = null;
    if (wtDir && existsSync(wtDir)) {
      try { dirty = git(wtDir, ["status", "--porcelain"]).length > 0; } catch { dirty = null; }
    }
    let commits: number | null = null;
    try {
      const base = git(workspaceRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
      const count = Number(git(workspaceRoot, ["rev-list", "--count", `${base}..refs/heads/${branch}`]));
      if (Number.isFinite(count)) commits = count;
    } catch { /* base unknown */ }
    return { name: branch, state: "present", head, dirty, commits };
  } catch {
    return { name: branch, state: "unverified" };
  }
}

export interface LeaseLostReportInput {
  jobId: string;
  taskId?: string | null;
  nodeId?: string | null;
  nodeName?: string | null;
  lastHeartbeatAt?: string | null;
  leaseExpiredAt?: string | null;
  existingResult?: string | null;
  branch?: BranchStateSnapshot | null;
  successorJobId?: string | null;
  evidenceCount?: number;
  ledgerLast?: { status: string; summary: string; created_at?: string } | null;
  source?: "sweeper" | "daemon_shutdown";
}

export interface LeaseLostReport {
  outcomeReason: "lease_lost/requeued" | "lease_lost/outcome_unknown";
  result: string;
  metadata: Record<string, unknown>;
}

/** Build the non-empty result text and structured metadata persisted on a
 *  lease_lost job row. Always names the last heartbeat time and branch state
 *  so retries and humans can resume rather than cold-restart. */
export function buildLeaseLostReport(input: LeaseLostReportInput): LeaseLostReport {
  const parsedSnap = parseHeartbeatSnapshot(input.existingResult);
  const uw = parseUwResult(input.existingResult ?? "");
  const lastHeartbeatAt = parsedSnap?.at ?? input.lastHeartbeatAt ?? null;
  const expected = expectedTaskBranch(input.taskId);
  let branch: BranchStateSnapshot = input.branch ?? parsedSnap?.branch ?? (
    uw?.branch
      ? { name: uw.branch, state: "present", ...(uw.head ? { head: uw.head } : {}) }
      : expected
        ? { name: expected, state: "unverified" }
        : { name: null, state: "none" }
  );
  if (!branch.head && uw?.head) branch = { ...branch, head: uw.head };

  const outcomeReason: LeaseLostReport["outcomeReason"] = input.successorJobId
    ? "lease_lost/requeued"
    : "lease_lost/outcome_unknown";
  const disposition = input.successorJobId ? "requeue_no_strike" : "outcome_unknown_no_strike";
  const sourceLabel = input.source === "daemon_shutdown" ? "daemon shutdown drain timeout" : "lease expired";

  const branchParts: string[] = [];
  if (branch.name) {
    const attrs: string[] = [branch.state];
    if (branch.head) attrs.push(`head=${branch.head}`);
    if (typeof branch.commits === "number") attrs.push(`commits=${branch.commits}`);
    if (typeof branch.dirty === "boolean") attrs.push(`dirty=${branch.dirty ? "yes" : "no"}`);
    branchParts.push(`${branch.name} (${attrs.join(", ")})`);
  } else {
    branchParts.push("none (no task branch)");
  }

  const lines: string[] = [
    `lease_lost: ${sourceLabel} (${input.successorJobId ? `requeued -> ${input.successorJobId}, no strike` : "outcome_unknown, no strike"})`,
    `node: ${input.nodeName ?? input.nodeId ?? "unknown"} | last_heartbeat: ${lastHeartbeatAt ?? "unknown"}${input.leaseExpiredAt ? ` | lease_expired: ${input.leaseExpiredAt}` : ""}`,
    `branch: ${branchParts.join(" ")}` +
      (typeof input.evidenceCount === "number" ? ` | evidence: ${input.evidenceCount}` : "") +
      (input.ledgerLast ? ` | ledger: ${input.ledgerLast.status} "${input.ledgerLast.summary.slice(0, 120)}"` : ""),
  ];
  if (uw?.pr) lines.push(`pr: ${uw.pr}`);
  if (branch.name && input.successorJobId) {
    lines.push(`resume: retry job ${input.successorJobId} should resume branch ${branch.name} rather than starting cold`);
  }

  const rawTail = stripHeartbeatMarker(input.existingResult);
  if (rawTail) {
    lines.push("--- last heartbeat output ---", rawTail.slice(-4000));
  }

  const metadata: Record<string, unknown> = {
    outcome_reason: outcomeReason,
    retry_disposition: disposition,
    source: input.source ?? "sweeper",
    last_heartbeat_at: lastHeartbeatAt,
    ...(input.leaseExpiredAt ? { lease_expired_at: input.leaseExpiredAt } : {}),
    ...(input.successorJobId ? { successor_job_id: input.successorJobId } : {}),
    branch: {
      name: branch.name,
      state: branch.state,
      ...(branch.head ? { head: branch.head } : {}),
      ...(typeof branch.dirty === "boolean" ? { dirty: branch.dirty } : {}),
      ...(typeof branch.commits === "number" ? { commits: branch.commits } : {}),
    },
    ...(typeof input.evidenceCount === "number" ? { evidence_count: input.evidenceCount } : {}),
    ...(input.ledgerLast ? { ledger_last: { status: input.ledgerLast.status, summary: input.ledgerLast.summary.slice(0, 160) } } : {}),
    ...(uw?.pr ? { pr: uw.pr } : {}),
  };

  return {
    outcomeReason,
    result: lines.join("\n"),
    metadata,
  };
}

const LEASE_LOST_RESUME_TAG = "RESUMING AFTER LEASE_LOST";

/** Enrich a requeued launch-agent node_spec prompt with a compact resume hint
 *  pointing at the prior attempt's branch and last heartbeat, staying inside
 *  nodeSpecSchema's 8192-byte payload ceiling. */
export function withLeaseLostResumeSpec(
  nodeSpecRaw: unknown,
  info: { priorJobId: string; lastHeartbeatAt?: string | null; branch?: BranchStateSnapshot | null; pr?: string | null },
): string {
  let spec: any;
  try {
    spec = typeof nodeSpecRaw === "string" ? JSON.parse(nodeSpecRaw || "{}") : structuredClone(nodeSpecRaw ?? {});
  } catch {
    return typeof nodeSpecRaw === "string" ? nodeSpecRaw : JSON.stringify(nodeSpecRaw ?? {});
  }
  if (spec?.kind !== "launch-agent" || typeof spec?.payload?.prompt !== "string") {
    return JSON.stringify(spec);
  }
  // Replace any prior lease_lost resume suffix so multi-retry chains stay bounded.
  const basePrompt = spec.payload.prompt.replace(new RegExp(`\\s*${LEASE_LOST_RESUME_TAG}[\\s\\S]*$`), "");
  const branchText = info.branch?.name
    ? `${info.branch.name} (${info.branch.state}${info.branch.head ? `, head=${info.branch.head}` : ""})`
    : "unknown";
  const note = ` ${LEASE_LOST_RESUME_TAG} (prior job ${info.priorJobId}, last_heartbeat=${info.lastHeartbeatAt ?? "unknown"}, branch=${branchText}${info.pr ? `, pr=${info.pr}` : ""}): inspect existing commits and git status on the branch before editing so you resume rather than restart cold.`;
  const nextPayload = { ...spec.payload, prompt: basePrompt + note };
  if (JSON.stringify(nextPayload).length <= 8000) {
    spec = { ...spec, payload: nextPayload };
  }
  return JSON.stringify(spec);
}

export interface NodeLeaseLossStats {
  lost_24h: number;
  finished_24h: number;
  rate_24h: number;
  lost_7d: number;
  finished_7d: number;
  rate_7d: number;
  threshold_24h: number;
  exceeded: boolean;
}

const DAY_MS = 86_400_000;

function parseJobTs(v: unknown): number {
  if (v == null) return NaN;
  if (v instanceof Date) return v.getTime();
  const s = String(v);
  return Date.parse(s.includes("T") ? s : `${s.replace(" ", "T")}Z`);
}

/** Per-node 24h and 7d lease_lost counts and rates for fleet_status. */
export function computeNodeLeaseLoss(
  rows: Array<{ target_node_id?: unknown; outcome_reason?: unknown; finished_at?: unknown }>,
  nodeId: string,
  now = Date.now(),
  threshold24h = LEASE_LOST_DAILY_BLOCKER_THRESHOLD,
): NodeLeaseLossStats {
  let lost24h = 0, finished24h = 0, lost7d = 0, finished7d = 0;
  for (const r of rows) {
    if (String(r.target_node_id ?? "") !== nodeId) continue;
    const ts = parseJobTs(r.finished_at);
    if (!Number.isFinite(ts)) continue;
    const age = now - ts;
    if (age < 0 || age > 7 * DAY_MS) continue;
    const lost = isLeaseLostOutcome(r.outcome_reason == null ? null : String(r.outcome_reason));
    finished7d++;
    if (lost) lost7d++;
    if (age <= DAY_MS) {
      finished24h++;
      if (lost) lost24h++;
    }
  }
  return {
    lost_24h: lost24h,
    finished_24h: finished24h,
    rate_24h: finished24h > 0 ? Math.round((lost24h / finished24h) * 10_000) / 10_000 : 0,
    lost_7d: lost7d,
    finished_7d: finished7d,
    rate_7d: finished7d > 0 ? Math.round((lost7d / finished7d) * 10_000) / 10_000 : 0,
    threshold_24h: threshold24h,
    exceeded: lost24h > threshold24h,
  };
}

export interface LeaseLostWindowSummary {
  finished: number;
  failed: number;
  lease_lost: number;
  lease_lost_share: number;
  empty_result_failed: number;
  by_node: Array<{ node_id: string; lease_lost: number; finished: number; share: number }>;
  share_ok: boolean;
  empty_ok: boolean;
}

/** Rolling-window lease_lost + empty-result failure evaluator used by
 *  scripts/validate/velocity-impediments.mjs and tests. */
export function evaluateLeaseLostWindow(
  rows: Array<{ status?: unknown; outcome_reason?: unknown; result?: unknown; target_node_id?: unknown }>,
  maxShare = LEASE_LOST_MAX_SHARE,
): LeaseLostWindowSummary {
  let finished = 0;
  let failed = 0;
  let leaseLost = 0;
  let emptyFailed = 0;
  const byNodeMap = new Map<string, { lease_lost: number; finished: number }>();

  for (const r of rows) {
    const status = String(r.status ?? "");
    if (status !== "done" && status !== "failed") continue;
    finished++;
    const nodeId = String(r.target_node_id ?? "unknown");
    const entry = byNodeMap.get(nodeId) ?? { lease_lost: 0, finished: 0 };
    entry.finished++;
    if (status === "failed") {
      failed++;
      if (isLeaseLostOutcome(r.outcome_reason == null ? null : String(r.outcome_reason))) {
        leaseLost++;
        entry.lease_lost++;
      }
      if (String(r.result ?? "").trim().length === 0) emptyFailed++;
    }
    byNodeMap.set(nodeId, entry);
  }

  const share = finished > 0 ? leaseLost / finished : 0;
  const by_node = [...byNodeMap.entries()]
    .filter(([, v]) => v.lease_lost > 0)
    .map(([node_id, v]) => ({
      node_id,
      lease_lost: v.lease_lost,
      finished: v.finished,
      share: v.finished > 0 ? v.lease_lost / v.finished : 0,
    }))
    .sort((a, b) => b.lease_lost - a.lease_lost || a.node_id.localeCompare(b.node_id));

  return {
    finished,
    failed,
    lease_lost: leaseLost,
    lease_lost_share: share,
    empty_result_failed: emptyFailed,
    by_node,
    share_ok: finished === 0 || share < maxShare,
    empty_ok: emptyFailed === 0,
  };
}
