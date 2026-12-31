import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseCoverage, checkCoverage, type CoverageRequirement, type CoverageSummary } from "./coverage.js";
import { parseSchedule, ScheduleConfigError } from "./schedule-policy.js";
import { lanePolicyFrom, type LanePolicy } from "./lanes.js";

// Definition-of-Done policy: per task-type requirements evaluated at completion.
// Enforcement is progressive: "observe" and "warn" annotate results; "block" refuses.

export interface DodRule {
  evidence?: string[];   // required evidence kinds
  artifacts?: string[];  // required artifact kinds
  tdd?: boolean;         // require failing test_run before passing one
  min_coverage?: CoverageRequirement;  // number = line %, or per-metric thresholds
}

/** A programmatic check over reported evidence: some evidence row of `kind`
 *  must carry `pattern` (regex) in `field` (default: command or output).
 *  severity "warn" annotates instead of blocking — for requirements that are
 *  real but admit exceptions a machine cannot judge (e.g. script feasibility). */
export interface EvidenceMatch {
  kind: string;
  pattern: string;
  field?: "output" | "command" | "any";
  severity?: "block" | "warn";
  desc?: string;
}

/** Repo-scoped DoD additions. `types` limits which task types the rule applies
 *  to (default: all). Requirements stack additively on the type-scoped dod. */
export interface RubricDodRule extends DodRule {
  types?: string[];
  evidence_match?: EvidenceMatch[];
}

/** Per-repo rubric (policy `rubrics` map, keyed "owner/name", "*" fallback):
 *  prompt — appended to the launch prompt so the implementer builds to the bar;
 *  dod — merged over the type-scoped dod rule at completeTask;
 *  review.auto — completion spawns a linked review task (different-harness
 *  routed) carrying `checklist`; enforcement — overrides policy.enforcement. */
export interface RubricRule {
  prompt?: string;
  dod?: RubricDodRule;
  review?: { auto?: boolean; types?: string[]; checklist?: string };
  enforcement?: "observe" | "warn" | "block";
}

/** Resolve the rubric for a repo slug (owner/name) — repo wins over "*". */
export function getRubric(repo: string | null, policy: Policy = loadPolicy()): RubricRule | undefined {
  const table = policy.rubrics;
  if (!table || typeof table !== "object") return undefined;
  return (repo ? table[repo] : undefined) ?? table["*"];
}

export interface AutoMergeRule {
  enabled?: boolean;
  method?: "merge" | "squash" | "rebase";
  delete_branch?: boolean;
}

/** Per-repo GitHub label → task field mapping (policy `github_labels`, keyed
 *  "owner/name" with "*" fallback). Fields absent from an entry inherit the
 *  defaults, so a repo can override just its estimate table. */
export interface GithubLabelRule {
  /** label (lowercase) → effort estimate S|M|L. */
  estimate?: Record<string, string>;
  /** label (lowercase) → board priority 0–4. */
  priority?: Record<string, number>;
  /** label (lowercase) → task type, applied only while the task type is the schema default. */
  type?: Record<string, string>;
  /** label prefix whose suffix becomes the task's cluster batching key (gh-85). */
  cluster_prefix?: string;
  /** gh-568: derive ac_ids/estimate from the issue body + sp-N/est-N labels on
   *  NEW task creation. Default true; set false to opt a repo out. */
  derive_from_body?: boolean;
}

export const DEFAULT_GITHUB_LABEL_RULE: Required<GithubLabelRule> = {
  estimate: { "sp-1": "S", "sp-2": "S", "sp-3": "M", "sp-5": "M", "sp-8": "L", "sp-13": "L" },
  priority: { p0: 0, p1: 1, p2: 2, p3: 3, p4: 4 },
  type: { bug: "bug", "tech-debt": "tech-debt", security: "security", docs: "docs", feature: "feature" },
  cluster_prefix: "cluster:",
  derive_from_body: true,
};

/** Resolve the label mapping for a repo slug — repo entry wins over "*",
 *  field-level fallback to the defaults. Malformed blocks yield the defaults. */
export function getGithubLabelRule(repo: string | null, policy: Policy = loadPolicy()): Required<GithubLabelRule> {
  const table = policy.github_labels;
  const entry =
    (table && typeof table === "object" ? ((repo ? table[repo] : undefined) ?? table["*"]) : undefined) ?? {};
  return {
    estimate: entry.estimate && typeof entry.estimate === "object" ? entry.estimate : DEFAULT_GITHUB_LABEL_RULE.estimate,
    priority: entry.priority && typeof entry.priority === "object" ? entry.priority : DEFAULT_GITHUB_LABEL_RULE.priority,
    type: entry.type && typeof entry.type === "object" ? entry.type : DEFAULT_GITHUB_LABEL_RULE.type,
    cluster_prefix: typeof entry.cluster_prefix === "string" ? entry.cluster_prefix : DEFAULT_GITHUB_LABEL_RULE.cluster_prefix,
    derive_from_body: typeof entry.derive_from_body === "boolean" ? entry.derive_from_body : DEFAULT_GITHUB_LABEL_RULE.derive_from_body,
  };
}

export interface LabelTaskFields {
  estimate?: "S" | "M" | "L";
  priority?: number;
  type?: string;
  cluster?: string;
}

/** Map issue labels to task fields. A field absent from the result means the
 *  labels carry no opinion — callers must not clear existing values for it. */
export function labelsToTaskFields(
  labels: unknown,
  rule: Required<GithubLabelRule> = DEFAULT_GITHUB_LABEL_RULE
): LabelTaskFields {
  const names = (Array.isArray(labels) ? labels : [])
    .map((l: any) => (typeof l === "string" ? l : typeof l?.name === "string" ? l.name : ""))
    .filter((n: string) => n.length > 0);
  const out: LabelTaskFields = {};
  const clusterPrefix = rule.cluster_prefix.toLowerCase();
  for (const name of names) {
    const key = name.toLowerCase();
    if (out.estimate === undefined && rule.estimate[key] !== undefined) {
      const v = String(rule.estimate[key]).toUpperCase();
      if (v === "S" || v === "M" || v === "L") out.estimate = v;
    }
    if (out.priority === undefined && rule.priority[key] !== undefined) {
      const p = Number(rule.priority[key]);
      if (Number.isInteger(p) && p >= 0 && p <= 4) out.priority = p;
    }
    if (out.type === undefined && rule.type[key]) {
      out.type = String(rule.type[key]);
    }
    if (out.cluster === undefined && clusterPrefix && key.startsWith(clusterPrefix)) {
      const suffix = name.slice(clusterPrefix.length).trim();
      if (suffix) out.cluster = suffix;
    }
  }
  return out;
}

/** How review tasks are handed to someone other than the implementer. */
export interface ReviewRoutingRule {
  /** Dispatch only to a different harness when one is known. Default true. */
  require_different_harness?: boolean;
  /** Prefer a higher tier than the implementer. Default true. */
  prefer_stronger?: boolean;
  /** gh-543: skip reviewer candidates whose tier is below the implementer's.
   *  Default true — the automerge gate rejects such reviews anyway. */
  require_tier_floor?: boolean;
}

/** Micro-manager. Absent or enabled:false leaves complete/release unchanged. */
export interface DispatcherRule {
  enabled?: boolean;
  /** Completions by the agent plus their active claims. 0 or omitted means no cap. */
  max_tasks_per_agent?: number;
  /** How long a "your next task" message may sit while that task is unclaimed. */
  idle_minutes?: number;
  review?: ReviewRoutingRule;
  /** Opt-in requeue for node jobs lost to lease expiry. Absent/empty = deliberate
   *  retry_of only (side effects stay admin-approved). */
  node_retry?: { kinds?: string[]; max_attempts?: number };
  /** gh-489: daily invocation caps for per-request-billing harnesses (e.g.
   *  perplexity-agent/pplx). Absent or 0 = uncapped. */
  billing_daily_caps?: Record<string, number>;
}

export interface ReviewRoutingPolicy {
  require_different_harness: boolean;
  prefer_stronger: boolean;
  require_tier_floor: boolean;
}

export interface DispatcherPolicy {
  enabled: boolean;
  max_tasks_per_agent: number;
  idle_minutes: number;
  review: ReviewRoutingPolicy;
  /** kinds: operation kinds eligible for automatic requeue; max_attempts:
   *  total executions including the original. kinds empty = retry off. */
  node_retry: { kinds: string[]; max_attempts: number };
  /** gh-489: harness id -> max launch-agent invocations per UTC day. */
  billing_daily_caps: Record<string, number>;
}

const DEFAULT_REVIEW_ROUTING: ReviewRoutingPolicy = {
  require_different_harness: true,
  prefer_stronger: true,
  require_tier_floor: true,
};

function reviewRoutingFrom(raw: DispatcherRule | undefined): ReviewRoutingPolicy {
  const review = raw?.review;
  if (!review || typeof review !== "object") return { ...DEFAULT_REVIEW_ROUTING };
  return {
    require_different_harness: review.require_different_harness !== false,
    prefer_stronger: review.prefer_stronger !== false,
    require_tier_floor: review.require_tier_floor !== false,
  };
}

export type HumanNotifyEventKind = "task_completed" | "claim_reclaimed";

/** Preferred launch configuration for agent jobs, from the policy harness_matrix. */
export interface HarnessBackend {
  harness?: string;                 // e.g. "codex", "claude-sdk"
  backend?: "raw" | "omnigent";
  server?: string;                  // remote omnigent server URL
}

/** Full harness matrix: per-agent launch preferences plus the omnigent coverage table. */
export interface HarnessMatrix {
  /** agent_id (or "*") -> preferred harness+backend. */
  agents: Record<string, HarnessBackend>;
  /** harness -> runnable through omnigent today; missing or false means raw-only. */
  coverage: Record<string, boolean>;
}

/** Policy harness_matrix block: agent_id (or "*") entries plus a "coverage" table. */
export type HarnessMatrixRule = {
  coverage?: Record<string, boolean | { omni?: boolean }>;
} & {
  [agentId: string]: HarnessBackend | Record<string, boolean | { omni?: boolean }> | undefined;
};

export interface HumanNotifyRule {
  enabled?: boolean;
  webhook_url?: string;
  url?: string;
  events?: string[];
}

export interface HumanNotifyPolicy {
  enabled: boolean;
  webhook_url: string | null;
  events: HumanNotifyEventKind[];
}

/** Per-agent launch preferences plus the omnigent coverage table. Agent entries
 *  map agent_id (or "*") to a preferred harness+backend; the "coverage" table
 *  records which harnesses omnigent can drive today. */
/** gh-126: pull-through dispatch. When a node polls and has no queued job,
 *  the control plane matches eligible board tasks to that node's live
 *  capabilities and forms a launch-agent job. `workspaces` maps a repo slug
 *  ("owner/name", from the task's spec_ref URL) to the workspace_id the node
 *  policy knows; `default_workspace` covers tasks with no resolvable repo.
 *  `harness_order` is a preference list — attested harnesses not listed are
 *  tried afterwards in attestation order. `free_fallback` names no-marginal-
 *  cost harnesses promoted first whenever quota blocks any ready harness —
 *  spend free capacity before draining other paid providers. */
export interface DispatchRule {
  enabled?: boolean;
  default_workspace?: string;
  workspaces?: Record<string, string>;
  harness_order?: string[];
  free_fallback?: string[];
  scoring?: Partial<DispatchScoring>;
  /** gh-332: launch-agent wall-clock budget in seconds per task estimate
   *  tier (S/M/L/XL). Merged over LAUNCH_TIMEOUT_DEFAULTS. The node config's
   *  `timeoutMs` remains the operator ceiling the spec cannot exceed. */
  timeouts?: Record<string, number>;
  /** Consider review tasks before new work when forming pull-through jobs.
   *  Default on — the review lane should drain ahead of the open pool. */
  review_first?: boolean;
  /** Backpressure: above this many in_review tasks, only review work
   *  dispatches — implementers wait for validators. 0 = gate off. */
  review_wip_limit?: number;
  /** gh-490: park deferrable jobs when the routed seat is nearly spent and
   *  its window resets soon. threshold = percent used (0-100 scale) that counts
   *  as constrained; horizon_minutes = how far out a reset still defers;
   *  urgent_below_priority = tasks with priority below this never defer. */
  reset_deferral?: { threshold?: number; horizon_minutes?: number; urgent_below_priority?: number };
  /** gh-669 epic lanes: per-cluster inflight cap. `{ "<cluster>": {
   *  "max_inflight": n } }` — tasks carrying that cluster dispatch only while
   *  fewer than n siblings hold a live job (skip_lane_cap otherwise). Absent
   *  lanes are unlimited; max_inflight 1 = strict serialization. */
  lanes?: Record<string, { max_inflight?: number }>;
}

/** gh-175: weights for ranking eligible tasks at dispatch. Higher score
 *  dispatches first: score = -priority·priority_weight
 *  + direct_dependents·(unfinished tasks this one blocks)
 *  + transitive_dependents·(unfinished tasks downstream of it, any depth)
 *  + age_per_day·(days since updated_at) + review_boost (type 'review').
 *  Equal scores fall back to priority, then FIFO on updated_at. */
export interface DispatchScoring {
  priority_weight: number;
  direct_dependents: number;
  transitive_dependents: number;
  age_per_day: number;
  review_boost: number;
}

export const DEFAULT_DISPATCH_SCORING: DispatchScoring = {
  priority_weight: 10,
  direct_dependents: 1,
  transitive_dependents: 0,
  age_per_day: 1,
  review_boost: 2,
};

export function dispatchScoring(raw: unknown): DispatchScoring {
  const out = { ...DEFAULT_DISPATCH_SCORING };
  if (raw && typeof raw === "object")
    for (const k of Object.keys(out) as (keyof DispatchScoring)[]) {
      const v = (raw as Record<string, unknown>)[k];
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
  return out;
}

export type IssueCloseMode = "on_merged_fix" | "label_only" | "never";

/** Per-repo issue-close policy under `github_sync.issue_close`, keyed
 *  "owner/name" with "*" fallback. `on_merged_fix` closes only after a fixing
 *  PR is merged and reachable from the base; `label_only` performs the
 *  label/comment handoff but never closes; `never` performs no write. */
export interface IssueCloseRule {
  mode?: IssueCloseMode;
  /** label applied in label_only mode (default pending-deploy). */
  label?: string;
  /** base branch the merge commit must be reachable from; empty means the
   *  repository default branch. */
  base?: string;
}

export interface IssueClosePolicy {
  mode: IssueCloseMode;
  label: string;
  base: string;
}

export interface GithubSyncRule {
  enabled?: boolean;
  interval_minutes?: number;
  repos?: string[];
  /** gh-321: repo that owns bare `gh-N` task ids; other repos get gh-<slug>-N. */
  primary_repo?: string;
  /** gh-725: per-repo issue-close behavior, keyed "owner/name" plus "*" fallback. */
  issue_close?: Record<string, IssueCloseRule>;
}

export interface GithubSyncPolicy {
  enabled: boolean;
  interval_minutes: number;
  repos: string[];
  primary_repo: string | null;
  issue_close: Record<string, IssueClosePolicy>;
}

/** gh-526: Partyline queue → board bridge. See partyline-bridge.ts. */
export interface PartylineBridgeRule {
  enabled?: boolean;
  /** Partyline queues (owner/name) to feed from. */
  repos?: string[];
  /** Selections fed per tick per repo, prerequisites included (default 3). */
  max_feed_per_tick?: number;
  /** Partyline agent id the fleet claims under (default "uw-fleet"). */
  identity?: string;
  /** Cap on bridge-fed tasks not yet done, across repos (0 = no cap). */
  max_in_flight?: number;
  /** Max prerequisite depth walked from a selection (default 2). */
  dep_depth?: number;
  /** Issue-body phrases that introduce dependency refs. */
  dep_keywords?: string[];
  /** Issues carrying any of these labels are never fed (privileged classes). */
  skip_labels?: string[];
  /** Board transition → partyline sprint event type; false disables one. */
  events?: Partial<Record<PartylineTransition, string | false>>;
  /** Hours after a task's last update during which write-back still looks at it (default 72). */
  writeback_window_hours?: number;
  /** partyline argv overrides; placeholders {repo} {number} {identity} {event}. */
  commands?: Partial<Record<PartylineCommand, string[]>>;
}

export type PartylineCommand = "list" | "claim" | "event";

export const DEFAULT_PARTYLINE_COMMANDS: Record<PartylineCommand, string[]> = {
  list: ["queue", "list", "--queue", "{repo}", "--json"],
  claim: ["claim-issue", "{number}", "--agent", "{identity}"],
  event: ["sprint", "record-event", "--issue", "{number}", "--type", "{event}"],
};

export type PartylineTransition = "fed" | "claimed" | "done" | "blocked";

export interface PartylineBridgePolicy {
  enabled: boolean;
  repos: string[];
  max_feed_per_tick: number;
  identity: string;
  max_in_flight: number;
  dep_depth: number;
  dep_keywords: string[];
  skip_labels: string[];
  events: Record<PartylineTransition, string | false>;
  writeback_window_hours: number;
  commands: Record<PartylineCommand, string[]>;
}

export const DEFAULT_PARTYLINE_EVENTS: Record<PartylineTransition, string | false> = {
  fed: "claimed",
  claimed: "branch_created",
  done: "validation_passed",
  blocked: "validation_failed",
};

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const posInt = (v: unknown, dflt: number, min = 0) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : dflt;
};

/** Missing or malformed block → disabled. Bad values fall back to defaults. */
export function getPartylineBridgePolicy(policy: Policy = loadPolicy()): PartylineBridgePolicy {
  const raw = (policy.partyline_bridge && typeof policy.partyline_bridge === "object" ? policy.partyline_bridge : {}) as PartylineBridgeRule;
  const repos = Array.isArray(raw.repos)
    ? [...new Set(raw.repos.filter((r): r is string => typeof r === "string").map(r => r.trim()).filter(r => REPO_RE.test(r)))]
    : [];
  const strList = (v: unknown, dflt: string[]) => Array.isArray(v)
    ? v.filter((s): s is string => typeof s === "string" && s.trim() !== "").map(s => s.trim().toLowerCase())
    : dflt;
  const events = { ...DEFAULT_PARTYLINE_EVENTS };
  if (raw.events && typeof raw.events === "object") {
    for (const k of Object.keys(events) as PartylineTransition[]) {
      const v = (raw.events as Record<string, unknown>)[k];
      if (v === false) events[k] = false;
      else if (typeof v === "string" && /^[\w-]+$/.test(v)) events[k] = v;
    }
  }
  const commands = { ...DEFAULT_PARTYLINE_COMMANDS };
  if (raw.commands && typeof raw.commands === "object") {
    for (const k of Object.keys(commands) as PartylineCommand[]) {
      const v = (raw.commands as Record<string, unknown>)[k];
      if (Array.isArray(v) && v.length && v.every(a => typeof a === "string")) commands[k] = v as string[];
    }
  }
  const identity = typeof raw.identity === "string" && /^[\w.@:-]+$/.test(raw.identity.trim()) ? raw.identity.trim() : "uw-fleet";
  return {
    enabled: raw.enabled === true && repos.length > 0,
    repos,
    max_feed_per_tick: posInt(raw.max_feed_per_tick, 3, 1),
    identity,
    max_in_flight: posInt(raw.max_in_flight, 0),
    dep_depth: posInt(raw.dep_depth, 2),
    dep_keywords: strList(raw.dep_keywords, ["blocked by", "depends on", "child of"]),
    skip_labels: strList(raw.skip_labels, []),
    events,
    writeback_window_hours: posInt(raw.writeback_window_hours, 72, 1),
    commands,
  };
}

export interface ModelRoutingRule {
  enabled?: boolean;
  default_tier?: string;
  rules?: Array<{
    type?: string[];
    estimate?: string[];
    min_ac?: number;
    review_kind?: string[];
    paths?: string[];
    tier: string;
  }>;
  models?: Record<string, Record<string, string>>;
  flags?: Record<string, string>;
}

export interface WatchUnblockRule {
  dep_satisfied?: boolean;
  match?: string;
  match_regex?: string;
  action?: "reopen" | "escalate" | string;
  note?: string;
}

export interface WatchRule {
  unblock?: {
    enabled?: boolean;
    stale_hours?: number;
    reblock_hours?: number;
    escalate_to?: string;
    rules?: WatchUnblockRule[];
  };
}

export interface Policy {
  dod: Record<string, DodRule>;
  enforcement: "observe" | "warn" | "block";
  templates?: TaskTemplate[];
  automerge?: boolean | string[] | Record<string, boolean | AutoMergeRule>;
  dispatcher?: DispatcherRule;
  dispatch?: DispatchRule;
  github_sync?: GithubSyncRule;
  partyline_bridge?: PartylineBridgeRule;
  model_routing?: ModelRoutingRule;
  watch?: WatchRule;
  human_notify?: string | HumanNotifyRule;
  /** gh-326 outbox webhook subscribers (array or id-keyed map); see outbox.ts. */
  webhooks?: unknown;
  integrations?: { webhooks?: unknown; [k: string]: unknown };
  "human-notify"?: string | HumanNotifyRule;
  notifications?: string | HumanNotifyRule;
  notify?: string | HumanNotifyRule;
  webhook_url?: string;
  /** Per-repo rubrics keyed "owner/name" (resolved from task.spec_ref), "*"
   *  fallback. Prompt injection + DoD merge + auto-review — see RubricRule. */
  rubrics?: Record<string, RubricRule>;
  /** gh-761: board-level autonomy mode/merge-gate policy (per-repo). See autonomy.ts. */
  autonomy?: unknown;
  /** Per-repo GitHub label → task field mapping keyed "owner/name", "*"
   *  fallback. Drives estimate/priority/type/cluster on issue sync. */
  github_labels?: Record<string, GithubLabelRule>;
  /** Per-agent preferred harness+backend for agent jobs, plus the omnigent
   *  coverage table. Exact agent_id wins over "*". */
  harness_matrix?: HarnessMatrixRule;
  /** gh-64: declarative scheduled activities fired by serve — see
   *  schedule-policy.ts. Validated by loadPolicy. */
  schedule?: unknown;
  /** Definition of Ready. Executability flags apply only when evaluateDoR
   *  is called with `executability` (groom exit, intake, ready-count). Claim
   *  stays on the form fields so a missing fleet does not block triage. */
  dor?: DorRule;
  /** Optional capacity-advisory integrations. `capacity.metewright` is parsed
   *  by metewright.ts; unknown consumers may define sibling blocks. */
  capacity?: unknown;
}

/** True when policy watch.unblock enables automatic reopening of explicitly
 *  blocked tasks once all task_dependencies are satisfied (gh-324). */
export function shouldReopenOnDepSatisfied(policy: Policy = loadPolicy()): boolean {
  const unblock = policy.watch?.unblock;
  if (!unblock?.enabled || !Array.isArray(unblock.rules)) return false;
  return unblock.rules.some((r) => r?.dep_satisfied === true && r?.action === "reopen");
}

const DEFAULT_POLICY: Policy = { dod: {}, enforcement: "observe" };

export function getAutoMergePolicy(
  repo: string,
  policy: Policy = loadPolicy()
): { enabled: boolean; method: "merge" | "squash" | "rebase"; delete_branch: boolean } {
  const def = { enabled: false, method: "merge" as const, delete_branch: false };
  const am = policy.automerge;
  if (!am) return def;
  if (am === true) return { ...def, enabled: true };
  if (Array.isArray(am)) {
    return { ...def, enabled: am.includes(repo) || am.includes("*") };
  }
  if (typeof am === "object") {
    const entry = am[repo] ?? am["*"];
    if (entry === true) return { ...def, enabled: true };
    if (entry && typeof entry === "object") {
      return {
        enabled: entry.enabled ?? true,
        method: entry.method ?? "merge",
        delete_branch: entry.delete_branch ?? false,
      };
    }
  }
  return def;
}

/** Missing block stays off so callers that ship no policy do not auto-assign. */
export function getDispatcherPolicy(policy: Policy = loadPolicy()): DispatcherPolicy {
  const raw = policy.dispatcher;
  const review = reviewRoutingFrom(raw);
  if (!raw || typeof raw !== "object") {
    return { enabled: false, max_tasks_per_agent: 0, idle_minutes: 15, review, node_retry: { kinds: [], max_attempts: 0 }, billing_daily_caps: {} };
  }
  const max = Number(raw.max_tasks_per_agent);
  const idle = Number(raw.idle_minutes);
  const retry = raw.node_retry;
  const caps: Record<string, number> = {};
  for (const [harness, cap] of Object.entries(raw.billing_daily_caps ?? {})) {
    const n = Number(cap);
    if (Number.isFinite(n) && n > 0) caps[harness] = Math.floor(n);
  }
  return {
    enabled: raw.enabled === true,
    max_tasks_per_agent: Number.isFinite(max) && max > 0 ? Math.floor(max) : 0,
    idle_minutes: Number.isFinite(idle) && idle >= 0 ? Math.floor(idle) : 15,
    review,
    node_retry: {
      kinds: Array.isArray(retry?.kinds) ? retry.kinds.filter(k => typeof k === "string") : [],
      max_attempts: Math.max(0, Math.floor(Number(retry?.max_attempts) || 0)),
    },
    billing_daily_caps: caps,
  };
}

function issueClosePolicyFrom(entry: IssueCloseRule | undefined): IssueClosePolicy {
  const raw = entry && typeof entry === "object" ? entry : {};
  const mode = raw.mode === "on_merged_fix" || raw.mode === "label_only" || raw.mode === "never"
    ? raw.mode
    : raw.mode === undefined
      ? "on_merged_fix"
      : "never";
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : "pending-deploy";
  const base = typeof raw.base === "string" ? raw.base.trim() : "";
  return { mode, label, base };
}

export function getGithubSyncPolicy(policy: Policy = loadPolicy()): GithubSyncPolicy {
  const raw = policy.github_sync;
  if (!raw || typeof raw !== "object") {
    return { enabled: false, interval_minutes: 60, repos: [], primary_repo: null, issue_close: {} };
  }
  const repos = Array.isArray(raw.repos)
    ? [...new Set(raw.repos
        .filter((repo): repo is string => typeof repo === "string")
        .map(repo => repo.trim())
        .filter(repo => /^[\w.-]+\/[\w.-]+$/.test(repo)))]
    : [];
  const minutes = Number(raw.interval_minutes);
  const primary = typeof raw.primary_repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(raw.primary_repo.trim())
    ? raw.primary_repo.trim() : null;
  const issueClose: Record<string, IssueClosePolicy> = {};
  if (raw.issue_close && typeof raw.issue_close === "object") {
    for (const [key, entry] of Object.entries(raw.issue_close)) {
      if (key !== "*" && !/^[\w.-]+\/[\w.-]+$/.test(key)) continue;
      issueClose[key === "*" ? "*" : key.toLowerCase()] = issueClosePolicyFrom(entry);
    }
  }
  return {
    enabled: raw.enabled === true && repos.length > 0,
    interval_minutes: Number.isFinite(minutes) && minutes > 0 ? minutes : 60,
    repos,
    primary_repo: primary,
    issue_close: issueClose,
  };
}

export const DEFAULT_ISSUE_CLOSE_POLICY: IssueClosePolicy = {
  mode: "on_merged_fix",
  label: "pending-deploy",
  base: "",
};

/** Resolve issue-close behavior for a repo. Exact repo entries win over "*";
 *  malformed explicit modes fail closed to never rather than inventing a write. */
export function getIssueClosePolicy(repo: string | null, policy: Policy = loadPolicy()): IssueClosePolicy {
  const table = policy.github_sync?.issue_close;
  let entry: IssueCloseRule | undefined;
  if (table && typeof table === "object") {
    const wanted = repo?.toLowerCase();
    const entries = Object.entries(table);
    entry = (wanted ? entries.find(([key]) => key !== "*" && key.toLowerCase() === wanted)?.[1] : undefined)
      ?? entries.find(([key]) => key === "*")?.[1]
      ?? {};
  } else {
    entry = {};
  }
  return issueClosePolicyFrom(entry);
}

/** Parse the policy harness_matrix into agents + coverage. Agent preferences
 *  may be namespaced under "agents" or listed flat by agent_id (or "*");
 *  the reserved "coverage" key holds the per-harness omnigent support table
 *  (true/false or { "omni": bool }). Malformed blocks yield empty maps. */
export function getHarnessMatrix(policy: Policy = loadPolicy()): HarnessMatrix {
  const agents: Record<string, HarnessBackend> = {};
  const coverage: Record<string, boolean> = {};
  const raw = policy.harness_matrix;
  if (raw && typeof raw === "object") {
    for (const source of [raw.agents, raw]) {
      if (!source || typeof source !== "object") continue;
      for (const [key, value] of Object.entries(source)) {
        if (key === "agents" || key === "coverage") continue;
        if (value && typeof value === "object" && !("omni" in value) && !(key in agents)) {
          agents[key] = value as HarnessBackend;
        }
      }
    }
    const table = raw.coverage;
    if (table && typeof table === "object") {
      for (const [harness, value] of Object.entries(table)) {
        coverage[harness] = typeof value === "boolean" ? value : value?.omni === true;
      }
    }
  }
  return { agents, coverage };
}

/** Preferred harness+backend for an agent job. Exact agent_id wins over "*";
 *  absent or malformed matrix yields {} (the runner then uses raw defaults). */
export function getHarnessBackend(agentId: string, policy: Policy = loadPolicy()): HarnessBackend {
  const { agents } = getHarnessMatrix(policy);
  return agents[agentId] ?? agents["*"] ?? {};
}

const DEFAULT_NOTIFY_EVENTS: HumanNotifyEventKind[] = ["task_completed", "claim_reclaimed"];

function normalizeNotifyEvent(raw: string): HumanNotifyEventKind | null {
  const v = raw.trim().toLowerCase();
  if (v === "task_completed" || v === "completed" || v === "task.completed" || v === "task-completed") {
    return "task_completed";
  }
  if (
    v === "claim_reclaimed" ||
    v === "claim-reclaimed" ||
    v === "reclaimed" ||
    v === "lease_expired" ||
    v === "claim.reclaimed"
  ) {
    return "claim_reclaimed";
  }
  return null;
}

/** Optional human webhook notifications on task completed / claim-reclaimed events. */
export function getHumanNotifyPolicy(policy: Policy = loadPolicy()): HumanNotifyPolicy {
  const raw =
    policy.human_notify ??
    policy["human-notify"] ??
    policy.notifications ??
    policy.notify ??
    policy.webhook_url;
  if (!raw) {
    return { enabled: false, webhook_url: null, events: [...DEFAULT_NOTIFY_EVENTS] };
  }
  if (typeof raw === "string") {
    const url = raw.trim();
    return {
      enabled: url.length > 0,
      webhook_url: url || null,
      events: [...DEFAULT_NOTIFY_EVENTS],
    };
  }
  if (typeof raw === "object") {
    const url = (
      typeof raw.webhook_url === "string"
        ? raw.webhook_url
        : typeof raw.url === "string"
          ? raw.url
          : ""
    ).trim();
    const events = Array.isArray(raw.events)
      ? [...new Set(raw.events.map((e) => normalizeNotifyEvent(String(e))).filter((e): e is HumanNotifyEventKind => !!e))]
      : [...DEFAULT_NOTIFY_EVENTS];
    return {
      enabled: (raw.enabled ?? true) && url.length > 0 && events.length > 0,
      webhook_url: url || null,
      events,
    };
  }
  return { enabled: false, webhook_url: null, events: [...DEFAULT_NOTIFY_EVENTS] };
}

export const getNotifyPolicy = getHumanNotifyPolicy;

/** gh-556/gh-574: capacity-provider id registry. `local` is the OSS builtin;
 *  plugins (e.g. underwright-pro's metewright plane) register their id before
 *  policy load so `capacity.provider` keeps failing closed on unknown ids at
 *  config load. When unset the presence of `capacity.metewright.enabled`
 *  keeps today's default — resolution then fails closed if unregistered. */
const registeredCapacityProviderIds = new Set<string>();

export function registerCapacityProviderId(id: string): void {
  if (typeof id !== "string" || !id.trim() || id === "local") return;
  registeredCapacityProviderIds.add(id);
}

export function capacityProviderIds(): string[] {
  return ["local", ...registeredCapacityProviderIds];
}

export type CapacityProviderId = string;

export function capacityProviderId(policy: Policy): CapacityProviderId {
  const capacity = (policy as { capacity?: { provider?: unknown; metewright?: { enabled?: unknown } } }).capacity;
  const raw = capacity?.provider;
  if (raw === undefined || raw === null || raw === "") {
    return capacity?.metewright?.enabled === true ? "metewright" : "local";
  }
  const known = capacityProviderIds();
  if (typeof raw !== "string" || !known.includes(raw)) {
    throw new Error(
      `capacity.provider must be one of ${known.join(", ")}; got ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

/** gh-283: how the policy path was resolved — explicit argument,
 *  UNDERWRIGHT_POLICY, or underwright.policy.json under process.cwd(). */
export type PolicySource = "arg" | "env" | "cwd";

export interface PolicyStatus {
  /** True when a policy file was read; false when DEFAULT_POLICY is in force. */
  loaded: boolean;
  source: PolicySource;
  path: string;
  /** Problem summary when the file is missing or fails to load; null when loaded. */
  warning: string | null;
  dispatch_enabled: boolean;
  dispatcher_enabled: boolean;
  enforcement: Policy["enforcement"];
  model_routing_enabled: boolean;
}

/** Thrown when an explicitly configured policy path (UNDERWRIGHT_POLICY)
 *  does not exist — the operator asked for a config we cannot honour. */
export class PolicyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyConfigError";
  }
}

function resolvePolicyPath(path?: string): { path: string; source: PolicySource } {
  if (path) return { path, source: "arg" };
  const env = process.env.UNDERWRIGHT_POLICY;
  if (env) return { path: env, source: "env" };
  return { path: resolve(process.cwd(), "underwright.policy.json"), source: "cwd" };
}

function missingPolicyMessage(path: string, source: PolicySource): string {
  const what = source === "env" ? `UNDERWRIGHT_POLICY=${path}` : source === "cwd" ? `${path} (resolved from cwd; UNDERWRIGHT_POLICY unset)` : path;
  return `policy file ${what} does not exist; running on DEFAULT_POLICY (dispatch disabled, enforcement observe, no model routing/templates/rubrics)`;
}

const warnedMissing = new Set<string>();

export function loadPolicy(path?: string): Policy {
  const { path: p, source } = resolvePolicyPath(path);
  if (!existsSync(p)) {
    // gh-283: a missing policy silently disabled dispatch for days. Warn
    // loudly (once per path — loadPolicy runs per request) instead.
    if (source !== "arg" && !warnedMissing.has(p)) {
      warnedMissing.add(p);
      console.error(`[underwright] WARNING: ${missingPolicyMessage(p, source)}`);
    }
    return DEFAULT_POLICY;
  }
  const parsed = JSON.parse(readFileSync(p, "utf8"));
  // gh-64: fail at load, naming every bad entry, rather than at first firing.
  try { parseSchedule(parsed?.schedule); }
  catch (error) {
    if (error instanceof ScheduleConfigError) throw new ScheduleConfigError(error.problems.map(m => `${p}: ${m}`));
    throw error;
  }
  // gh-556: an unknown capacity provider must reject here, not silently
  // dispatch on whichever implementation happened to be registered.
  try { capacityProviderId({ ...(parsed as Policy), capacity: parsed?.capacity }); }
  catch (error) {
    throw new Error(`${p}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    ...parsed,
    dod: parsed.dod ?? {},
    enforcement: parsed.enforcement ?? "warn",
  };
}

/** gh-283: report which policy is in force and the flags that decide whether
 *  the control plane actually forms work. Served on /health. */
export function policyStatus(path?: string): PolicyStatus {
  const { path: p, source } = resolvePolicyPath(path);
  const exists = existsSync(p);
  let policy: Policy;
  let warning: string | null = exists ? null : missingPolicyMessage(p, source);
  try { policy = loadPolicy(path); }
  catch (error) {
    // A malformed file must not take /health down with it — report it.
    policy = DEFAULT_POLICY;
    warning = `policy file ${p} failed to load: ${error instanceof Error ? error.message : String(error)}`;
  }
  const loaded = policy !== DEFAULT_POLICY;
  return {
    loaded,
    source,
    path: p,
    warning,
    dispatch_enabled: getDispatchPolicy(policy).enabled,
    dispatcher_enabled: getDispatcherPolicy(policy).enabled,
    enforcement: policy.enforcement,
    model_routing_enabled: getModelRouting(policy).enabled,
  };
}

/** gh-283: startup gate for the shared control plane. An explicitly set
 *  UNDERWRIGHT_POLICY that does not exist is a hard error; a missing cwd
 *  policy is returned as a warning status for the caller to surface. */
export function assertPolicyConfigured(): PolicyStatus {
  const status = policyStatus();
  if (!status.loaded && status.source === "env") throw new PolicyConfigError(`[underwright] ${status.warning}`);
  return status;
}

/** Definition of Ready — mirror of DoD at intake. Policy "dor" block lists
 *  required fields; empty/missing values fail the gate. The three
 *  executability flags default on only for callers that pass
 *  `executability: true` (groom exit, intake, the ready-count probe). */
export interface DorRule {
  require_ac_ids?: boolean;
  require_estimate?: boolean;
  require_type?: boolean;
  require_description?: boolean;
  /** GitHub spec_ref repo must resolve in dispatch.workspaces. Default on in executability mode. */
  require_workspace_mapped?: boolean;
  /** An enrolled online node must approve the workspace and offer a ready harness for the task class. */
  require_eligible_node?: boolean;
  /** Every blocker is done/cancelled, or itself passes this DoR. Blocks-on-blocked fails. */
  require_blockers_terminal_or_ready?: boolean;
}

/** Reported in `missing` when a GitHub repo has no dispatch.workspaces entry. */
export const DOR_WORKSPACE_UNMAPPED = "workspace_unmapped";
/** Reported when the workspace resolves but no enrolled online node can run the task. */
export const DOR_NO_ELIGIBLE_NODE = "no_eligible_node";
/** Reported when a non-terminal blocker is missing or itself fails DoR. */
export const DOR_BLOCKER_NOT_READY = "blocker_not_ready";
export const DOR_EXEC_MISS = [DOR_WORKSPACE_UNMAPPED, DOR_NO_ELIGIBLE_NODE, DOR_BLOCKER_NOT_READY] as const;
export type DorExecMiss = (typeof DOR_EXEC_MISS)[number];

/** Harness as the executability check sees it. `classes` absent means every model tier.
 *  `dor_ok: false` is the #799 hook for a harness that fails its own DoR. */
export interface DorHarness {
  ready: boolean;
  classes?: string[];
  dor_ok?: boolean;
}

/** Fleet node reduced to what executability needs. Callers decide enrolled/online. */
export interface DorNode {
  enrolled: boolean;
  online: boolean;
  workspace_ids: string[];
  harnesses: DorHarness[];
}

export interface DorExecContext {
  /** Form checks always use policy.dor. Exec clauses run only when this is true. */
  executability?: boolean;
  workspaces?: Record<string, string>;
  default_workspace?: string;
  /** Omit to skip the node clause (caller has no fleet). [] fails it when a workspace resolved. */
  nodes?: DorNode[];
  tasksById?: Map<string, any> | Record<string, any>;
  /** Blocker ids that do not count — the groom task under completion is one. */
  ignoreBlockerIds?: string[];
}

/** Same pattern as repoFromSpecRef in node-dispatch.ts. Duplicated so policy
 *  does not import node-dispatch (that module already imports policy). */
export function specRepo(specRef: string | null | undefined): string | null {
  if (!specRef) return null;
  const m = String(specRef).match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/|$)/);
  return m ? m[1] : null;
}

/** Dispatch refuses an unmapped GitHub repo unless policy opts out. Default on even with no dor block. */
export function dorRequiresMappedWorkspace(policy: Policy = loadPolicy()): boolean {
  return policy.dor?.require_workspace_mapped !== false;
}

export function taskBlockerIds(task: any): string[] {
  if (!task || typeof task !== "object") return [];
  if (Array.isArray(task.blocked_by)) return task.blocked_by.filter((x: unknown): x is string => typeof x === "string" && x.length > 0);
  if (Array.isArray(task.blockers)) {
    return task.blockers
      .map((b: any) => (typeof b === "string" ? b : b?.id))
      .filter((x: unknown): x is string => typeof x === "string" && x.length > 0);
  }
  return [];
}

function acIdsOf(task: any): unknown {
  const raw = task?.ac_ids;
  if (typeof raw !== "string") return raw;
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) return v;
  } catch { /* a non-JSON string keeps the historical length check */ }
  return raw;
}

function lookupTask(tasksById: DorExecContext["tasksById"], id: string): any {
  if (!tasksById) return undefined;
  return tasksById instanceof Map ? tasksById.get(id) : tasksById[id];
}

function execOn(rule: DorRule | undefined, key: "require_workspace_mapped" | "require_eligible_node" | "require_blockers_terminal_or_ready"): boolean {
  return rule?.[key] !== false;
}

function harnessServes(h: DorHarness, cls: string): boolean {
  if (h.dor_ok === false || !h.ready) return false;
  if (Array.isArray(h.classes) && !h.classes.includes(cls)) return false;
  return true;
}

function blockersReady(task: any, policy: Policy, ctx: DorExecContext, seen: Set<string>): boolean {
  const ignore = new Set(ctx.ignoreBlockerIds ?? []);
  const ids = taskBlockerIds(task).filter(id => !ignore.has(id));
  if (!ids.length || !ctx.tasksById) return true;
  for (const id of ids) {
    if (seen.has(id)) return false;
    const blocker = lookupTask(ctx.tasksById, id);
    if (!blocker) return false;
    if (blocker.status === "done" || blocker.status === "cancelled") continue;
    const next = new Set(seen);
    next.add(id);
    if (!evaluateDoRInner(blocker, policy, ctx, next).ready) return false;
  }
  return true;
}

function evaluateDoRInner(task: any, policy: Policy, ctx: DorExecContext | undefined, seen: Set<string>): { ready: boolean; missing: string[] } {
  const rule = policy.dor;
  const exec = ctx?.executability === true;
  if (!rule && !exec) return { ready: true, missing: [] };
  if (typeof task?.id === "string" && task.id) seen.add(task.id);
  const missing: string[] = [];
  if (rule?.require_type && !task?.type) missing.push("type unset");
  if (rule?.require_description && !task?.description) missing.push("no description");
  if (rule?.require_ac_ids && !(acIdsOf(task) as string[]).length) missing.push("no acceptance criteria (ac_ids)");
  if (rule?.require_estimate && !task?.estimate) missing.push("no effort estimate (S|M|L)");
  if (!exec) return { ready: missing.length === 0, missing };

  const dispatch = getDispatchPolicy(policy);
  const workspaces = ctx?.workspaces ?? dispatch.workspaces;
  const fallback = ctx?.default_workspace ?? dispatch.default_workspace;
  const repo = specRepo(task?.spec_ref);
  const mapped = repo ? workspaces[repo] : undefined;
  let workspace = "";
  if (mapped) workspace = mapped;
  else if (!repo || !execOn(rule, "require_workspace_mapped")) workspace = fallback;
  else missing.push(DOR_WORKSPACE_UNMAPPED);

  if (execOn(rule, "require_eligible_node") && ctx?.nodes !== undefined && workspace) {
    const ac = acIdsOf(task);
    const cls = tierForTask({
      type: task?.type,
      estimate: task?.estimate,
      ac_count: Array.isArray(ac) ? ac.length : 0,
      review_kind: task?.review_kind,
    }, getModelRouting(policy));
    const ok = ctx.nodes.some(n => n.enrolled && n.online && (n.workspace_ids ?? []).includes(workspace) && n.harnesses.some(h => harnessServes(h, cls)));
    if (!ok) missing.push(DOR_NO_ELIGIBLE_NODE);
  }
  if (execOn(rule, "require_blockers_terminal_or_ready") && !blockersReady(task, policy, ctx ?? {}, seen)) {
    missing.push(DOR_BLOCKER_NOT_READY);
  }
  return { ready: missing.length === 0, missing };
}

export function evaluateDoR(task: any, policy: Policy, ctx?: DorExecContext) {
  return evaluateDoRInner(task, policy, ctx, new Set());
}

/** gh-803 / PR #792 check 1: count tasks a node can start now. Non-open rows
 *  are skipped when status is set. `excluded` names the clause each miss hit. */
export function executableReadyCount(tasks: any[], policy: Policy, ctx: DorExecContext = {}): { count: number; excluded: { id: string; missing: string[] }[] } {
  let count = 0;
  const excluded: { id: string; missing: string[] }[] = [];
  for (const task of tasks) {
    if (task?.status && task.status !== "open") continue;
    const dor = evaluateDoR(task, policy, { ...ctx, executability: true });
    if (dor.ready) count++;
    else excluded.push({ id: String(task?.id ?? ""), missing: dor.missing });
  }
  return { count, excluded };
}

export function evaluateDoD(args: {
  task: any;
  evidence: any[];
  artifacts: any[];
  claimAgent?: string | null;
  policy: Policy;
  rubric?: RubricRule;
}) {
  const { task, evidence, artifacts, claimAgent, policy, rubric } = args;
  const rule = policy.dod[task.type] ?? policy.dod["default"] ?? {};
  // Repo rubric requirements are evaluated separately: rubric.enforcement
  // governs rubric-added requirements only — a strict repo cannot change how
  // the shared base rules behave, and `dod.types` scopes the additions
  // (a docs task owes no test_run).
  const rdod = rubric?.dod && (!rubric.dod.types || rubric.dod.types.includes(task.type)) ? rubric.dod : undefined;
  const missing: string[] = [];
  const warnings: string[] = [];
  const rubricMissing: string[] = [];

  const kinds = new Set(evidence.map((e) => e.kind));
  for (const k of rule.evidence ?? []) {
    if (!kinds.has(k)) missing.push(`missing evidence kind: ${k}`);
  }

  // Numeric coverage floor: the latest coverage report must meet the threshold.
  if (rule.min_coverage !== undefined) {
    const summaries = evidence
      .filter((e) => e.kind === "coverage")
      .map((e) => (e.coverage as CoverageSummary | undefined) ?? parseCoverage(String(e.output ?? "")))
      .filter((s): s is CoverageSummary => !!s);
    if (!summaries.length) {
      missing.push("missing parseable coverage evidence for min_coverage");
    } else {
      missing.push(...checkCoverage(summaries[summaries.length - 1], rule.min_coverage));
    }
  }

  const artKinds = new Set(artifacts.map((a) => a.kind));
  for (const k of rule.artifacts ?? []) {
    if (!artKinds.has(k)) missing.push(`missing artifact kind: ${k}`);
  }

  // Independent review: review evidence must not come from the claim holder.
  if ((rule.evidence ?? []).includes("review") && claimAgent) {
    const independent = evidence.some((e) => e.kind === "review" && e.agent_id !== claimAgent);
    if (kinds.has("review") && !independent) {
      missing.push("review must come from an agent other than the claim holder");
    }
  }

  // TDD ordering: a failing test_run must precede the passing one.
  if (rule.tdd) {
    const runs = evidence.filter((e) => e.kind === "test_run").map((e) => e.created_at);
    const fails = evidence.filter((e) => e.kind === "test_run" && e.exit_code !== 0);
    const passes = evidence.filter((e) => e.kind === "test_run" && e.exit_code === 0);
    if (!fails.length || !passes.length) {
      missing.push("tdd requires a failing and a passing test_run");
    } else if (Math.min(...passes.map((e: any) => Date.parse(e.created_at))) <
               Math.max(...fails.map((e: any) => Date.parse(e.created_at)))) {
      missing.push("tdd ordering violated: passing test precedes a failing one");
    }
  }

  // Rubric additions — evaluated under rubric.enforcement, stacked on the
  // base rule's verdict. severity:"warn" checks annotate, never block.
  if (rdod) {
    for (const k of rdod.evidence ?? []) {
      if (!kinds.has(k)) rubricMissing.push(`missing evidence kind: ${k} (rubric)`);
    }
    for (const k of rdod.artifacts ?? []) {
      if (!artKinds.has(k)) rubricMissing.push(`missing artifact kind: ${k} (rubric)`);
    }
    if (rdod.tdd) {
      const fails = evidence.filter((e) => e.kind === "test_run" && e.exit_code !== 0);
      const passes = evidence.filter((e) => e.kind === "test_run" && e.exit_code === 0);
      if (!fails.length || !passes.length) {
        rubricMissing.push("tdd requires a failing and a passing test_run (rubric)");
      } else if (Math.min(...passes.map((e: any) => Date.parse(e.created_at))) <
                 Math.max(...fails.map((e: any) => Date.parse(e.created_at)))) {
        rubricMissing.push("tdd ordering violated: passing test precedes a failing one (rubric)");
      }
    }
    if (rdod.min_coverage !== undefined) {
      const summaries = evidence
        .filter((e) => e.kind === "coverage")
        .map((e) => (e.coverage as CoverageSummary | undefined) ?? parseCoverage(String(e.output ?? "")))
        .filter((s): s is CoverageSummary => !!s);
      if (!summaries.length) {
        rubricMissing.push("missing parseable coverage evidence for min_coverage (rubric)");
      } else {
        rubricMissing.push(...checkCoverage(summaries[summaries.length - 1], rdod.min_coverage).map(m => `${m} (rubric)`));
      }
    }
    // Programmatic checks: a matching evidence row must exist in the record —
    // proof from what was reported, not the agent's claim.
    for (const m of rdod.evidence_match ?? []) {
      let re: RegExp;
      try { re = new RegExp(m.pattern); } catch {
        warnings.push(`rubric evidence_match has invalid pattern: ${m.pattern}`);
        continue;
      }
      const field = m.field ?? "any";
      const hit = evidence.some((e) => e.kind === m.kind &&
        ((field !== "command" && re.test(String(e.output ?? ""))) ||
         (field !== "output" && re.test(String(e.command ?? "")))));
      if (!hit) {
        const msg = m.desc ?? `missing ${m.kind} evidence matching /${m.pattern}/`;
        if (m.severity === "warn") warnings.push(msg); else rubricMissing.push(msg);
      }
    }
  }

  const rubricEnforcement = rubric?.enforcement ?? policy.enforcement;
  const rubricBlocks = rubricMissing.length > 0 && rubricEnforcement === "block";
  if (rubricMissing.length && rubricEnforcement !== "block") warnings.push(...rubricMissing);
  const missing2 = [...missing, ...rubricMissing];
  const ok = missing2.length === 0;
  if (!ok && policy.enforcement === "observe") warnings.push(...missing);
  const blocked = (missing.length > 0 && policy.enforcement === "block") || rubricBlocks;
  return { ok: ok || !blocked, blocked, missing: missing2, warnings };
}

// Task templates: PRD/spec/scaffold prompts that seed a task's structure —
// AC scaffold, type, and the DoR checklist the triager must fill. Builtins
// cover the common shapes; a policy `templates` array adds or overrides by id.

export interface TaskTemplate {
  id: string;
  type?: string;
  description?: string;       // PRD/spec scaffold (markdown)
  ac_ids?: string[];          // acceptance-criteria scaffold ids
  dor_checklist?: string[];   // DoR items the triager completes before claiming
  prompt?: string;            // scaffold prompt for the agent picking the task up
}

export const BUILTIN_TEMPLATES: TaskTemplate[] = [
  {
    id: "feature",
    type: "feature",
    description: "## Problem\n\n\n## Proposed change\n\n\n## Out of scope\n",
    ac_ids: ["scope", "tests", "review"],
    dor_checklist: ["Problem statement is specific and bounded", "Acceptance criteria are testable", "Out-of-scope is explicit"],
  },
  {
    id: "bug",
    type: "bug",
    description: "## Steps to reproduce\n\n\n## Expected\n\n\n## Actual\n",
    ac_ids: ["repro", "fix", "regression"],
    dor_checklist: ["Reproduction is minimal and deterministic", "Expected vs actual stated", "Regression test identified"],
  },
  {
    id: "architecture",
    type: "architecture",
    description: "## Context\n\n\n## Decision\n\n\n## Consequences\n",
    ac_ids: ["context", "decision", "review"],
    dor_checklist: ["Forces and constraints listed", "Options considered with trade-offs", "Decision and consequences recorded"],
  },
  {
    id: "tdd",
    type: "tdd",
    description: "## Behaviour to implement\n",
    ac_ids: ["red", "green", "refactor"],
    dor_checklist: ["A failing test can be written first", "Success is observable", "Refactor target identified"],
  },
];

/** Builtin templates overlaid by policy-defined ones (policy wins on id). */
export function listTemplates(policy: Policy): TaskTemplate[] {
  const byId = new Map<string, TaskTemplate>();
  for (const t of BUILTIN_TEMPLATES) byId.set(t.id, t);
  for (const t of policy.templates ?? []) if (t?.id) byId.set(t.id, t);
  return [...byId.values()];
}

export function getTemplate(id: string, policy: Policy): TaskTemplate | undefined {
  return listTemplates(policy).find((t) => t.id === id);
}

export interface TemplateSeedArgs {
  template?: string;
  description?: string;
  ac_ids?: string[];
  type?: string;
}

/** Expand a named template into the task fields it seeds. Caller-supplied
 *  values win: an explicit ac_ids list or type is never overwritten. */
export function expandTemplate<T extends TemplateSeedArgs>(args: T, policy: Policy): { args: T; error?: string } {
  if (!args.template) return { args };
  const t = getTemplate(args.template, policy);
  if (!t) return { args, error: `unknown template: ${args.template}` };

  const parts: string[] = [];
  if (args.description) parts.push(args.description);
  if (t.description) parts.push(t.description.trimEnd());
  if (t.dor_checklist?.length) {
    parts.push(["## Definition of Ready", ...t.dor_checklist.map((c) => `- [ ] ${c}`)].join("\n"));
  }
  if (t.prompt) parts.push(`> ${t.prompt}`);

  return {
    args: {
      ...args,
      type: args.type ?? t.type,
      ac_ids: args.ac_ids?.length ? args.ac_ids : [...(t.ac_ids ?? [])],
      description: parts.join("\n\n"),
    },
    error: undefined,
  };
}

/** gh-436 Metewright adapter policy. Disabled when the block is absent —
 *  capacity observations are ingested but never gate dispatch. */

/** gh-126 pull-through dispatch policy. Disabled when the block is absent. */
const RESET_DEFERRAL_DISABLED = { threshold: 0, horizon_minutes: 0, urgent_below_priority: 2 };

function resetDeferralFrom(raw: DispatchRule["reset_deferral"]): { threshold: number; horizon_minutes: number; urgent_below_priority: number } {
  if (!raw || typeof raw !== "object") return { ...RESET_DEFERRAL_DISABLED };
  const threshold = Number(raw.threshold);
  const horizon = Number(raw.horizon_minutes);
  const urgent = Number(raw.urgent_below_priority);
  return {
    threshold: Number.isFinite(threshold) && threshold > 0 ? threshold : 0,
    horizon_minutes: Number.isFinite(horizon) && horizon > 0 ? horizon : 360,
    urgent_below_priority: Number.isFinite(urgent) ? Math.floor(urgent) : 2,
  };
}

export function getDispatchPolicy(policy: Policy = loadPolicy()): Required<Omit<DispatchRule, "scoring" | "timeouts" | "lanes">> & { workspaces: Record<string, string>; scoring: DispatchScoring; timeouts: Record<string, number>; lanes: LanePolicy } {
  const d = policy.dispatch;
  if (!d || typeof d !== "object") return { enabled: false, default_workspace: "", workspaces: {}, harness_order: [], free_fallback: [], scoring: dispatchScoring(undefined), review_first: false, review_wip_limit: 0, timeouts: {}, reset_deferral: { ...RESET_DEFERRAL_DISABLED }, lanes: {} };
  const reviewFirst = d.review_first !== false;
  const scoring = dispatchScoring(d.scoring);
  if (!reviewFirst && d.scoring?.review_boost === undefined) scoring.review_boost = 0;
  return {
    enabled: d.enabled !== false,
    default_workspace: typeof d.default_workspace === "string" ? d.default_workspace : "",
    workspaces: d.workspaces && typeof d.workspaces === "object" ? d.workspaces : {},
    harness_order: Array.isArray(d.harness_order) ? d.harness_order.filter(h => typeof h === "string") : [],
    free_fallback: Array.isArray(d.free_fallback) ? d.free_fallback.filter(h => typeof h === "string") : ["devin", "cmdc", "command-code", "opencode"],
    scoring,
    review_first: reviewFirst,
    review_wip_limit: typeof d.review_wip_limit === "number" && d.review_wip_limit > 0 ? Math.floor(d.review_wip_limit) : 0,
    timeouts: d.timeouts && typeof d.timeouts === "object" ? d.timeouts as Record<string, number> : {},
    reset_deferral: resetDeferralFrom(d.reset_deferral),
    lanes: lanePolicyFrom(d.lanes),
  };
}

/** gh-332 defaults: S 30m, M 1h, L 2h, XL 4h. Unknown estimates get M. */
export const LAUNCH_TIMEOUT_DEFAULTS: Readonly<Record<string, number>> = { S: 1800, M: 3600, L: 7200, XL: 14400 };
/** Protocol ceiling for node_spec.timeout_seconds (node-protocol schema max). */
export const LAUNCH_TIMEOUT_MAX_SECONDS = 14400;

/** Seconds a launch-agent job for a task of this estimate may run. */
export function launchTimeoutSeconds(estimate: string | null | undefined, policy: Policy = loadPolicy()): number {
  const raw = policy.dispatch?.timeouts;
  const table: Record<string, number> = { ...LAUNCH_TIMEOUT_DEFAULTS };
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      const n = Math.floor(Number(v));
      if (Number.isFinite(n) && n > 0) table[k.toUpperCase()] = n;
    }
  }
  const key = String(estimate ?? "").toUpperCase();
  const secs = table[key] ?? table.M ?? LAUNCH_TIMEOUT_DEFAULTS.M;
  return Math.max(60, Math.min(LAUNCH_TIMEOUT_MAX_SECONDS, secs));
}

export function getModelRouting(policy: Policy = loadPolicy()): Required<Omit<ModelRoutingRule, "rules" | "models" | "flags">> & Pick<ModelRoutingRule, "rules" | "models" | "flags"> {
  const m = policy.model_routing;
  if (!m || typeof m !== "object") return { enabled: false, default_tier: "standard", rules: [], models: {}, flags: {} };
  return {
    enabled: m.enabled !== false,
    default_tier: typeof m.default_tier === "string" && m.default_tier ? m.default_tier : "standard",
    rules: Array.isArray(m.rules) ? m.rules : [],
    models: m.models && typeof m.models === "object" ? m.models : {},
    flags: m.flags && typeof m.flags === "object" ? m.flags : {},
  };
}

/** Resolve the model tier for a task from model_routing rules. First matching
 *  rule wins; fields present on a rule must all match (paths rules are skipped —
 *  tasks carry no path set at dispatch time). */
export function tierForTask(
  task: { type?: string; estimate?: string; ac_count?: number; review_kind?: string },
  routing = getModelRouting(),
): string {
  for (const r of routing.rules ?? []) {
    if (!r?.tier) continue;
    if (r.paths?.length) continue;
    if (r.type?.length && !r.type.includes(task.type ?? "")) continue;
    if (r.estimate?.length && !r.estimate.includes(task.estimate ?? "")) continue;
    if (r.review_kind?.length && !r.review_kind.includes(task.review_kind ?? "")) continue;
    if (r.min_ac != null && (task.ac_count ?? 0) < r.min_ac) continue;
    return r.tier;
  }
  return routing.default_tier;
}

/** Concrete model + CLI flag for a harness at a tier. `*` entries apply to any
 *  harness without an explicit row; flag is omitted when the harness takes no
 *  model flag (flag shipped in the job spec, applied node-side). */
export function modelForHarness(
  routing: ReturnType<typeof getModelRouting>,
  harness: string,
  tier: string,
): { tier: string; model?: string; model_flag?: string } {
  const table = routing.models?.[harness] ?? routing.models?.["*"];
  const model = table?.[tier] ?? table?.[routing.default_tier];
  const flag = routing.flags?.[harness] ?? routing.flags?.["*"];
  return model ? { tier, model, ...(flag ? { model_flag: flag } : {}) } : { tier };
}
