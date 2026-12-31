// The control-plane store contract. Call sites always `await` results;
// implementations may be sync (SQLite) or async (Postgres/Lakebase).

import type { CurateHelperArgs, GetHelperArgs, HarvestHelpersArgs, RegisterHelperArgs } from "./helper-library.js";
import type { FleetStatus } from "./fleet-status.js";
import type { OutboxDeliveryState, OutboxLease, OutboxPage, OutboxQuery } from "./outbox.js";
import type { EnrollTokenMintInput, NodeEnrollmentInput, NodePolicy, NodePrincipal, NodeError, NodeEnrollment, NodeSpec, NodeAuthContext, NodeOperationInput } from "./node-protocol.js";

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
  cluster?: string;    // batching key for shared-branch clustering (gh-85); usually from a cluster:<name> label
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
  /** Present when the store query includes them (executability DoR). */
  type?: string | null;
  blockers_json?: unknown;
}

export interface DigestArgs {
  since?: string;
  to_agent?: string;
  to?: string;
  from_agent?: string;
}

/** gh-796: blocked stock by class, transient cause, and age. */
export interface BlockedStock {
  total: number;
  by_class: { transient: number; needs_human: number; spec_gap: number; work: number; other: number };
  by_cause: { timeout: number; quota: number; lease_lost: number; harness: number };
  by_age: { lt_1d: number; d1_7: number; d7_30: number; gte_30d: number };
  /** Oldest parked transient auto-block, named until that stock is empty. */
  oldest_transient: { cause: string; task_id: string; title: string; age_days: number } | null;
}

/** gh-796: blocked-artifact inflow vs unblocked + reopened events in the digest window. */
export interface BlockedFlow {
  blocked: number;
  unblocked: number;
  reopened: number;
  /** (unblocked + reopened) / blocked. Null when nothing was blocked in the window. */
  ratio: number | null;
}

export interface TransientReprobeResult {
  reopened: { task_id: string; cause: string; reason: string }[];
  held: { task_id: string; cause: string; reason: string }[];
  skipped: number;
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
  /** gh-796: current blocked tasks by class and age, plus window flow. */
  blocked_stock: BlockedStock;
  blocked_flow: BlockedFlow;
  events: any[];
  summary: string;
  sent_to: string | null;
}

/** gh-754: velocity inputs (see src/velocity.ts computeVelocity). */
export interface VelocityTransition { id: string; action: string; actor: string | null; created_at: unknown }
export interface VelocityTask { id: string; estimate?: string | null; type?: string | null; status?: string | null; created_at?: unknown; updated_at?: unknown }
export interface VelocityInputs { transitions: VelocityTransition[]; tasks: VelocityTask[] }

/** gh-275: fleet activity facts the store can answer cheaply from the events table. */
export interface FleetActivity {
  jobs_done: number;
  jobs_failed: number;
  /** Most recent starvation_alert / starvation_recovered event, if any. */
  last_action: "starvation_alert" | "starvation_recovered" | null;
  last_at: string | null;
}

export interface DecisionOption {
  id: string;
  label: string;
  recommended?: boolean;
  details?: string;
}

export type DecisionStatus = "pending" | "decided" | "expired";
export type DecisionRecordedBy = "human" | "agent";

export interface AskDecisionArgs {
  task_id: string;
  question: string;
  options: DecisionOption[];
  recommended?: string; // option id
  expires_at?: string;
  default_option?: string; // option id
  gate?: string; // e.g. "decision_gate"
  supersedes?: string; // prior decision id
  decider?: string; // expected/named decider; enforced when present
  created_by: string;
}

export interface RecordDecisionArgs {
  decision_id: string;
  chosen_option: string;
  decider: string;
  source?: string; // e.g. "chat, 2026-12-24"
  recorded_by: DecisionRecordedBy;
  actor?: string; // audit actor; defaults to decider
}

export interface BackfillDecisionArgs {
  id: string;
  task_id: string;
  question: string;
  options: DecisionOption[];
  chosen_option: string;
  decider: string;
  decided_at: string;
  recorded_source: string;
  github_comment_url?: string | null;
  github_target?: string | null;
  created_by: string;
}

export interface DecisionRow {
  id: string;
  task_id: string;
  question: string;
  options: DecisionOption[];
  status: DecisionStatus;
  chosen_option: string | null;
  decider: string | null;
  expected_decider: string | null;
  decided_at: string | null;
  recorded_by: DecisionRecordedBy;
  recorded_source: string;
  expires_at: string | null;
  default_option: string | null;
  supersedes: string | null;
  gate: string;
  github_comment_url: string | null;
  github_target: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface IStore {
  createNodeEnrollment(a: NodeEnrollmentInput): Awaitable<NodeEnrollment | NodeError>;
  listNodeEnrollments(): Awaitable<any[]>;
  approveNodeEnrollment(id: string, code: string, policy: NodePolicy, actor: string): Awaitable<any>;
  rejectNodeEnrollment(id: string, actor: string): Awaitable<any>;
  exchangeNodeEnrollment(id: string, secret: string): Awaitable<any>;
  listNodes(): Awaitable<any[]>;
  /** gh-657: admin-minted single-node enrollment tokens (secret returned once). */
  mintNodeEnrollToken(input: EnrollTokenMintInput, actor: string): Awaitable<any>;
  listNodeEnrollTokens(): Awaitable<any[]>;
  revokeNodeEnrollToken(id: string, actor: string): Awaitable<any>;
  revokeNode(id: string, actor: string): Awaitable<any>;
  /** gh-755: pause/drain/resume by node id or unique name; audited. */
  setNodeOperationalState(ref: string, input: NodeOperationInput): Awaitable<any>;
  /** gh-755: heartbeat, operational state, jobs, capacity and work eligibility per node. */
  fleetStatus(): Awaitable<FleetStatus>;
  setNodePolicy(id: string, policy: NodePolicy, actor: string): Awaitable<any>;
  /** gh-279: fleet desired-build pin ('all_nodes_v1' scope). */
  setPinnedBuild(input: { version: string; actor: string; artifact_url?: string; artifact_sha256?: string; artifact_signature?: string }): Awaitable<any>;
  getPinnedBuild(): Awaitable<{ pin: any; nodes: any[] }>;
  authenticateNode(token: string, sessionId?: string, context?: NodeAuthContext): Awaitable<NodePrincipal | NodeError>;
  startNodeSession(token: string, context?: NodeAuthContext): Awaitable<any>;
  rotateNodeCredential(token: string, context?: NodeAuthContext): Awaitable<any>;
  submitNodeTask(a: SubmitNodeTaskArgs): Awaitable<any>;
  pollNodeJob(token: string, sessionId: string, waitSeconds?: number, signal?: AbortSignal, exclude?: string[]): Awaitable<any>;
  renewNodeJob(token: string, sessionId: string, jobId: string, leaseToken: string, result?: string): Awaitable<any>;
  finishNodeJob(token: string, sessionId: string, jobId: string, leaseToken: string, status: "done" | "failed", result: string, resultMetadata?: unknown): Awaitable<any>;
  sweepExpiredNodeJobs(): Awaitable<{ expired: string[]; retried?: string[]; graced?: string[] }>;
  /** gh-487: upsert one seat's observed state; a real transition logs the
   *  matching seat.* outbox event exactly once — steady state emits nothing. */
  recordSeatState(input: import("./seat-states.js").SeatStateInput): Awaitable<import("./seat-states.js").SeatStateResult>;
  /** gh-487: accept one metewright.observation-batch.v1 payload; dedups by
   *  idempotency_key, routes seat_state signals through recordSeatState. */
  ingestObservations(batch: { node?: string | null; observations?: any[]; actor?: string }): Awaitable<{ accepted: number; duplicates: number; seat_events: number }>;
  /** Fail queued jobs whose parent task has already closed; they can never produce useful work. */
  sweepClosedTaskJobs(): Awaitable<{ reaped: string[] }>;
  /** gh-796: reopen auto-blocks whose transient cause has cleared. needs-human and spec-gap stay parked. */
  sweepTransientBlocks(nowMs?: number): Awaitable<TransientReprobeResult>;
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
  renameTask(oldId: string, newId: string, actor: string): Awaitable<any>;
  /** Cheap id-only listing for sweeps — skips the per-task dependency joins. */
  listTaskIds(status: TaskStatus): Awaitable<string[]>;
  /** gh-286: move evidence-less in_review tasks to 'blocked'. */
  reconcileInReview(actor?: string): Awaitable<{ reconciled: string[] }>;
  claimTask(taskId: string, agentId: string, ttlSeconds?: number, scope?: object): Awaitable<any>;
  updateTask(id: string, patch: Partial<CreateTaskArgs>, actor: string): Awaitable<any>;
  /** gh-571: blocked → open when no unfinished blockers remain; audit `status:open`. */
  reopenTask(id: string, actor: string, reason?: string): Awaitable<any>;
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
  /** gh-326 pull cursor over the durable outbox: events with id > after, ascending. */
  listOutboxEvents(q?: OutboxQuery): Awaitable<OutboxPage>;
  /** Highest visible outbox id (0 when empty). */
  outboxHead(): Awaitable<number>;
  getOutboxDelivery(subscriber: string): Awaitable<OutboxDeliveryState | null>;
  /** gh-352: conditional write; false when the lease was lost or the cursor would regress. */
  saveOutboxDelivery(state: OutboxDeliveryState, lease?: OutboxLease): Awaitable<boolean>;
  acquireOutboxLease(init: OutboxDeliveryState, lease: OutboxLease): Awaitable<OutboxDeliveryState | null>;
  releaseOutboxLease(subscriber: string, owner: string): Awaitable<void>;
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
  /** gh-558 reuse library: register/update a helper; content-hash dedupe
   *  rejects a body already in the library (returns duplicate_of). */
  registerHelper(a: RegisterHelperArgs, opts?: { harvest?: boolean }): Awaitable<any>;
  /** Helper source + metadata; deprecated helpers only with include_deprecated. */
  getHelper(a: GetHelperArgs): Awaitable<any>;
  /** Helper metadata (no source); excludes deprecated unless status asks for it. */
  listHelpers(a?: { status?: string; limit?: number }): Awaitable<any[]>;
  /** Move a helper through candidate → curated → deprecated (audit-logged). */
  curateHelper(a: CurateHelperArgs): Awaitable<any>;
  /** Propose candidate helpers from a job's changed files. */
  harvestHelpers(a: HarvestHelpersArgs): Awaitable<any>;
  /** Done agent/node jobs finished since sinceIso (harvest sweep input). */
  recentFinishedJobs(sinceIso: string, limit?: number): Awaitable<any[]>;
  searchContext(query: string, kinds?: string[]): Awaitable<any[]>;
  submitJob(a: SubmitJobArgs): Awaitable<any>;
  nextJob(agentId: string, host?: string, ttlSeconds?: number): Awaitable<any>;
  finishJob(jobId: string, status: "done" | "failed", result: string, agentId: string, token: string): Awaitable<any>;
  renewJob(jobId: string, agentId: string, token: string, ttlSeconds?: number, result?: string): Awaitable<any>;
  getJob(id: string): Awaitable<any>;
  board(): Awaitable<any>;
  digest(args?: string | DigestArgs): Awaitable<DigestResult>;
  /** All tasks with claim + evidence counts, for the intake digest (gh-292). Read-only. */
  intakeTasks(): Awaitable<IntakeTaskRow[]>;
  dashboard(eventsLimit?: number): Awaitable<any>;
  auditLog(limit?: number): Awaitable<any[]>;
  /** gh-797: delete heartbeat/capabilities audit rows in batches. Node liveness
   *  is unchanged (it lives on the node row). Writes one audit/events/pruned
   *  event when any rows were removed. `done` is true when a batch came back
   *  short, meaning no noise rows remain. */
  pruneAuditNoise(actor: string, opts?: { batch?: number; maxBatches?: number }): Awaitable<{ deleted: number; batches: number; done: boolean }>;
  /** gh-275: job outcomes since `sinceIso` plus the latest starvation alert state. */
  fleetActivity(sinceIso: string): Awaitable<FleetActivity>;
  /** gh-754: read-only velocity inputs — task `status:%` events after
   *  sinceIso (callers re-filter; a backend may return a superset) plus every
   *  task's id/estimate/type/status/timestamps. Feeds computeVelocity. */
  velocityInputs(sinceIso: string): Awaitable<VelocityInputs>;
  /** gh-64: atomically claim one cadence slot for a scheduled activity.
   *  Returns true only for the single caller that inserted the receipt (and
   *  audit-logs `schedule/<name>/fired`); false when the slot already fired. */
  claimScheduleSlot(name: string, slot: string, actor: string, data?: unknown): Awaitable<boolean>;
  /** Record the outcome of a claimed slot and audit-log it. */
  finishScheduleSlot(name: string, slot: string, status: "done" | "failed", detail: unknown, actor: string): Awaitable<void>;
  /** Most recent receipt for a schedule name, or null. */
  lastScheduleFiring(name: string): Awaitable<{ name: string; slot: string; fired_at: string; status: string; detail: string | null } | null>;

  // ADR-0017: human decisions
  askDecision(a: AskDecisionArgs): Awaitable<any>;
  getDecision(id: string): Awaitable<DecisionRow | null>;
  listDecisions(taskId?: string): Awaitable<DecisionRow[]>;
  listPendingDecisions(taskId?: string): Awaitable<DecisionRow[]>;
  recordDecision(a: RecordDecisionArgs): Awaitable<any>;
  backfillDecision(a: BackfillDecisionArgs): Awaitable<any>;
  markDecisionMirrored(decisionId: string, url: string | null, target: string | null): Awaitable<any>;

  // gh-761: autonomy pause/freeze controls
  getAutonomyState(scope: string): Awaitable<{ scope: string; paused: boolean; reason: string | null; updated_by: string; updated_at: string } | null>;
  setAutonomyState(scope: string, paused: boolean, actor: string, reason?: string): Awaitable<{ scope: string; paused: boolean; reason: string | null; updated_by: string; updated_at: string }>;
  listAutonomyStates(): Awaitable<Array<{ scope: string; paused: boolean; reason: string | null; updated_by: string; updated_at: string }>>;
  close(): Awaitable<void>;
}
