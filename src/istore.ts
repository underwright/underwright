// The control-plane store contract. Call sites always `await` results;
// implementations may be sync (SQLite) or async (Postgres/Lakebase).

import type { NodeEnrollmentInput, NodePolicy, NodePrincipal, NodeError, NodeEnrollment, NodeSpec, NodeAuthContext } from "./node-protocol.js";

type Awaitable<T> = T | Promise<T>;

export type TaskStatus = "open" | "claimed" | "in_review" | "done" | "blocked";

export type TaskType = "feature" | "bug" | "deploy" | "architecture" | "docs" | "tdd" | "triage" | "review" | string;

export interface CreateTaskArgs {
  title: string; description?: string; spec_ref?: string; ac_ids?: string[];
  priority?: number; ownership?: object; created_by?: string; id?: string;
  blocked_by?: string[];
  type?: TaskType;
  severity?: "low" | "normal" | "high" | "critical";
  estimate?: "S" | "M" | "L" | "";
  template?: string;   // task template id — expands AC scaffold, type, DoR checklist
  review_of?: string;  // subject task; creates a review task linked to it
  review_kind?: "code" | "design";
}

export type AgentBackend = "raw" | "omnigent";

export interface AgentJobSpec {
  executable: string;
  args: string[];
  prompt: string; // {{task_id}}, {{agent_id}}, {{host}}, {{job_id}}
  /** Harness name for the omnigent backend; defaults to the executable basename. */
  harness?: string;
  /** "omnigent" launches through `omni run`; unset (or "raw") runs the CLI directly. */
  backend?: AgentBackend;
  /** Remote omnigent server URL, passed as `omni run --server`. */
  server?: string;
}
export interface SubmitJobArgs {
  task_id?: string; agent_id: string; type: string; command?: string;
  host?: string; target_agent_id?: string; agent?: AgentJobSpec;
}

export interface SubmitNodeTaskArgs {
  /** Omit to route to the best eligible approved node (policy + capabilities). */
  target_node_id?: string;
  node_spec: NodeSpec;
  task_id?: string;
  agent_id?: string;
  dedupe_key?: string;
  retry_of?: string;
}

/** Row shape for intake-lane visibility (gh-292). */
export interface IntakeTaskRow {
  id: string;
  title: string;
  status: string;
  estimate: string;
  ac_ids: string | string[];
  spec_ref: string | null;
  updated_at: string | Date;
  claimed_by: string | null;
  lease_expires: string | Date | null;
  evidence_count: number;
}

/** Finished-job row the failure watch classifies (gh-322). */
export interface WatchCandidate {
  id: string; task_id: string; type: string; status: string;
  result: string; outcome_reason: string | null;
  /** agent_spec JSON of the job — the quota-failover path needs it to resubmit. */
  agent_spec: string | null;
}

/** Per-task row for the unblock watch pass (gh-322). */
export interface BlockedTaskSnapshot {
  id: string; title: string; updated_at: string | Date; content: string;
  deps_done: number; last_reopen: string | Date | null;
}

/** Agent-job counts for the watch budget gate (gh-322). */
export interface WatchBudgetStats { inflight: number; jobs_today: number; halts_notified: string[] }

/** Agent-job counts inside a rolling window for the rate/failure brake (gh-322). */
export interface WatchRateStats { jobs: number; finished: number; failed: number }

export interface DigestArgs {
  since?: string;
  to_agent?: string;
  to?: string;
  from_agent?: string;
}

export interface DigestResult {
  since: string;
  generated_at: string;
  counts: {
    tasks_created: number;
    tasks_completed: number;
    tasks_claimed: number;
    tasks_released: number;
    claims_reclaimed: number;
    tasks_unblocked: number;
    jobs_submitted: number;
    jobs_finished: number;
    artifacts_posted: number;
    evidence_reported: number;
    messages_sent: number;
    total_events: number;
  };
  tasks_created: { id: string; title: string; actor: string; created_at: string }[];
  tasks_completed: { id: string; title: string; actor: string; created_at: string }[];
  tasks_claimed: { id: string; title: string; actor: string; created_at: string }[];
  tasks_released: { id: string; title: string; actor: string; created_at: string }[];
  claims_reclaimed: { id: string; title: string; agent_id: string; reopened: boolean; created_at: string }[];
  tasks_unblocked: { id: string; title: string; actor: string; blocker_id?: string; created_at: string }[];
  active_claims: { task_id: string; title: string; agent_id: string; lease_expires: string }[];
  board_totals: { open: number; claimed: number; in_review: number; blocked: number; done: number; total: number; in_review_undelivered: number };
  events: any[];
  summary: string;
  sent_to: string | null;
}

export interface IStore {
  createNodeEnrollment(a: NodeEnrollmentInput): Awaitable<NodeEnrollment | NodeError>;
  listNodeEnrollments(): Awaitable<any[]>;
  approveNodeEnrollment(id: string, code: string, policy: NodePolicy, actor: string): Awaitable<any>;
  rejectNodeEnrollment(id: string, actor: string): Awaitable<any>;
  exchangeNodeEnrollment(id: string, secret: string): Awaitable<any>;
  listNodes(): Awaitable<any[]>;
  revokeNode(id: string, actor: string): Awaitable<any>;
  authenticateNode(token: string, sessionId?: string, context?: NodeAuthContext): Awaitable<NodePrincipal | NodeError>;
  startNodeSession(token: string, context?: NodeAuthContext): Awaitable<any>;
  submitNodeTask(a: SubmitNodeTaskArgs): Awaitable<any>;
  pollNodeJob(token: string, sessionId: string, waitSeconds?: number, signal?: AbortSignal, exclude?: string[]): Awaitable<any>;
  renewNodeJob(token: string, sessionId: string, jobId: string, leaseToken: string, result?: string): Awaitable<any>;
  finishNodeJob(token: string, sessionId: string, jobId: string, leaseToken: string, status: "done" | "failed", result: string, resultMetadata?: unknown): Awaitable<any>;
  sweepExpiredNodeJobs(): Awaitable<{ expired: string[]; retried?: string[]; graced?: string[] }>;
  nodeHeartbeat(token: string, sessionId: string, body?: { capabilities_version?: number; active_job_id?: string; active_job_ids?: string[]; phase?: string }): Awaitable<any>;
  putNodeCapabilities(token: string, sessionId: string, version: number, inventory: unknown): Awaitable<any>;

  issueNodeWorker(token: string, sessionId: string, jobId: string, leaseToken: string): Awaitable<any>;
  workerTool(token: string, name: string, args: Record<string, unknown>): Awaitable<any>;
  createTask(a: CreateTaskArgs): Awaitable<any>;
  listTemplates(): Awaitable<any[]>;
  getTask(id: string): Awaitable<any>;
  /** Summed token/cost usage across a task's finished jobs (gh-226). */
  taskUsage(id: string): Awaitable<any>;
  setTaskStatus(id: string, status: TaskStatus, actor: string): Awaitable<any>;
  linkTask(id: string, spec_ref: string): Awaitable<any>;
  listTasks(status?: TaskStatus): Awaitable<any[]>;
  /** Cheap id-only listing for sweeps — skips the per-task dependency joins. */
  listTaskIds(status: TaskStatus): Awaitable<string[]>;
  /** gh-286: move evidence-less in_review tasks to 'blocked'. */
  reconcileInReview(actor?: string): Awaitable<{ reconciled: string[] }>;
  claimTask(taskId: string, agentId: string, ttlSeconds?: number, scope?: object): Awaitable<any>;
  updateTask(id: string, patch: Partial<CreateTaskArgs>, actor: string): Awaitable<any>;
  releaseTask(taskId: string, agentId: string, scoped?: boolean): Awaitable<any>;
  renewLease(taskId: string, agentId: string, ttlSeconds?: number): Awaitable<any>;
  sweepExpiredClaims(): Awaitable<{ reclaimed: string[] }>;
  /** Reassign dispatcher "your next task" mail whose task is still unclaimed. */
  sweepIdleDispatches(): Awaitable<{ reassigned: string[]; logged: string[] }>;
  claimResources(resources: string[], agentId: string, taskId?: string, ttlSeconds?: number): Awaitable<any>;
  releaseResources(resources: string[], agentId: string): Awaitable<any>;
  checkLocks(resources: string[]): Awaitable<any[]>;
  sendMessage(to: string, from: string, body: string, taskId?: string): Awaitable<any>;
  inbox(agentId: string, unreadOnly?: boolean): Awaitable<any[]>;
  watchTask(agentId: string, taskId: string): Awaitable<any>;
  notifyWatchers(taskId: string, body: string): Awaitable<void>;
  log(entityType: string, entityId: string, action: string, actor: string, data?: unknown): Awaitable<void>;
  postArtifact(a: { task_id?: string; agent_id: string; kind: string; title?: string; content: string }): Awaitable<any>;
  recordProgress(a: { task_id: string; agent_id: string; status: string; summary: string; details?: string; operation_id?: string; job_id?: string; attempt_id?: string }): Awaitable<any>;
  listLedger(taskId: string, limit?: number): Awaitable<any[]>;
  importSpecKit(a: {
    path?: string;
    task_id?: string;
    agent_id: string;
    create_tasks?: boolean;
    documents?: { doc_type?: "constitution" | "spec" | "plan" | "tasks"; title?: string; content: string }[];
  }): Awaitable<any>;
  listArtifacts(taskId: string): Awaitable<any[]>;
  reportEvidence(a: {
    task_id: string; agent_id: string; kind: string; command?: string;
    exit_code?: number; output?: string; ac_ids?: string[];
  }): Awaitable<any>;
  getEvidence(taskId: string): Awaitable<any[]>;
  completeTask(taskId: string, agentId: string, scoped?: boolean): Awaitable<any>;
  registerHelper(a: { agent_id: string; path: string; symbol?: string; kind: string; summary: string }): Awaitable<any>;
  searchContext(query: string, kinds?: string[]): Awaitable<any[]>;
  submitJob(a: SubmitJobArgs): Awaitable<any>;
  nextJob(agentId: string, host?: string, ttlSeconds?: number): Awaitable<any>;
  finishJob(jobId: string, status: "done" | "failed", result: string, agentId: string, token: string): Awaitable<any>;
  renewJob(jobId: string, agentId: string, token: string, ttlSeconds?: number, result?: string): Awaitable<any>;
  getJob(id: string): Awaitable<any>;
  /**
   * Dialect-aware escape hatch (gh-322): raw SQL with `?` placeholders,
   * translated per backend (`?` → `$n` on Postgres). Callers outside the store
   * layer must use this instead of touching driver handles (`.db.prepare`,
   * `.sql`). Prefer a named method — raw SQL is for ops tooling the interface
   * does not cover yet, and is not portable beyond ANSI SQL + `?` params.
   */
  query(sql: string, params?: unknown[]): Awaitable<any[]>;
  /** Finished jobs the failure watch has not yet classified (see watch producer). */
  watchCandidates(lookbackMinutes: number, limit: number): Awaitable<WatchCandidate[]>;
  /**
   * True while the task's latest `blocked` event is newer than its latest
   * `updated` event. `actor` narrows to blocked events by that actor; null
   * counts any actor.
   */
  isWatchSkipListed(taskId: string, actor: string | null): Awaitable<boolean>;
  /** Snapshot of every blocked task for the unblock pass. */
  blockedTaskSnapshots(): Awaitable<BlockedTaskSnapshot[]>;
  /** Blocked artifacts the model router has not handled (needs-stronger-model). */
  modelEscalationCandidates(): Awaitable<{ id: string; task_id: string; content: string }[]>;
  /** agent_spec JSON of the task's most recent agent job, or null. */
  latestAgentSpec(taskId: string): Awaitable<string | null>;
  /** Agent-job counts for the watch budget gate: in flight now, created on `day` (UTC YYYY-MM-DD), halts already notified. */
  watchBudgetStats(day: string): Awaitable<WatchBudgetStats>;
  /** Agent-job counts inside a rolling window for the rate/failure brake. */
  watchRateStats(minutes: number): Awaitable<WatchRateStats>;
  board(): Awaitable<any>;
  digest(args?: string | DigestArgs): Awaitable<DigestResult>;
  /** All tasks with claim + evidence counts, for the intake digest (gh-292). Read-only. */
  intakeTasks(): Awaitable<IntakeTaskRow[]>;
  dashboard(eventsLimit?: number): Awaitable<any>;
  auditLog(limit?: number): Awaitable<any[]>;
  close(): Awaitable<void>;
}
