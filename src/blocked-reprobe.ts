/** gh-796: transient auto-blocks are a parking lot with an exit.
 *
 *  Three consecutive dispatch failures park a task (`dispatch-fail-ceiling`).
 *  Timeout, quota, lease-loss, and harness failures are environmental — once
 *  the cause clears (budget above the ceiling that killed the job, quota
 *  window reset, harness no longer quarantined) the lease sweeper reopens the
 *  task. needs-human and spec-gap artifacts stay parked. Genuine work
 *  failures (`work_failed`, `exit_nonzero`) stay parked too.
 *
 *  Decision logic is pure. Both stores load the same snapshot and apply the
 *  same plan, so SQLite and Postgres cannot drift.
 */

import type { BlockedFlow, BlockedStock, TransientReprobeResult } from "./istore.js";
import { launchTimeoutSeconds } from "./policy.js";

/** Audit actor for automatic reopens and probe notes. */
export const TRANSIENT_REPROBE_ACTOR = "transient-reprobe";

/** Historical node-executor default (node-executors DEFAULT_JOB_TIMEOUT_MS).
 *  A timeout job with no recorded timeout_ms was killed at this ceiling. */
export const HISTORICAL_TIMEOUT_CEILING_MS = 600_000;

/** First look 15m after the block, then 1h, 4h, and daily. */
export const REPROBE_BACKOFF_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000] as const;

/** Cap writes per sweep so a backlog drains over ticks instead of one stampede. */
export const REPROBE_BATCH = 25;

const AUTO_BLOCK = /Auto-blocked after (\d+) consecutive dispatch failures \(last: ([^,]+), job ([^)]+)\)/;
const NEEDS_HUMAN = /needs-human|needs-stronger-model|human required|requires a human/i;
const SPEC_GAP = /spec[- ]gap|missing spec|no acceptance criteria|acceptance criteria (?:are |is )?missing|unspecified acceptance/i;

export type TransientCause = "timeout" | "quota" | "lease_lost" | "harness";
export type BlockClass = "transient" | "needs_human" | "spec_gap" | "work" | "other";

export interface BlockArtifactRow {
  task_id: string;
  task_title?: string | null;
  estimate?: string | null;
  artifact_title?: string | null;
  content?: string | null;
  blocked_at?: unknown;
}

export interface ClassifiedBlock {
  taskId: string;
  title: string;
  estimate: string | null;
  klass: BlockClass;
  cause: TransientCause | null;
  outcome: string | null;
  jobId: string | null;
  parkedSinceMs: number;
}

export function autoBlockContent(limit: number, lastOutcome: string | null, lastJobId: string): string {
  return `Auto-blocked after ${limit} consecutive dispatch failures (last: ${lastOutcome}, job ${lastJobId}). Reopen with reopen_task once the failure mode is fixed. Transient causes are re-probed automatically.`;
}

export function parseAutoBlock(content: string | null | undefined): { outcome: string; jobId: string } | null {
  const m = AUTO_BLOCK.exec(content ?? "");
  if (!m) return null;
  return { outcome: m[2].trim(), jobId: m[3].trim() };
}

export function parseTimeMs(raw: unknown): number | null {
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : null;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? `${s.replace(" ", "T")}Z` : s;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function transientCauseOf(outcome: string | null | undefined): TransientCause | null {
  const o = (outcome ?? "").trim().toLowerCase();
  if (!o) return null;
  if (o === "timeout" || o === "aborted" || o.startsWith("timeout")) return "timeout";
  if (o === "quota_exhausted" || o === "quota" || o === "rate_limit" || o === "billing" || o.includes("quota")) return "quota";
  if (o.startsWith("lease_lost")) return "lease_lost";
  if (o === "env_broken" || o === "auth" || o === "permission_refused" || o === "spawn_error" || o === "policy_denied" || o.startsWith("hook_")) return "harness";
  return null;
}

function textOf(row: BlockArtifactRow): string {
  return `${row.artifact_title ?? ""}\n${row.content ?? ""}`;
}

/** Classify one blocked task from every blocked artifact it carries.
 *  needs-human and spec-gap win over an auto-block on the same task. */
export function classifyBlockedTask(rows: BlockArtifactRow[], now: number): ClassifiedBlock | null {
  if (!rows.length) return null;
  const taskId = String(rows[0].task_id);
  const title = String(rows[0].task_title ?? "");
  const estimate = rows[0].estimate == null || rows[0].estimate === "" ? null : String(rows[0].estimate);
  const times = rows.map(r => parseTimeMs(r.blocked_at)).filter((ms): ms is number => ms != null);
  const parkedSinceMs = times.length ? Math.min(...times) : now;
  const human = rows.some(r => NEEDS_HUMAN.test(textOf(r)));
  if (human) return { taskId, title, estimate, klass: "needs_human", cause: null, outcome: null, jobId: null, parkedSinceMs };
  const gap = rows.some(r => SPEC_GAP.test(textOf(r)));
  if (gap) return { taskId, title, estimate, klass: "spec_gap", cause: null, outcome: null, jobId: null, parkedSinceMs };
  const parsed = rows
    .map(r => ({ row: r, parsed: parseAutoBlock(r.content), at: parseTimeMs(r.blocked_at) ?? 0 }))
    .filter(x => x.parsed)
    .sort((a, b) => b.at - a.at);
  const latest = parsed[0];
  if (!latest?.parsed) return { taskId, title, estimate, klass: "other", cause: null, outcome: null, jobId: null, parkedSinceMs };
  const cause = transientCauseOf(latest.parsed.outcome);
  if (!cause) {
    return { taskId, title, estimate, klass: "work", cause: null, outcome: latest.parsed.outcome, jobId: latest.parsed.jobId, parkedSinceMs };
  }
  return { taskId, title, estimate, klass: "transient", cause, outcome: latest.parsed.outcome, jobId: latest.parsed.jobId, parkedSinceMs };
}

export function reprobeDue(parkedSinceMs: number, attempts: number, lastProbeMs: number | null, now: number): boolean {
  if (!Number.isFinite(parkedSinceMs)) return false;
  const n = Math.max(0, attempts);
  const idx = Math.min(n, REPROBE_BACKOFF_MS.length - 1);
  const base = n === 0 || lastProbeMs == null ? parkedSinceMs : lastProbeMs;
  return now >= base + REPROBE_BACKOFF_MS[idx];
}

export interface CauseContext {
  now: number;
  budgetSeconds: number;
  /** Ceiling that killed the job, when the job row recorded timeout_ms. */
  killedTimeoutMs: number | null;
  /** A done job for this agent finished after the block. */
  harnessHealthy: boolean;
  /** Matching provider_quota row is still exhausted (reset in the future or unknown). */
  quotaExhausted: boolean;
  /** Matching harness_health row is still broken (retry in the future or unknown). */
  harnessBroken: boolean;
}

export function causeCleared(cause: TransientCause, ctx: CauseContext): { cleared: boolean; why: string } {
  if (cause === "timeout") {
    const killed = ctx.killedTimeoutMs ?? HISTORICAL_TIMEOUT_CEILING_MS;
    const budgetMs = ctx.budgetSeconds * 1000;
    if (budgetMs > killed) {
      return { cleared: true, why: `dispatch budget ${ctx.budgetSeconds}s exceeds the ${Math.round(killed / 1000)}s ceiling that killed the job` };
    }
    if (ctx.harnessHealthy) return { cleared: true, why: "harness completed work after the block" };
    return { cleared: false, why: `timeout ceiling ${Math.round(killed / 1000)}s still covers the ${ctx.budgetSeconds}s budget and the harness has not completed since` };
  }
  if (cause === "quota") {
    if (!ctx.quotaExhausted) return { cleared: true, why: "quota window reset (provider not exhausted)" };
    return { cleared: false, why: "quota still exhausted" };
  }
  if (ctx.harnessBroken) return { cleared: false, why: "harness still quarantined" };
  if (cause === "lease_lost") return { cleared: true, why: "lease-loss window passed and harness is not quarantined" };
  if (ctx.harnessHealthy) return { cleared: true, why: "harness healthy again" };
  // No quarantine row and no proof of a later success: the breakage was
  // node-local and the health table has already dropped it (retry elapsed
  // or a success deleted the row). That is the clear signal.
  return { cleared: true, why: "harness is not quarantined" };
}

export interface JobSignal {
  id: string;
  agent_id: string | null;
  result_metadata: unknown;
  node_spec: unknown;
  agent_spec: unknown;
}

export interface QuotaSignal { provider: string; state: string; resets_at: unknown }
export interface BrokenSignal { harness: string; state?: string | null; retry_at: unknown }

export interface ReprobeSnapshot {
  now: number;
  artifacts: BlockArtifactRow[];
  attempts: Map<string, { n: number; lastAtMs: number | null }>;
  jobs: Map<string, JobSignal>;
  lastDoneMsByAgent: Map<string, number>;
  quota: QuotaSignal[];
  broken: BrokenSignal[];
  budgetSeconds: (estimate: string | null) => number;
}

export interface ReprobePlan {
  reopen: { taskId: string; cause: TransientCause; reason: string }[];
  hold: { taskId: string; cause: TransientCause; reason: string }[];
  skipped: number;
}

function harnessOf(job: JobSignal | undefined): string | null {
  if (!job) return null;
  const spec = asObject(job.node_spec) ?? asObject(job.agent_spec);
  const payload = spec ? asObject(spec.payload) : null;
  const named = payload?.harness ?? spec?.harness;
  if (typeof named === "string" && named) return named;
  const agent = job.agent_id ?? "";
  const at = agent.indexOf("@");
  if (at > 0) return agent.slice(0, at);
  return null;
}

function asObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function killedTimeoutMs(job: JobSignal | undefined): number | null {
  const meta = asObject(job?.result_metadata);
  const n = Number(meta?.timeout_ms);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function quotaStillExhausted(rows: QuotaSignal[], harness: string | null, now: number): boolean {
  if (!harness) return false;
  for (const r of rows) {
    if (r.state !== "exhausted") continue;
    const p = String(r.provider ?? "");
    if (p !== harness && !p.startsWith(`${harness}:`)) continue;
    const reset = parseTimeMs(r.resets_at);
    if (reset == null || reset > now) return true;
  }
  return false;
}

function harnessStillBroken(rows: BrokenSignal[], harness: string | null, now: number): boolean {
  if (!harness) return false;
  for (const r of rows) {
    if (r.harness !== harness) continue;
    if (r.state && r.state !== "broken") continue;
    const retry = parseTimeMs(r.retry_at);
    if (retry == null || retry > now) return true;
  }
  return false;
}

export function planTransientReprobe(snap: ReprobeSnapshot): ReprobePlan {
  const groups = new Map<string, BlockArtifactRow[]>();
  for (const row of snap.artifacts) {
    if (!row?.task_id) continue;
    const id = String(row.task_id);
    const list = groups.get(id);
    if (list) list.push(row);
    else groups.set(id, [row]);
  }
  const transient: ClassifiedBlock[] = [];
  let skipped = 0;
  for (const rows of groups.values()) {
    const c = classifyBlockedTask(rows, snap.now);
    if (!c || c.klass !== "transient" || !c.cause) { skipped++; continue; }
    transient.push(c);
  }
  transient.sort((a, b) => a.parkedSinceMs - b.parkedSinceMs || a.taskId.localeCompare(b.taskId));
  const reopen: ReprobePlan["reopen"] = [];
  const hold: ReprobePlan["hold"] = [];
  for (const task of transient) {
    const attempt = snap.attempts.get(task.taskId);
    const due = reprobeDue(task.parkedSinceMs, attempt?.n ?? 0, attempt?.lastAtMs ?? null, snap.now);
    if (!due) { skipped++; continue; }
    const job = task.jobId ? snap.jobs.get(task.jobId) : undefined;
    const harness = harnessOf(job);
    const agent = job?.agent_id ?? null;
    const lastDone = agent ? snap.lastDoneMsByAgent.get(agent) ?? null : null;
    const decision = causeCleared(task.cause!, {
      now: snap.now,
      budgetSeconds: snap.budgetSeconds(task.estimate),
      killedTimeoutMs: killedTimeoutMs(job),
      harnessHealthy: lastDone != null && lastDone > task.parkedSinceMs,
      quotaExhausted: quotaStillExhausted(snap.quota, harness, snap.now),
      harnessBroken: harnessStillBroken(snap.broken, harness, snap.now),
    });
    const reason = `transient ${task.cause} ${decision.cleared ? "cleared" : "held"}: ${decision.why} (job ${task.jobId ?? "unknown"})`;
    if (decision.cleared) {
      if (reopen.length >= REPROBE_BATCH) { skipped++; continue; }
      reopen.push({ taskId: task.taskId, cause: task.cause!, reason });
    } else {
      if (hold.length >= REPROBE_BATCH) { skipped++; continue; }
      hold.push({ taskId: task.taskId, cause: task.cause!, reason });
    }
  }
  return { reopen, hold, skipped };
}

export const BLOCKED_ARTIFACTS_SQL = `
SELECT t.id AS task_id, t.title AS task_title, t.estimate,
       a.title AS artifact_title, a.content, a.created_at AS blocked_at
FROM tasks t
JOIN artifacts a ON a.task_id = t.id AND a.kind = 'blocked'
WHERE t.status = 'blocked'`;

const ATTEMPTS_SQL = `
SELECT entity_id, COUNT(*) AS n, MAX(created_at) AS last_at
FROM events
WHERE entity_type = 'task' AND action = 'transient_reprobe'
GROUP BY entity_id`;

const QUOTA_SQL = `SELECT provider, state, resets_at FROM provider_quota`;
const BROKEN_SQL = `SELECT harness, state, retry_at FROM harness_health WHERE state = 'broken'`;

type QueryFn = (sql: string, params?: unknown[]) => unknown[] | Promise<unknown[]>;

async function rowsOf(query: QueryFn, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const out = await query(sql, params);
  return Array.isArray(out) ? out as Record<string, unknown>[] : [];
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(",");
}

export async function loadReprobeSnapshot(query: QueryFn, now = Date.now()): Promise<ReprobeSnapshot> {
  const artifacts = (await rowsOf(query, BLOCKED_ARTIFACTS_SQL)).map(r => ({
    task_id: String(r.task_id ?? ""),
    task_title: r.task_title == null ? null : String(r.task_title),
    estimate: r.estimate == null ? null : String(r.estimate),
    artifact_title: r.artifact_title == null ? null : String(r.artifact_title),
    content: r.content == null ? null : String(r.content),
    blocked_at: r.blocked_at,
  }));
  const attempts = new Map<string, { n: number; lastAtMs: number | null }>();
  for (const r of await rowsOf(query, ATTEMPTS_SQL)) {
    if (!r.entity_id) continue;
    attempts.set(String(r.entity_id), { n: Number(r.n) || 0, lastAtMs: parseTimeMs(r.last_at) });
  }
  const quota = (await rowsOf(query, QUOTA_SQL)).map(r => ({
    provider: String(r.provider ?? ""),
    state: String(r.state ?? ""),
    resets_at: r.resets_at,
  }));
  const broken = (await rowsOf(query, BROKEN_SQL)).map(r => ({
    harness: String(r.harness ?? ""),
    state: r.state == null ? null : String(r.state),
    retry_at: r.retry_at,
  }));
  const jobIds = new Set<string>();
  for (const rows of groupArtifacts(artifacts)) {
    const c = classifyBlockedTask(rows, now);
    if (c?.klass === "transient" && c.jobId) jobIds.add(c.jobId);
  }
  const jobs = new Map<string, JobSignal>();
  const agents = new Set<string>();
  if (jobIds.size) {
    const ids = [...jobIds];
    const jobRows = await rowsOf(query,
      `SELECT id, agent_id, result_metadata, node_spec, agent_spec FROM jobs WHERE id IN (${placeholders(ids.length)})`,
      ids);
    for (const r of jobRows) {
      const id = String(r.id ?? "");
      if (!id) continue;
      const agent = r.agent_id == null ? null : String(r.agent_id);
      jobs.set(id, { id, agent_id: agent, result_metadata: r.result_metadata, node_spec: r.node_spec, agent_spec: r.agent_spec });
      if (agent) agents.add(agent);
    }
  }
  const lastDoneMsByAgent = new Map<string, number>();
  if (agents.size) {
    const ids = [...agents];
    const done = await rowsOf(query,
      `SELECT agent_id, MAX(finished_at) AS last_done FROM jobs WHERE status = 'done' AND agent_id IN (${placeholders(ids.length)}) GROUP BY agent_id`,
      ids);
    for (const r of done) {
      const ms = parseTimeMs(r.last_done);
      if (r.agent_id && ms != null) lastDoneMsByAgent.set(String(r.agent_id), ms);
    }
  }
  return {
    now,
    artifacts,
    attempts,
    jobs,
    lastDoneMsByAgent,
    quota,
    broken,
    budgetSeconds: estimate => launchTimeoutSeconds(estimate),
  };
}

function groupArtifacts(rows: BlockArtifactRow[]): BlockArtifactRow[][] {
  const groups = new Map<string, BlockArtifactRow[]>();
  for (const row of rows) {
    const list = groups.get(row.task_id);
    if (list) list.push(row);
    else groups.set(row.task_id, [row]);
  }
  return [...groups.values()];
}

export async function applyReprobePlan(plan: ReprobePlan, ops: {
  reopen: (taskId: string, reason: string) => unknown;
  logHold: (taskId: string, data: Record<string, unknown>) => unknown;
}): Promise<TransientReprobeResult> {
  const reopened: TransientReprobeResult["reopened"] = [];
  const held: TransientReprobeResult["held"] = [];
  for (const item of plan.reopen) {
    const res = await ops.reopen(item.taskId, item.reason);
    const error = res && typeof res === "object" && "error" in res ? (res as { error?: unknown }).error : undefined;
    if (error) {
      const why = String(error);
      if (/not blocked/.test(why)) continue;
      await ops.logHold(item.taskId, { cause: item.cause, cleared: false, why, attempt: "reopen_refused" });
      held.push({ task_id: item.taskId, cause: item.cause, reason: why });
      continue;
    }
    reopened.push({ task_id: item.taskId, cause: item.cause, reason: item.reason });
  }
  for (const item of plan.hold) {
    await ops.logHold(item.taskId, { cause: item.cause, cleared: false, why: item.reason });
    held.push({ task_id: item.taskId, cause: item.cause, reason: item.reason });
  }
  return { reopened, held, skipped: plan.skipped };
}

export async function runTransientReprobe(query: QueryFn, ops: {
  reopen: (taskId: string, reason: string) => unknown;
  logHold: (taskId: string, data: Record<string, unknown>) => unknown;
}, now = Date.now()): Promise<TransientReprobeResult> {
  const snap = await loadReprobeSnapshot(query, now);
  return applyReprobePlan(planTransientReprobe(snap), ops);
}

const DAY_MS = 86_400_000;

function ageBucket(ageMs: number): keyof BlockedStock["by_age"] {
  if (ageMs < DAY_MS) return "lt_1d";
  if (ageMs < 7 * DAY_MS) return "d1_7";
  if (ageMs < 30 * DAY_MS) return "d7_30";
  return "gte_30d";
}

export function blockedStock(rows: BlockArtifactRow[], now = Date.now()): BlockedStock {
  const stock: BlockedStock = {
    total: 0,
    by_class: { transient: 0, needs_human: 0, spec_gap: 0, work: 0, other: 0 },
    by_cause: { timeout: 0, quota: 0, lease_lost: 0, harness: 0 },
    by_age: { lt_1d: 0, d1_7: 0, d7_30: 0, gte_30d: 0 },
    oldest_transient: null,
  };
  for (const group of groupArtifacts(rows)) {
    const c = classifyBlockedTask(group, now);
    if (!c) continue;
    stock.total++;
    stock.by_class[c.klass]++;
    const ageMs = Math.max(0, now - c.parkedSinceMs);
    stock.by_age[ageBucket(ageMs)]++;
    if (c.klass === "transient" && c.cause) {
      stock.by_cause[c.cause]++;
      const ageDays = Math.floor(ageMs / DAY_MS);
      const prev = stock.oldest_transient;
      if (!prev || ageDays > prev.age_days || (ageDays === prev.age_days && c.taskId < prev.task_id)) {
        stock.oldest_transient = { cause: c.cause, task_id: c.taskId, title: c.title, age_days: ageDays };
      }
    }
  }
  return stock;
}

function parseData(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === "object" ? v as Record<string, unknown> : {};
    } catch { return {}; }
  }
  return {};
}

/** Outflow vs blocked inflow. `blocked` is task action `blocked` (a blocked
 *  artifact). `unblocked` is action `unblocked`. `reopened` is `status:open`
 *  with data.reopened — the reopen_task audit, distinct from dep-unblock. */
export function blockedFlow(events: ReadonlyArray<{ entity_type?: string; action?: string; data?: unknown }>): BlockedFlow {
  let blocked = 0, unblocked = 0, reopened = 0;
  for (const e of events) {
    if (e.entity_type !== "task") continue;
    const data = parseData(e.data);
    if (e.action === "blocked") blocked++;
    else if (e.action === "unblocked") unblocked++;
    else if (e.action === "status:open" && data.reopened) reopened++;
  }
  const outflow = unblocked + reopened;
  return { blocked, unblocked, reopened, ratio: blocked > 0 ? outflow / blocked : null };
}

export function formatBlockedStockLines(stock: BlockedStock, flow: BlockedFlow): string[] {
  const causes = (["timeout", "quota", "lease_lost", "harness"] as const)
    .filter(c => stock.by_cause[c] > 0)
    .map(c => `${c} ${stock.by_cause[c]}`)
    .join(", ");
  const classes = [`transient ${stock.by_class.transient}${causes ? ` (${causes})` : ""}`];
  for (const key of ["needs_human", "spec_gap", "work", "other"] as const) {
    if (stock.by_class[key] > 0) classes.push(`${key.replace("_", "-")} ${stock.by_class[key]}`);
  }
  const age = stock.by_age;
  const lines = [
    `- Blocked stock by class: ${classes.join(", ")}`,
    `- Blocked stock by age: <1d ${age.lt_1d}, 1-7d ${age.d1_7}, 7-30d ${age.d7_30}, >=30d ${age.gte_30d}`,
  ];
  if (stock.oldest_transient) {
    const o = stock.oldest_transient;
    lines.push(`- Weekly: oldest transient class is ${o.cause} — ${o.task_id}${o.title ? ` (${o.title})` : ""} (${o.age_days}d)`);
  } else {
    lines.push("- Weekly: transient auto-block stock is empty.");
  }
  const pct = flow.ratio == null ? "n/a" : `${Math.round(flow.ratio * 100)}%`;
  lines.push(`- Blocked flow: inflow ${flow.blocked}, unblocked ${flow.unblocked}, reopened ${flow.reopened} (${pct} of inflow)`);
  return lines;
}
