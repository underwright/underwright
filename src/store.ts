import { LANE_INFLIGHT_SQL, LANE_INFLIGHT_TASKS_SQL, inflightMap, laneAtCap, laneRollup } from "./lanes.js";
import { nodeEnrollmentSchema, enrollTokenMintSchema, projectEnrollToken, ENROLL_TOKEN_LIST_SQL, ENROLL_TOKEN_PREFIX, ENROLL_TOKEN_APPROVAL_SECONDS, type EnrollTokenMintInput, pinnedBuildSchema, NODE_PIN_ALL, type PinnedBuild, nodePolicySchema, nodeHash, nodeSecret, nodeExpiry, nodeError, NODE_SCOPES, NODE_SESSION_SECONDS, NODE_LEASE_SECONDS, NODE_CREDENTIAL_TTL_SECONDS, NODE_POLL_MAX_WAIT, NODE_POLL_RETRY_MS, NODE_POLL_RETRY_MAX_MS, NODE_DISPATCH_THROTTLE_MS, NODE_STALE_MS, NODE_JOB_GRACE_MAX_MS, nodeJobGraceMs, nodeSpecSchema, nodeInventorySchema, boundNodeResult, nodeReceiptDigest, publicNodeJob, projectNode, sleepSignal, nodeSpecAllowed, nodeOutcomeReason, isHookOutcome, isoTimestamp, nodeAcceptsWork, nodeOperationalState, nodeOperationSchema, NODE_OPERATIONAL_AUDIT, resolveNodeRef, outOfRotationAgent, type NodeOperationInput, quotaAllows, selectNode, type NodeCandidate, type NodeEnrollmentInput, type NodePolicy, type NodePrincipal, type NodeError, nodeCredentialFingerprint, nodeAuthRetryAfterSeconds, NODE_AUTH_FAILURE_RESET_MS, smokeBlocks, type NodeAuthContext } from "./node-protocol.js";
import { buildFleetStatus, dorNodesFromRows, DOR_NODES_SQL, FLEET_JOBS_SQL, FLEET_LEASE_LOSS_SQL, FLEET_NODES_SQL, FLEET_RECENT_FAILURES_SQL, FLEET_TASKS_SQL, type FleetStatus } from "./fleet-status.js";
import { buildLeaseLostReport, isLeaseLostOutcome, shouldRequeueLeaseLost, withLeaseLostResumeSpec } from "./lease-lost.js";
import { checkConfigurePush, checkUpdatePush } from "./node-executors.js";
import { NODES_SCHEMA, NODE_OPERATIONAL_COLUMNS, SCHEDULE_FIRINGS_SCHEMA, SCHEMA, JOBS_SCHEMA, JOBS_INDEXES, HELPER_LIBRARY_COLUMNS, HELPERS_INDEXES, ARTIFACT_KIND_SQL, isArtifactKind, LEDGER_STATUSES, LEDGER_SCHEMA, OUTBOX_SCHEMA_SQLITE, AUDIT_NOISE_ACTIONS, AUDIT_NOISE_SQL, EVENTS_READ_INDEXES } from "./schema.js";
import { outboxRecordFor, rowToOutboxEvent, normalizeOutboxQuery, type OutboxQuery, type OutboxPage, type OutboxDeliveryState, type OutboxLease } from "./outbox.js";

import Database from "better-sqlite3";
import { resolveStoreSelection } from "./store-select.js";
import { buildHelperCandidates, checkRegisterHelper, helperContentHash, helperLanguage, helperModuleSpecifier, isHelperStatus, projectHelper, HELPER_STATUSES, type CurateHelperArgs, type GetHelperArgs, type HarvestHelpersArgs, type RegisterHelperArgs } from "./helper-library.js";
import { randomUUID } from "node:crypto";
import { loadPolicy, evaluateDoD, evaluateDoR, expandTemplate, listTemplates as allTemplates, getDispatcherPolicy, getDispatchPolicy, getModelRouting, getRubric, launchTimeoutSeconds, shouldReopenOnDepSatisfied, dorRequiresMappedWorkspace, type DispatcherPolicy, type RubricRule } from "./policy.js";
import { matchTaskToNode, rankDispatchCandidates, fillDispatchPool, DISPATCH_CANDIDATE_POOL, DISPATCH_CANDIDATE_WINDOW, DISPATCH_DEPS_SATISFIED_SQL, type DependencyEdge, buildLaunchSpec, launchableHarnesses, matchAttrs, pollOutcome, mergeObservedQuota, nodeInventoryBillingClass, pickResetDeferral, reopenSeatGates, repoFromSpecRef, formatEvidenceNotification, formatBlockerResolvedArtifact, BLOCKER_RESOLVED_TITLE_PREFIX, type DispatchTask, type DispatchMeta, type SkipReason } from "./node-dispatch.js";
import { failoverEnv, nextUntriedSeat, quotaRowKey, seatKeyOfEnv, seatNameOf, seatRosterFor, seatRowsLike, triedSeatsOfEnv } from "./seats.js";
import { isLiveSeatState, isSeatState, seatRemediationHint, seatTransitionAction, type SeatStateInput, type SeatStateResult } from "./seat-states.js";
import { aggregateProviders, classifyFailure, classifyJobOutcome, isStrikeExemptOutcome, parseResetAt } from "./provider-health.js";
import { anotherNodeCanRun, isTripped, laterIso, nextFailureCount, normalizeErrorSignature, normalizeSignatureRow, openHarnessesByNode, planSignatureDispatch, priorFromJob, signatureBreaks, signatureDeferUntil, signatureReason, smokeClearsSignature, SIGNATURE_TRIP, type SignatureBoard, type SignaturePlan } from "./error-signature.js";
import { resolveCapacityProvider, capacityRoster, reportJobFailure, isoTimestampOrUndefined, type CapacitySnapshot } from "./capacity.js";
import { telemetry } from "./telemetry.js";
import { crossTaskAllowed, groomPatch, selfPatch, groomSubjects, workerScope } from "./worker-scope.js";
import { groomExitGate, indexBlockerChain, GROOM_TYPE } from "./groom.js";
import { parseCoverage } from "./coverage.js";
import { undeliveredSql, UNDELIVERED_IN_REVIEW_ERROR, SWEEPER_ACTOR, sweeperCompletionGate } from "./delivery.js";
import { chooseReassignAgent, chooseReviewer, DISPATCHER_AGENT, implementerFromRecords, isSystemActor, leaseActive, linkedReviewArgs, nextTaskMessage, overCap, reviewIndependenceError, taskIdFromNextTaskMessage } from "./dispatcher.js";
import { foldHeadSha } from "./review-sha.js";
import { autonomyPaused } from "./autonomy.js";
import { dependencyRefCandidates } from "./dep-refs.js";
import { autoBlockContent, BLOCKED_ARTIFACTS_SQL, runTransientReprobe, TRANSIENT_REPROBE_ACTOR } from "./blocked-reprobe.js";
import { buildDigest, normalizeDigestArgs, normalizeTimestamp, resolveSinceTimestamp, sendHumanNotification } from "./digest.js";
import { STARVATION_ENTITY, STARVATION_ENTITY_ID } from "./starvation.js";
import { importSpecKit, type ImportSpecKitArgs } from "./speckit.js";
import { extractUsage, parseResultJson, sumUsage, withUsage } from "./usage.js";
import type { FleetActivity, IStore, CreateTaskArgs, SubmitJobArgs, SubmitNodeTaskArgs, DigestArgs, DigestResult, IntakeTaskRow, TransientReprobeResult } from "./istore.js";
import type { VelocityInputs } from "./istore.js";
import type { SymbolRec, RefRec } from "./codeindex.js";

export type { TaskStatus } from "./istore.js";
import type { TaskStatus } from "./istore.js";
import { PgStore } from "./pstore.js";

/** gh-253: slow synchronous query threshold — read once; the wedge postmortem
 *  needs the culprit log lines, not per-query env parsing overhead. */
const SLOW_QUERY_MS = Number(process.env.UNDERWRIGHT_SLOW_QUERY_MS ?? 500);

export class SqliteStore implements IStore {
  private db: Database.Database;
  private lastDispatchAttempt = new Map<string, number>();
  private lastPollWrite = new Map<string, number>();
  private lastJobSweep = 0;
  private stmtCache = new Map<string, Database.Statement>();

  private nodeTransaction(work: (s: SqliteStore) => any): any {
    // gh-253: synchronous sqlite work blocks the HTTP loop — time the big
    // writes so a wedge names its culprit instead of just timing out.
    const t0 = Date.now();
    try {
      return this.db.transaction(() => work(this))();
    } finally {
      const ms = Date.now() - t0;
      if (ms > 1000) console.error(`[underwright] slow nodeTransaction: ${ms}ms`);
    }
  }
  private nodeQuery(query: string, params: any[] = []): any[] {
    let statement = this.stmtCache.get(query);
    if (!statement) { statement = this.db.prepare(query); this.stmtCache.set(query, statement); }
    // gh-253: every synchronous query is timed; over the threshold the log
    // names the query shape so a wedged event loop can be tied to its
    // culprit. The cost is two Date.now() calls — noise next to sqlite itself.
    const slowMs = SLOW_QUERY_MS;
    const t0 = Date.now();
    try {
      if (statement.reader) return statement.all(...params);
      statement.run(...params);
      return [];
    } catch (error) {
      // gh-682: a sqlite error used to propagate with no line naming the query
      console.error(`[underwright] sqlite query failed: ${error instanceof Error ? error.message : error} — ${query.replace(/\s+/g, ' ').slice(0, 160)}`);
      throw error;
    } finally {
      const ms = Date.now() - t0;
      if (ms > slowMs) console.error(`[underwright] slow query: ${ms}ms — ${query.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }

  /** Timed read for the direct-prepare paths (board/dashboard). Same slow-log
   *  contract as nodeQuery but with .all/.get shapes and per-call statements
   *  for parameterized IN batches that cannot be cached by query text. */
  private timedRead(kind: 'all' | 'get', query: string, params: any[] = []): any {
    const slowMs = SLOW_QUERY_MS;
    const t0 = Date.now();
    try {
      return kind === 'all' ? this.db.prepare(query).all(...params) : this.db.prepare(query).get(...params);
    } catch (error) {
      console.error(`[underwright] sqlite query failed: ${error instanceof Error ? error.message : error} — ${query.replace(/\s+/g, ' ').slice(0, 160)}`);
      throw error;
    } finally {
      const ms = Date.now() - t0;
      if (ms > slowMs) console.error(`[underwright] slow query: ${ms}ms — ${query.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }

  private nodeAudit(id: string, action: string, actor = 'node-protocol', data: unknown = {}) {
    this.log('node', id, action, actor, data);
  }

  /** gh-487: upsert one seat's observed state; a real transition logs the
   *  matching seat.* outbox event exactly once — steady-state writes emit
   *  nothing, and a first sighting establishes the baseline silently. */
  recordSeatState(input: SeatStateInput): SeatStateResult {
    const account = input.account ?? "";
    const node = input.node ?? "";
    const now = new Date().toISOString();
    const observedAt = input.observed_at ?? now;
    const prior = (
      this.nodeQuery(
        "SELECT state FROM seat_states WHERE provider=? AND account_key=? AND seat=? AND node=?",
        [input.provider, account, input.seat, node],
      ) as { state: string }[]
    )[0]?.state ?? null;
    this.nodeQuery(
      `INSERT INTO seat_states(provider,account_key,seat,node,state,observed_at,detail,updated_at,facts,doc,observation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(provider,account_key,seat,node) DO UPDATE SET state=excluded.state,
         observed_at=excluded.observed_at, detail=excluded.detail, updated_at=excluded.updated_at,
         facts=excluded.facts, doc=excluded.doc, observation_id=excluded.observation_id`,
      [input.provider, account, input.seat, node, input.state, observedAt, input.detail ?? null, now,
       input.facts ?? null, input.doc ?? null, input.observation_id ?? null],
    );
    const action = seatTransitionAction(prior, input.state);
    const seatId = `${input.provider}:${account}:${input.seat}:${node}`;
    const actor = input.actor ?? "metewright-ship";
    if (action) {
      this.log("seat", seatId, action, actor, {
        provider: input.provider, account: input.account ?? null, seat: input.seat, node: input.node ?? null,
        from_state: prior, to_state: input.state, observed_at: observedAt, detail: input.detail ?? null,
      });
    }
    // gh-566: persist the return-to-rotation estimate beside the seat row.
    // A down seat carrying a new/revised future ETA emits seat.returning; a
    // live report clears the estimate and emits seat.returned.
    const returnsAt = typeof input.returns_at === "string" && Number.isFinite(Date.parse(input.returns_at))
      && Date.parse(input.returns_at) > Date.parse(observedAt) ? input.returns_at : null;
    const confidence = input.confidence == null ? null : String(input.confidence);
    const priorEta = (
      this.nodeQuery(
        "SELECT returns_at FROM seat_return_estimates WHERE provider=? AND account_key=? AND seat=? AND node=?",
        [input.provider, account, input.seat, node],
      ) as { returns_at: string }[]
    )[0]?.returns_at ?? null;
    if (returnsAt && !isLiveSeatState(input.state)) {
      this.nodeQuery(
        `INSERT INTO seat_return_estimates(provider,account_key,seat,node,returns_at,confidence,observed_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(provider,account_key,seat,node) DO UPDATE SET returns_at=excluded.returns_at,
           confidence=excluded.confidence, observed_at=excluded.observed_at, updated_at=excluded.updated_at`,
        [input.provider, account, input.seat, node, returnsAt, confidence, observedAt, now],
      );
      if (returnsAt !== priorEta) {
        this.log("seat", seatId, "returning", actor, {
          provider: input.provider, account: input.account ?? null, seat: input.seat, node: input.node ?? null,
          to_state: input.state, returns_at: returnsAt, confidence, observed_at: observedAt,
        });
      }
    } else if (priorEta) {
      this.nodeQuery(
        "DELETE FROM seat_return_estimates WHERE provider=? AND account_key=? AND seat=? AND node=?",
        [input.provider, account, input.seat, node],
      );
      if (isLiveSeatState(input.state)) {
        this.log("seat", seatId, "returned", actor, {
          provider: input.provider, account: input.account ?? null, seat: input.seat, node: input.node ?? null,
          to_state: input.state, was_returns_at: priorEta, observed_at: observedAt,
        });
      }
    }
    this.syncSeatRemediation(input, account, node, observedAt);
    return { prior, state: input.state, event: action ? `seat.${action}` : null };
  }

  /** gh-488: an expired seat is a fixable human task — keep exactly one open
   *  seat-auth task per seat identity while it reports expired, and close it
   *  with an evidence artifact when the seat reports anything else. A manual
   *  close while still expired reopens on the next report, which is the point:
   *  the seat still needs re-auth. */
  private syncSeatRemediation(input: SeatStateInput, account: string, node: string, observedAt: string) {
    const identity = `${input.provider}:${account}:${input.seat}:${node}`;
    const title = `seat-auth: ${input.provider}/${account || "-"}/${input.seat}${node ? ` @ ${node}` : ""}`;
    const open = this.nodeQuery(
      "SELECT id FROM tasks WHERE title=? AND status IN ('open','claimed','in_review','blocked')", [title],
    ) as { id: string }[];
    const actor = input.actor ?? "metewright-ship";
    if (input.state === "expired") {
      if (open.length) return;
      this.createTask({
        title, type: "ops", severity: "normal", estimate: "S", created_by: actor,
        description:
          `Seat \`${identity}\` reports \`expired\` auth (observed ${observedAt}` +
          `${input.detail ? `, reason: ${input.detail}` : ""}). ` +
          `Remediation: ${seatRemediationHint(input.provider)}. ` +
          `This task auto-closes when the seat reports a non-expired state.`,
      });
      return;
    }
    for (const t of open) {
      this.setTaskStatus(t.id, "done", actor);
      this.postArtifact({
        task_id: t.id, agent_id: actor, kind: "note", title: "seat recovered",
        content: `Seat \`${identity}\` now reports \`${input.state}\` (observed ${observedAt}); closing remediation task.`,
      });
    }
  }

  /** gh-487: accept one metewright.observation-batch.v1 payload. Dedups by
   *  idempotency_key so a retried ship lands each observation once; seat_state
   *  signals flow through recordSeatState for transition events. */
  ingestObservations(batch: { node?: string | null; observations?: any[]; actor?: string }): {
    accepted: number; duplicates: number; seat_events: number;
  } {
    let accepted = 0, duplicates = 0, seat_events = 0;
    const now = new Date().toISOString();
    for (const obs of batch.observations ?? []) {
      const key = obs?.idempotency_key;
      if (typeof key === "string" && key) {
        const seen = this.nodeQuery("SELECT 1 AS x FROM observation_keys WHERE idempotency_key=?", [key]).length > 0;
        if (seen) { duplicates++; continue; }
        this.nodeQuery("INSERT INTO observation_keys(idempotency_key, received_at) VALUES (?,?)", [key, now]);
      }
      accepted++;
      const identity = obs?.identity ?? {};
      const node = identity?.observer?.node ?? batch.node ?? null;
      // gh-436: journal every accepted observation — the failure stream is
      // auditable and replayable by downstream consumers.
      const jid = (typeof obs?.observation_id === "string" && obs.observation_id) ? obs.observation_id
        : (typeof key === "string" && key) ? key : nodeHash(JSON.stringify(obs));
      const obsDoc = JSON.stringify(obs);
      this.nodeQuery(
        "INSERT INTO observation_journal(id,signal_type,provider,seat,observed_at,received_at,doc) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
        [jid, obs?.signal?.type ?? null, identity?.provider ?? null, identity?.seat ?? null, obs?.observed_at ?? null, now, obsDoc],
      );
      // gh-560: latest-observation projection for every signal type — parsed
      // facts + the raw doc — so account_details/failure_observation and any
      // future signal stay queryable without replaying the journal.
      this.nodeQuery(
        `INSERT INTO seat_signal_latest(provider,account_key,seat,node,signal_type,observed_at,unit,facts,doc,observation_id) VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(provider,account_key,seat,node,signal_type) DO UPDATE SET observed_at=excluded.observed_at,
           unit=excluded.unit, facts=excluded.facts, doc=excluded.doc, observation_id=excluded.observation_id`,
        [identity.provider ?? "", identity.account ?? "", identity.seat ?? "", node ?? "",
         obs?.signal?.type ?? "unknown", obs?.observed_at ?? now, obs?.signal?.unit ?? null,
         obs?.signal?.facts != null ? JSON.stringify(obs.signal.facts) : null, obsDoc, jid],
      );
      if (obs?.signal?.type === "quota_usage") {
        const facts = obs.signal?.facts ?? {};
        const windowKey = [obs.signal?.window?.duration, facts.limit_kind, facts.model].filter(Boolean).join("/") || "default";
        const used = typeof facts.used === "number" ? facts.used : null;
        const limit = typeof facts.limit === "number" ? facts.limit : null;
        // gh-560: percent_used is a real percent — absolute-unit rows (credits,
        // usd, quota_units) used to land their raw `used` here. Fall back to
        // `used` verbatim only for legacy percent-shaped facts with no limit.
        const percentUsed = used != null && limit != null && limit > 0 ? (used / limit) * 100 : used;
        this.nodeQuery(
          `INSERT INTO seat_quota_windows(provider,account_key,seat,node,window_key,percent_used,reset_at,observed_at,unit,used_value,limit_value,remaining,facts,doc,observation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(provider,account_key,seat,node,window_key) DO UPDATE SET percent_used=excluded.percent_used,
             reset_at=excluded.reset_at, observed_at=excluded.observed_at, unit=excluded.unit,
             used_value=excluded.used_value, limit_value=excluded.limit_value, remaining=excluded.remaining,
             facts=excluded.facts, doc=excluded.doc, observation_id=excluded.observation_id`,
          [identity.provider, identity.account ?? "", identity.seat, node ?? "", windowKey,
           percentUsed, facts.reset_at ?? null, obs.observed_at ?? now,
           obs.signal?.unit ?? null, used, limit, typeof facts.remaining === "number" ? facts.remaining : null,
           obs.signal?.facts != null ? JSON.stringify(facts) : null, obsDoc, jid],
        );
        continue;
      }
      if (obs?.signal?.type !== "seat_state") continue;
      const state = obs?.signal?.facts?.state;
      if (!isSeatState(state)) continue;
      const result = this.recordSeatState({
        provider: identity.provider, account: identity.account ?? null, seat: identity.seat,
        node,
        state, observed_at: obs.observed_at, detail: obs?.signal?.facts?.reason ?? null,
        returns_at: obs?.signal?.facts?.returns_at ?? obs?.signal?.facts?.reset_at ?? null,
        confidence: obs?.signal?.facts?.confidence ?? null,
        actor: batch.actor ?? "metewright-ship",
        facts: obs?.signal?.facts != null ? JSON.stringify(obs.signal.facts) : null,
        doc: obsDoc, observation_id: jid,
      });
      if (result.event) seat_events++;
    }
    return { accepted, duplicates, seat_events };
  }

  /** gh-489: today's invocation count for a billing-classed harness (UTC). */
  billingUsedToday(provider: string, now = Date.now()): number {
    const day = new Date(now).toISOString().slice(0, 10);
    return (this.nodeQuery("SELECT invocations FROM billing_usage WHERE provider=? AND day=?", [provider, day])[0] as { invocations: number } | undefined)?.invocations ?? 0;
  }

  /** gh-489: charge one invocation against today's counter; a crossing into
   *  the policy cap logs one billing_cap audit row. Returns the new count. */
  billingCharge(provider: string, now = Date.now()): number {
    const day = new Date(now).toISOString().slice(0, 10);
    this.nodeQuery(
      `INSERT INTO billing_usage(provider,day,invocations) VALUES (?,?,1)
       ON CONFLICT(provider,day) DO UPDATE SET invocations=invocations+1`,
      [provider, day],
    );
    const used = this.billingUsedToday(provider, now);
    const cap = getDispatcherPolicy().billing_daily_caps[provider];
    if (cap !== undefined && used === cap)
      this.log("harness", provider, "billing_cap", "dispatch", { cap, used, day });
    return used;
  }

  /** Write (or refresh) one provider_quota exhaustion row. */
  private markQuotaExhausted(key: string, resetsAt: string, jobId: string, kind: string) {
    this.nodeQuery(
      `INSERT INTO provider_quota(provider,state,resets_at,observed_at,source_job_id,reason) VALUES (?,?,?,?,?,?)
       ON CONFLICT(provider) DO UPDATE SET state=excluded.state, resets_at=excluded.resets_at,
         observed_at=excluded.observed_at, source_job_id=excluded.source_job_id, reason=excluded.reason`,
      [key, "exhausted", resetsAt, new Date().toISOString(), jobId, kind],
    );
  }

  /** Resubmit a quota-failed job on the next untried seat (gh-191). The copy
   *  carries the seat env (CODEX_HOME + tried list) and is deduped per source
   *  job so a finish can never fan out. Node jobs keep their target node —
   *  pre-queued delivery bypasses the formation-time quota gate, which is
   *  exactly why failover can engage while a provider-level mark stands. */
  private quotaFailover(jobId: string, job: any, spec: any, env: Record<string, unknown>, deadSeat: string | null, nextSeat: string): boolean {
    if (job?.type === "node" && spec?.kind !== "launch-agent") return false;
    if (job?.type !== "node" && !(spec?.executable && typeof spec?.prompt === "string")) return false;
    const dedupe = `failover:${jobId}`;
    const existing = (this.nodeQuery("SELECT id FROM jobs WHERE dedupe_key=? AND status IN ('queued','running')", [dedupe]) as { id: string }[])[0];
    if (existing) return true; // already failovered — still suppress the provider mark
    const nextSpec = JSON.stringify({ ...spec, env: failoverEnv(env, deadSeat, nextSeat) });
    const id = `job-${randomUUID().slice(0, 8)}`;
    if (job?.type === "node") {
      this.nodeQuery(
        `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,agent_spec,dedupe_key,retry_of)
         VALUES (?,?,?,'node','',?,?,?,?,?)`,
        [id, job.task_id ?? null, job.agent_id ?? null, job.target_node_id ?? null, nextSpec, nextSpec, dedupe, jobId],
      );
    } else {
      this.nodeQuery(
        `INSERT INTO jobs (id,task_id,agent_id,type,command,host,target_agent_id,agent_spec,dedupe_key,retry_of)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [id, job?.task_id ?? null, job?.agent_id ?? null, "agent", job?.command ?? "", job?.host ?? null, job?.target_agent_id ?? null, nextSpec, dedupe, jobId],
      );
    }
    this.log("job", id, "quota_failover", "health-monitor", { source_job_id: jobId, seat: seatNameOf(nextSeat), harness: spec?.harness ?? spec?.payload?.harness ?? null });
    return true;
  }

  /** Provider-level quota exhaustion observed from a finished job's result.
   *  Quota is per-account: a rate-limit or billing failure marks the provider
   *  exhausted fleet-wide until resets_at (parsed or a class default);
   *  a successful job clears the mark — the provider proved itself alive.
   *  gh-191: with a seat roster in policy, the dead seat is marked alone
   *  ('provider:seat') and the job is failovered onto the next untried seat;
   *  the provider-level mark lands only when the whole roster is spent — a
   *  dead seat must not read as a dead provider.
   *  Node-local breakage (auth/config: the harness never ran) quarantines
   *  the harness on THIS node with escalating retry_at backoff — a real
   *  session emits UW-RESULT, so its absence marks infra failure, not a
   *  task-level loss that happens to carry trigger words. */
  private observeProviderOutcome(jobId: string, agentId: string | null | undefined, status: string, result: string | null, nodeId?: string) {
    // The spec's harness id is the provider identity — agent_id is whoever
    // claimed the job (a dispatcher id like `uw-watch` for legacy-runner jobs),
    // which is not a provider.
    const job = (this.nodeQuery("SELECT agent_spec,node_spec,type,task_id,agent_id,target_node_id,host,target_agent_id,command,attempt_id,finished_at,started_at FROM jobs WHERE id=?", [jobId]) as any[])[0];
    let spec: any = null;
    try { spec = JSON.parse(job?.agent_spec || job?.node_spec || "null"); } catch { /* non-JSON spec */ }
    const provider = spec?.harness ?? spec?.payload?.harness ?? agentId?.split("@")[0];
    if (!provider) return;
    if (status === "done") {
      this.nodeQuery("DELETE FROM provider_quota WHERE provider=? OR provider LIKE ?", [provider, seatRowsLike(provider)]);
      if (nodeId) this.nodeQuery("DELETE FROM harness_health WHERE node_id=? AND harness=?", [nodeId, provider]);
      return;
    }
    if (status !== "failed") return;
    // gh-800: count identical environment signatures. Hook outcomes never
    // reach here; a UW-RESULT line means the harness actually ran.
    if (nodeId) this.recordErrorSignature(nodeId, provider, result ?? "", jobId);
    const kind = classifyFailure(result);
    if (kind) {
      const env = (spec?.env ?? {}) as Record<string, unknown>;
      // gh-574: the registered capacity-plane reporter owns outward failure
      // evidence (post + durable journal copy); no reporter → no-op.
      reportJobFailure({
        provider,
        seat: seatKeyOfEnv(env),
        node: nodeId ?? job?.target_node_id ?? null,
        result,
        kind,
        reset_at: parseResetAt(result ?? ""),
        job_id: jobId,
        attempt_id: typeof job?.attempt_id === "string" ? job.attempt_id : null,
        observed_at: isoTimestampOrUndefined(job?.finished_at),
      }, this);
    }
    if (kind === "rate_limit" || kind === "billing") {
      const resetsAt = parseResetAt(result ?? "")
        ?? new Date(Date.now() + (kind === "billing" ? 24 : 1.5) * 3_600_000).toISOString();
      const roster = seatRosterFor(provider, loadPolicy());
      const env = (spec?.env ?? {}) as Record<string, unknown>;
      const deadSeat = seatKeyOfEnv(env);
      if (roster.length) {
        if (deadSeat) this.markQuotaExhausted(quotaRowKey(provider, deadSeat), resetsAt, jobId, kind);
        // The dead seat counts as tried for choosing the next one, even though
        // the failing job's env could not know it yet.
        const withDead = deadSeat ? { ...env, UW_SEATS_TRIED: [...triedSeatsOfEnv(env), deadSeat].join(",") } : env;
        const next = nextUntriedSeat(withDead, roster);
        if (next && this.quotaFailover(jobId, job, spec, withDead, deadSeat, next)) return;
      }
      this.markQuotaExhausted(provider, resetsAt, jobId, kind);
      return;
    }
    if (kind === "other") {
      if (!nodeId || /UW-RESULT/.test(result ?? "")) return;
      const runtime = (job?.started_at && job?.finished_at)
        ? (Date.parse(String(job.finished_at)) - Date.parse(String(job.started_at))) / 1000
        : null;
      if (typeof runtime !== "number" || runtime >= 60) return;
      const prior = (this.nodeQuery("SELECT other_strikes, last_error FROM harness_health WHERE node_id=? AND harness=?", [nodeId, provider]) as { other_strikes: number; last_error: string }[])[0];
      const otherStrikes = (prior?.other_strikes ?? 0) + 1;
      const lastError = (result ?? "").split("\n").map(l => l.trim()).filter(Boolean).pop()?.slice(0, 200) ?? "";
      const errorMatches = lastError === prior?.last_error;
      if (otherStrikes >= 3 && errorMatches) {
        const retryAt = new Date(Date.now() + 15 * 60_000).toISOString();
        this.nodeQuery(
          `INSERT INTO harness_health(node_id,harness,state,other_strikes,retry_at,last_error,source_job_id,updated_at) VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT(node_id,harness) DO UPDATE SET state='broken', other_strikes=excluded.other_strikes, retry_at=excluded.retry_at,
             last_error=excluded.last_error, source_job_id=excluded.source_job_id, updated_at=excluded.updated_at`,
          [nodeId, provider, "broken", otherStrikes, retryAt, lastError, jobId, new Date().toISOString()],
        );
        this.log("harness", provider, "broken", "health-monitor", { node_id: nodeId, strikes: otherStrikes, retry_at: retryAt, kind, job_id: jobId });
        telemetry().event("dispatch.seat_quarantined", { node_id: nodeId, harness: provider, strikes: otherStrikes });
        return;
      }
      this.nodeQuery(
        `INSERT INTO harness_health(node_id,harness,state,other_strikes,last_error,source_job_id,updated_at) VALUES (?,?,'healthy',?,?,?,?)
         ON CONFLICT(node_id,harness) DO UPDATE SET other_strikes=excluded.other_strikes, last_error=excluded.last_error, source_job_id=excluded.source_job_id, updated_at=excluded.updated_at`,
        [nodeId, provider, otherStrikes, lastError, jobId, new Date().toISOString()],
      );
      return;
    }
    if (kind !== "auth" && kind !== "config") return;
    if (!nodeId || /UW-RESULT/.test(result ?? "")) return;
    const prior = (this.nodeQuery("SELECT strikes FROM harness_health WHERE node_id=? AND harness=?", [nodeId, provider]) as { strikes: number }[])[0];
    const strikes = (prior?.strikes ?? 0) + 1;
    const retryAt = new Date(Date.now() + Math.min(15 * 60_000 * Math.pow(2, Math.min(strikes - 1, 4)), 4 * 3_600_000)).toISOString();
    const lastError = (result ?? "").split("\n").map(l => l.trim()).filter(Boolean).pop()?.slice(0, 200) ?? "";
    this.nodeQuery(
      `INSERT INTO harness_health(node_id,harness,state,strikes,retry_at,last_error,source_job_id,updated_at) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(node_id,harness) DO UPDATE SET state='broken', strikes=excluded.strikes, retry_at=excluded.retry_at,
         last_error=excluded.last_error, source_job_id=excluded.source_job_id, updated_at=excluded.updated_at`,
      [nodeId, provider, "broken", strikes, retryAt, lastError, jobId, new Date().toISOString()],
    );
    this.log("harness", provider, "broken", "health-monitor", { node_id: nodeId, strikes, retry_at: retryAt, kind, job_id: jobId });
  }

  /** gh-556: snapshot of the capacity rows both providers read. SQL stays in
   *  the store; the provider implementations stay pure and backend-agnostic. */
  private capacitySnapshot(now = Date.now()): CapacitySnapshot {
    const policy = loadPolicy();
    const providerQuota = this.nodeQuery(
      "SELECT provider, state, resets_at, observed_at FROM provider_quota WHERE state='exhausted'", [],
    ) as CapacitySnapshot["providerQuota"];
    // gh-566: seat return estimates join each seat row so a dead seat past
    // its ETA reads as retired evidence, and ride the reset pool through
    // returnEstimates — at ETA the gate reopens and dispatch retries the seat
    // rather than waiting for a poll's luck.
    const seats = this.nodeQuery(
      `SELECT s.provider, s.account_key AS account, s.seat, s.node, s.state, s.observed_at, e.returns_at
       FROM seat_states s LEFT JOIN seat_return_estimates e
         ON e.provider=s.provider AND e.account_key=s.account_key AND e.seat=s.seat AND e.node=s.node`, [],
    ) as CapacitySnapshot["seats"];
    const windows = this.nodeQuery(
      "SELECT provider, account_key AS account, seat, node, window_key, percent_used, reset_at, observed_at FROM seat_quota_windows", [],
    ) as CapacitySnapshot["windows"];
    const returnEstimates = this.nodeQuery(
      "SELECT provider, returns_at FROM seat_return_estimates", [],
    ) as CapacitySnapshot["returnEstimates"];
    // gh-489: billing-capped harnesses read as exhausted until the UTC day
    // rolls — quotaAllows then gates them like any other exhausted window.
    const midnight = new Date(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z").getTime() + 86_400_000;
    const billingCaps: CapacitySnapshot["billingCaps"] = [];
    for (const [harness, cap] of Object.entries(getDispatcherPolicy(policy).billing_daily_caps)) {
      if (this.billingUsedToday(harness, now) >= cap) {
        billingCaps.push({ harness, resets_at: new Date(midnight).toISOString() });
      }
    }
    return { now, seats, windows, providerQuota, billingCaps, returnEstimates, roster: capacityRoster(policy) };
  }

  /** Providers currently observed-exhausted (reset window not yet passed).
   *  gh-191/gh-436/gh-489: job-result marks, spent seat rosters, billing caps
   *  and (for the Metewright provider) fresh pushed seat evidence all arrive
   *  through the configured CapacityProvider. */
  private observedExhaustedProviders(now = Date.now()): Map<string, { state: string; resets_at: string | null; observed_at?: string | null }> {
    return resolveCapacityProvider(loadPolicy()).quotaOverlay(this.capacitySnapshot(now));
  }

  /** gh-556: dispatch's only capacity read — attested caps with this provider's
   *  evidence applied. Harness health stays a separate local concern. */
  private capacityCapabilities(capabilitiesJson: string, now = Date.now()): string {
    return resolveCapacityProvider(loadPolicy()).applyToCapabilities(capabilitiesJson, this.capacitySnapshot(now));
  }

  /** gh-566: per-harness earliest future return-to-rotation ETA. Push path:
   *  gated providers (every fresh seat dead) get their earliest estimate
   *  from seat_return_estimates; pull path: the adapter's own
   *  exhausted-with-resets_at overlay rows. Used to park no_harness tasks
   *  on the earliest return instead of skipping them every poll. */
  private seatReturnEtas(now = Date.now()): Map<string, string> {
    return resolveCapacityProvider(loadPolicy()).returnEtas?.(this.capacitySnapshot(now), now) ?? new Map();
  }

  /** Harnesses quarantined on this node whose retry window hasn't passed.
   *  Expired windows drop out — the next match is the self-heal probe:
   *  success clears the row, another failure re-arms a longer backoff. */
  private observedBrokenHarnesses(nodeId: string, now = Date.now()): Map<string, { state: string; resets_at: string | null }> {
    const rows = this.nodeQuery(
      "SELECT harness, retry_at FROM harness_health WHERE node_id=? AND state='broken'", [nodeId],
    ) as { harness: string; retry_at: string | null }[];
    const m = new Map<string, { state: string; resets_at: string | null }>();
    for (const r of rows) {
      if (r.retry_at && Date.parse(r.retry_at) <= now) continue;
      m.set(r.harness, { state: "exhausted", resets_at: r.retry_at });
    }
    return m;
  }

  /** gh-800: persist one environment-signature failure. Two inside the
   *  rolling window trip the (node, harness) pair. */
  private recordErrorSignature(nodeId: string, harness: string, result: string, jobId: string) {
    if (!nodeId || !harness || /UW-RESULT/.test(result) || !signatureBreaks(result)) return;
    const sig = normalizeErrorSignature(harness, result);
    if (!sig) return;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const prior = (this.nodeQuery(
      "SELECT failures, last_at, window_start FROM error_signatures WHERE node_id=? AND harness=? AND signature=?",
      [nodeId, harness, sig.hash],
    ) as Array<{ failures: number; last_at: string; window_start: string }>)[0] ?? null;
    const next = nextFailureCount(prior ? { failures: Number(prior.failures), last_at: String(prior.last_at) } : null, nowMs);
    const tripped = isTripped(next.failures) ? 1 : 0;
    const windowStart = next.rolled ? now : String(prior?.window_start ?? now);
    this.nodeQuery(
      `INSERT INTO error_signatures(node_id,harness,signature,signature_text,failures,window_start,last_at,last_job_id,tripped)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(node_id,harness,signature) DO UPDATE SET
         signature_text=excluded.signature_text, failures=excluded.failures, window_start=excluded.window_start,
         last_at=excluded.last_at, last_job_id=excluded.last_job_id, tripped=excluded.tripped`,
      [nodeId, harness, sig.hash, sig.text, next.failures, windowStart, now, jobId, tripped],
    );
    this.log("harness", harness, tripped ? "signature_tripped" : "signature_recorded", "health-monitor", {
      node_id: nodeId, signature: sig.hash, reason: signatureReason(sig.text), failures: next.failures, job_id: jobId,
    });
  }

  /** gh-800: a passing smoke at least as new as the latest signature restores
   *  the pair and drops deferrals that named it. */
  private clearSignaturesOnSmoke(nodeId: string, harnesses: Array<{ id?: string; smoke?: { ok?: boolean; at?: string } }>) {
    for (const h of harnesses ?? []) {
      if (!h?.id || !h.smoke?.ok) continue;
      const newest = (this.nodeQuery(
        "SELECT MAX(last_at) AS last_at FROM error_signatures WHERE node_id=? AND harness=?",
        [nodeId, h.id],
      ) as Array<{ last_at: string | null }>)[0];
      const lastAt = newest?.last_at ? String(newest.last_at) : null;
      if (!smokeClearsSignature(h.smoke, lastAt)) continue;
      this.nodeQuery("DELETE FROM error_signatures WHERE node_id=? AND harness=?", [nodeId, h.id]);
      this.nodeQuery("DELETE FROM dispatch_deferrals WHERE harness=? AND reason LIKE 'error_signature:%'", [h.id]);
      this.log("harness", h.id, "signature_cleared", "capabilities", { node_id: nodeId, smoke_at: h.smoke.at ?? null });
    }
  }

  private loadSignatureBoard(): SignatureBoard {
    const rows = (this.nodeQuery(
      "SELECT node_id, harness, signature, signature_text, failures, last_at, tripped FROM error_signatures WHERE tripped<>0 OR failures>=?",
      [SIGNATURE_TRIP],
    ) as any[]).map(normalizeSignatureRow);
    const nodes = (this.nodeQuery(
      "SELECT id, capabilities_json, last_poll_at, last_seen_at FROM nodes WHERE state IN ('approved','draining')",
      [],
    ) as any[]).map(n => ({
      id: String(n.id),
      capabilities_json: typeof n.capabilities_json === "string" ? n.capabilities_json : JSON.stringify(n.capabilities_json ?? {}),
      seen_at: laterIso(n.last_poll_at, n.last_seen_at),
    }));
    return { rows, nodes };
  }

  private planForTask(nodeId: string, taskId: string, launchable: string[], backoff: ReadonlySet<string>, board: SignatureBoard, nowMs: number, allowOtherNodes: boolean): SignaturePlan {
    const priorRow = (this.nodeQuery(
      `SELECT target_node_id, agent_id, node_spec, result FROM jobs
       WHERE task_id=? AND type='node' AND status='failed' AND substr(COALESCE(outcome_reason,''),1,5)<>'hook_'
       ORDER BY finished_at DESC LIMIT 1`,
      [taskId],
    ) as any[])[0];
    const prior = priorRow ? priorFromJob({
      target_node_id: String(priorRow.target_node_id ?? ""),
      agent_id: String(priorRow.agent_id ?? ""),
      node_spec: typeof priorRow.node_spec === "string" ? priorRow.node_spec : JSON.stringify(priorRow.node_spec ?? {}),
      result: priorRow.result == null ? null : String(priorRow.result),
    }) : null;
    return planSignatureDispatch({
      nodeId,
      launchable,
      backoffAvoid: backoff,
      open: board.rows,
      prior,
      policy: loadPolicy(),
      otherNodeCanRun: allowOtherNodes && anotherNodeCanRun({
        selfId: nodeId,
        nodes: board.nodes,
        openByNode: openHarnessesByNode(board.rows, nowMs),
        harnessOrder: getDispatchPolicy().harness_order,
        nowMs,
      }),
      nowMs,
    });
  }

  /** Record quota state transitions per harness so exhaustion/recovery is
   *  queryable over time instead of only being the latest attestation. */
  private auditQuotaTransitions(nodeId: string, priorJson: string | null | undefined, harnesses: { id?: string; quota?: { state?: string; resets_at?: string } }[]) {
    const prior: Record<string, { state?: string; resets_at?: string }> = {};
    try {
      for (const h of JSON.parse(priorJson || "{}").harnesses ?? []) if (h?.id) prior[h.id] = h.quota ?? {};
    } catch { /* first attestation */ }
    for (const h of harnesses ?? []) {
      if (!h?.id) continue;
      const before = prior[h.id]?.state ?? "unattested";
      const after = h.quota?.state ?? "unknown";
      if (before === after) continue;
      const action = after === "exhausted" ? "quota_exhausted" : before === "exhausted" ? "quota_recovered" : "quota_changed";
      this.log("node", nodeId, action, "capabilities", { harness: h.id, from: before, to: after, resets_at: h.quota?.resets_at ?? null });
    }
  }

  private nodeRate(bucket: string, limit: number): boolean {
    const now = new Date().toISOString();
    const cutoff = new Date(Date.now() - 60000).toISOString();
    this.nodeQuery('DELETE FROM node_rate_limits WHERE window_start < ?', [cutoff]);
    const rows = this.nodeQuery(`INSERT INTO node_rate_limits(bucket,window_start,attempts) VALUES (?,?,1)
      ON CONFLICT(bucket) DO UPDATE SET attempts=node_rate_limits.attempts+1 RETURNING attempts`, [bucket, now]);
    return rows[0].attempts <= limit;
  }

  createNodeEnrollment(input: NodeEnrollmentInput): any {
    const parsed = nodeEnrollmentSchema.safeParse(input);
    if (!parsed.success) return nodeError('invalid enrollment', 400);
    return this.nodeTransaction(s => {
      const now = new Date().toISOString();
      s.nodeQuery('DELETE FROM node_enrollments WHERE expires_at < ?', [new Date(Date.now() - 86400000).toISOString()]);
      s.nodeQuery('DELETE FROM node_tokens WHERE expires_at < ?', [new Date(Date.now() - 86400000).toISOString()]);
      const { device_secret_hash, enroll_token, ...metadata } = parsed.data;
      const id = 'enroll-' + randomUUID();
      const code = nodeSecret().slice(0, 16).toUpperCase();
      if (enroll_token) {
        // gh-657: a minted token proves admin intent, so it gets its own rate
        // bucket (open-enrollment spam cannot starve it) and a longer approval
        // window. Single node: once approved/redeemed the token is spent; a
        // still-pending enrollment is replaced so a restarted container that
        // lost its device secret can re-enroll without a new token.
        if (!s.nodeRate('enrollment-token', 60)) return nodeError('enrollment limit reached', 429);
        const t = (s.nodeQuery('SELECT * FROM node_enroll_tokens WHERE secret_hash=?', [nodeHash(enroll_token)]))[0];
        const prior = t?.enrollment_id ? (s.nodeQuery('SELECT status FROM node_enrollments WHERE id=?', [t.enrollment_id]))[0] : undefined;
        if (!t || t.revoked_at || t.expires_at <= now || (prior && prior.status !== 'pending')) {
          s.nodeAudit(t?.id ?? 'enroll-token', 'enroll_token_refused');
          return nodeError('enrollment token refused', 401);
        }
        if (t.enrollment_id) s.nodeQuery("UPDATE node_enrollments SET status='rejected' WHERE id=? AND status='pending'", [t.enrollment_id]);
        const approvalBy = nodeExpiry(ENROLL_TOKEN_APPROVAL_SECONDS);
        const expires = approvalBy < t.expires_at ? approvalBy : t.expires_at;
        s.nodeQuery(`INSERT INTO node_enrollments(id,code_hash,device_secret_hash,metadata_json,status,expires_at)
          VALUES (?,?,?,?,'pending',?)`, [id, nodeHash(code), device_secret_hash, JSON.stringify({ ...metadata, enroll_token_id: t.id }), expires]);
        s.nodeQuery('UPDATE node_enroll_tokens SET enrollment_id=?, used_at=? WHERE id=?', [id, now, t.id]);
        s.nodeAudit(id, 'enrollment_created', 'node-protocol', { enroll_token_id: t.id });
        return { id, code, expires_at: expires, retry_after: 3, label: t.label };
      }
      const count = s.nodeQuery('SELECT COUNT(*) AS n FROM node_enrollments WHERE expires_at > ?', [now]);
      if (!s.nodeRate('enrollment-create', 30) || Number(count[0].n) >= 100) return nodeError('enrollment limit reached', 429);
      const expires = nodeExpiry(600);
      s.nodeQuery(`INSERT INTO node_enrollments(id,code_hash,device_secret_hash,metadata_json,status,expires_at)
        VALUES (?,?,?,?,'pending',?)`, [id, nodeHash(code), device_secret_hash, JSON.stringify(metadata), expires]);
      s.nodeAudit(id, 'enrollment_created');
      return { id, code, expires_at: expires, retry_after: 3 };
    });
  }

  listNodeEnrollments(): any[] {
    return this.nodeQuery(`SELECT id,metadata_json,status,expires_at,approved_by,approved_at,node_id,redeemed_at
      FROM node_enrollments ORDER BY expires_at DESC LIMIT 100`);
  }

  approveNodeEnrollment(id: string, code: string, policy: NodePolicy, actor: string): any {
    const parsed = nodePolicySchema.safeParse(policy);
    if (!parsed.success) return nodeError('invalid node policy', 400);
    return this.nodeTransaction(s => {
      if (!s.nodeRate('enrollment-approve', 60)) return nodeError('approval limit reached', 429);
      const e = (s.nodeQuery('SELECT * FROM node_enrollments WHERE id=?', [id]))[0];
      // gh-657: a live minted token stands in for the device code — the admin
      // approves the labeled token they issued, not a code read off a screen.
      const t = e ? (s.nodeQuery('SELECT id,label FROM node_enroll_tokens WHERE enrollment_id=? AND revoked_at IS NULL', [id]))[0] : undefined;
      if (!e || e.status !== 'pending' || e.expires_at <= new Date().toISOString() || (!t && nodeHash(code) !== e.code_hash)) {
        s.nodeAudit('enrollment', 'approval_denied', actor);
        return nodeError('enrollment unavailable', 409);
      }
      const node_id = 'node-' + randomUUID();
      const now = new Date().toISOString();
      s.nodeQuery(`INSERT INTO nodes(id,name,state,policy_json,created_at) VALUES (?,?,'approved',?,?)`,
        [node_id, t?.label ?? JSON.parse(e.metadata_json).name, JSON.stringify(parsed.data), now]);
      s.nodeQuery(`UPDATE node_enrollments SET status='approved',approved_by=?,approved_at=?,node_id=? WHERE id=?`, [actor, now, node_id, id]);
      s.nodeAudit(node_id, 'enrollment_approved', actor);
      return { node_id, status: 'approved' };
    });
  }

  rejectNodeEnrollment(id: string, actor: string): any {
    return this.nodeTransaction(s => {
      const rows = s.nodeQuery(`UPDATE node_enrollments SET status='rejected' WHERE id=? AND status='pending' RETURNING id`, [id]);
      s.nodeAudit(rows.length ? id : 'enrollment', rows.length ? 'enrollment_rejected' : 'rejection_denied', actor);
      return rows.length ? { id, status: 'rejected' } : nodeError('enrollment unavailable', 409);
    });
  }

  exchangeNodeEnrollment(id: string, secret: string): any {
    return this.nodeTransaction(s => {
      if (!s.nodeRate('enrollment-exchange', 240)) return nodeError('exchange limit reached', 429);
      const e = (s.nodeQuery('SELECT * FROM node_enrollments WHERE id=?', [id]))[0];
      if (!e || e.expires_at <= new Date().toISOString() || nodeHash(secret) !== e.device_secret_hash || !['pending','approved'].includes(e.status)) {
        s.nodeAudit('enrollment', 'exchange_denied');
        return nodeError('enrollment unavailable; revoke and reenroll if response was lost', 409);
      }
      if (e.status === 'pending') return { status: 'pending', retry_after: 3 };
      const node = (s.nodeQuery("SELECT id FROM nodes WHERE id=? AND state='approved'", [e.node_id]))[0];
      if (!node) return nodeError();
      const token = 'uw_node_' + nodeSecret();
      const expires_at = nodeExpiry(NODE_CREDENTIAL_TTL_SECONDS);
      const token_id = 'nt-' + randomUUID();
      s.nodeQuery('INSERT INTO node_tokens(id,node_id,secret_hash,scopes_json,expires_at) VALUES (?,?,?,?,?)',
        [token_id, e.node_id, nodeHash(token), JSON.stringify(NODE_SCOPES), expires_at]);
      s.nodeQuery("UPDATE node_enrollments SET status='redeemed',redeemed_at=? WHERE id=?", [new Date().toISOString(), id]);
      s.nodeAudit(e.node_id, 'credential_issued');
      return { node_id: e.node_id, token, token_id, expires_at };
    });
  }

  /** gh-470: swap a live credential for a fresh 30-day token. Approved nodes
   *  only — draining/rejected cannot extend their fleet access; the old token
   *  is revoked in the same transaction so there is no dual-credential window. */
  rotateNodeCredential(token: string, context?: NodeAuthContext): any {
    return this.nodeTransaction(s => {
      if (!s.nodeRate('credential-rotate', 60)) return nodeError('rotate limit reached', 429);
      const principal = s.authenticateNode(token, undefined, context);
      if ('error' in principal) return principal;
      const node = (s.nodeQuery('SELECT id,state FROM nodes WHERE id=?', [principal.node_id]))[0];
      if (!node || node.state !== 'approved') {
        s.nodeAudit(principal.node_id, 'credential_rotation_denied');
        return nodeError();
      }
      const next = 'uw_node_' + nodeSecret();
      const expires_at = nodeExpiry(NODE_CREDENTIAL_TTL_SECONDS);
      const token_id = 'nt-' + randomUUID();
      s.nodeQuery('INSERT INTO node_tokens(id,node_id,secret_hash,scopes_json,expires_at) VALUES (?,?,?,?,?)',
        [token_id, principal.node_id, nodeHash(next), JSON.stringify(NODE_SCOPES), expires_at]);
      s.nodeQuery('UPDATE node_tokens SET revoked_at=? WHERE id=?', [new Date().toISOString(), principal.token_id]);
      s.nodeAudit(principal.node_id, 'credential_rotated');
      return { node_id: principal.node_id, token: next, token_id, expires_at };
    });
  }

  listNodes(): any[] {
    const now = Date.now();
    const rows = this.nodeQuery(`SELECT n.id,n.name,n.state,n.operational_state,n.operational_reason,n.operational_actor,n.operational_at,n.policy_json,n.created_at,n.last_seen_at,n.last_poll_at,n.session_expires_at,
      n.capabilities_json,n.capabilities_version,n.capabilities_observed_at,
      (SELECT MIN(t.expires_at) FROM node_tokens t WHERE t.node_id=n.id AND t.revoked_at IS NULL) AS credential_expires_at,
      (SELECT id FROM jobs j WHERE j.type='node' AND j.target_node_id=n.id AND j.status='running' LIMIT 1) AS current_job_id
      FROM nodes n ORDER BY n.created_at DESC LIMIT 1000`);
    return rows.map(row => projectNode(row, now));
  }

  /** gh-755: pause, drain or resume a node by id or unique name. Durable and
   *  audited; leaseNodeJob re-reads the state before every new lease. */
  setNodeOperationalState(ref: string, input: NodeOperationInput): any {
    const parsed = nodeOperationSchema.safeParse(input);
    if (!parsed.success) return nodeError(parsed.error.issues[0]?.message ?? 'invalid node operation', 400);
    const { state, actor, reason } = parsed.data;
    return this.nodeTransaction((s: any) => {
      const node: any = resolveNodeRef(s.nodeQuery("SELECT * FROM nodes WHERE state<>'revoked' AND (id=? OR name=?)", [ref, ref]) as any[], ref);
      if (node.error) return node;
      const from = nodeOperationalState(node);
      const running = s.nodeQuery("SELECT id FROM jobs WHERE type='node' AND target_node_id=? AND status='running'", [node.id]) as any[];
      const result = { node_id: node.id, name: node.name, operational_state: state, from, active_jobs: running.length };
      if (from === state) return { ...result, unchanged: true, reason: node.operational_reason ?? null };
      const at = new Date().toISOString();
      s.nodeQuery(
        "UPDATE nodes SET operational_state=?,operational_reason=?,operational_actor=?,operational_at=?,state=CASE WHEN ?='running' THEN 'approved' ELSE state END WHERE id=?",
        [state, reason || null, actor, at, state, node.id]);
      s.nodeAudit(node.id, NODE_OPERATIONAL_AUDIT[state], actor, { from, to: state, reason: reason || null, active_jobs: running.map(j => j.id) });
      return { ...result, reason: reason || null };
    });
  }

  /** gh-755: the operator's one-call view of the fleet and what each node can work on. */
  fleetStatus(): FleetStatus {
    const now = Date.now();
    const provider = resolveCapacityProvider(loadPolicy());
    const snapshot = this.capacitySnapshot(now);
    const nodes = this.nodeQuery(FLEET_NODES_SQL) as any[];
    const rows: any[] = [];
    for (const n of nodes) rows.push({
      ...n,
      capabilities_json: provider.applyToCapabilities(typeof n.capabilities_json === 'string' ? n.capabilities_json : JSON.stringify(n.capabilities_json ?? {}), snapshot),
      broken: this.observedBrokenHarnesses(n.id, now),
    });
    return buildFleetStatus({
      now, nodes: rows, dispatch: getDispatchPolicy(), refuseUnmapped: dorRequiresMappedWorkspace(),
      jobs: this.nodeQuery(FLEET_JOBS_SQL),
      tasks: this.nodeQuery(FLEET_TASKS_SQL),
      recentFailures: this.nodeQuery(FLEET_RECENT_FAILURES_SQL),
      recentJobs: this.nodeQuery(FLEET_LEASE_LOSS_SQL),
    });
  }

  private agentsOutOfRotation() {
    return outOfRotationAgent(this.nodeQuery("SELECT name,state,operational_state FROM nodes WHERE state<>'revoked'"));
  }

  /** gh-151: replace an approved node's policy (e.g. flip allow_remote_config).
   *  Takes effect for submit + lease immediately; audit records the before/after flags. */
  setNodePolicy(id: string, policy: NodePolicy, actor: string): any {
    const parsed = nodePolicySchema.safeParse(policy);
    if (!parsed.success) return nodeError('invalid node policy', 400);
    return this.nodeTransaction((s: any) => {
      const node = (s.nodeQuery("SELECT policy_json FROM nodes WHERE id=? AND state='approved'", [id]))[0];
      if (!node) return nodeError('node unavailable', 404);
      let before: any = {};
      try { before = typeof node.policy_json === 'string' ? JSON.parse(node.policy_json) : node.policy_json ?? {}; } catch { before = {}; }
      s.nodeQuery('UPDATE nodes SET policy_json=? WHERE id=?', [JSON.stringify(parsed.data), id]);
      s.nodeAudit(id, 'policy_updated', actor, { allow_remote_config: { from: before.allow_remote_config === true, to: parsed.data.allow_remote_config }, allow_remote_update: { from: before.allow_remote_update === true, to: parsed.data.allow_remote_update }, allowed_task_types: parsed.data.allowed_task_types });
      return { node_id: id, policy: parsed.data };
    });
  }

  /** gh-279: set (or replace) the fleet desired-build pin. Nodes consume it
   *  on heartbeat; the pin_set audit row is the evidence of who pinned what. */
  setPinnedBuild(input: { version: string; actor: string; artifact_url?: string; artifact_sha256?: string; artifact_signature?: string }): any {
    if (!input?.actor) return nodeError('actor required', 400);
    const { actor, ...pin } = input;
    const parsed = pinnedBuildSchema.safeParse(pin);
    if (!parsed.success) return nodeError('invalid pinned build', 400);
    const set_at = new Date().toISOString();
    return this.nodeTransaction((s: any) => {
      const before = (s.nodeQuery('SELECT version FROM node_build_pin WHERE id=?', [NODE_PIN_ALL]))[0];
      s.nodeQuery(
        `INSERT INTO node_build_pin(id,version,artifact_url,artifact_sha256,artifact_signature,set_by,set_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET version=excluded.version,artifact_url=excluded.artifact_url,
           artifact_sha256=excluded.artifact_sha256,artifact_signature=excluded.artifact_signature,
           set_by=excluded.set_by,set_at=excluded.set_at`,
        [NODE_PIN_ALL, parsed.data.version, parsed.data.artifact_url ?? null, parsed.data.artifact_sha256 ?? null, parsed.data.artifact_signature ?? null, actor, set_at],
      );
      s.nodeAudit(NODE_PIN_ALL, 'pin_set', actor, { from_version: before?.version ?? null, ...parsed.data });
      return { ...parsed.data, set_by: actor, set_at };
    });
  }

  /** gh-279: the pin plus per-node convergence. state derives from the
   *  attested daemon_version vs the pin; pin_status is the node's own report. */
  getPinnedBuild(): any {
    const row = (this.nodeQuery('SELECT * FROM node_build_pin WHERE id=?', [NODE_PIN_ALL]))[0];
    const pin: PinnedBuild | null = row ? {
      version: row.version,
      ...(row.artifact_url ? { artifact_url: row.artifact_url } : {}),
      ...(row.artifact_sha256 ? { artifact_sha256: row.artifact_sha256 } : {}),
      ...(row.artifact_signature ? { artifact_signature: row.artifact_signature } : {}),
      set_by: row.set_by, set_at: row.set_at,
    } : null;
    const nodes = this.listNodes().map((n: any) => {
      let pin_status: any;
      const raw = (this.nodeQuery('SELECT capabilities_json FROM nodes WHERE id=?', [n.id]))[0];
      try { pin_status = JSON.parse(raw?.capabilities_json ?? '{}').pin_status; } catch { pin_status = undefined; }
      const state = !pin ? 'unpinned'
        : !n.daemon_version || n.daemon_version === 'unknown' ? 'unknown'
        : n.daemon_version === pin.version ? 'pinned' : 'off-pin';
      return { node_id: n.id, name: n.name, daemon_version: n.daemon_version, build_time: n.build_time, state, ...(pin_status ? { pin_status } : {}) };
    });
    return { pin, nodes };
  }

  /** The pin as carried to a node on heartbeat (null = no pin set). */
  private pinnedBuildForNode(): PinnedBuild | null {
    const row = (this.nodeQuery('SELECT version,artifact_url,artifact_sha256,artifact_signature FROM node_build_pin WHERE id=?', [NODE_PIN_ALL]))[0];
    if (!row) return null;
    return {
      version: row.version,
      ...(row.artifact_url ? { artifact_url: row.artifact_url } : {}),
      ...(row.artifact_sha256 ? { artifact_sha256: row.artifact_sha256 } : {}),
      ...(row.artifact_signature ? { artifact_signature: row.artifact_signature } : {}),
    };
  }

  /** gh-657: mint a single-node enrollment token. The secret is returned
   *  once and only its hash is stored; the policy is what approval grants. */
  mintNodeEnrollToken(input: EnrollTokenMintInput, actor: string): any {
    const parsed = enrollTokenMintSchema.safeParse(input);
    if (!parsed.success) return nodeError('invalid enrollment token request', 400);
    return this.nodeTransaction(s => {
      if (!s.nodeRate('enroll-token-mint', 30)) return nodeError('mint limit reached', 429);
      const live = s.nodeQuery('SELECT COUNT(*) AS n FROM node_enroll_tokens WHERE revoked_at IS NULL AND enrollment_id IS NULL AND expires_at > ?', [new Date().toISOString()]);
      if (Number(live[0].n) >= 100) return nodeError('too many unused enrollment tokens; revoke some first', 429);
      const id = 'et-' + randomUUID();
      const token = ENROLL_TOKEN_PREFIX + nodeSecret();
      const created_at = new Date().toISOString();
      const expires_at = nodeExpiry(parsed.data.ttl_seconds);
      s.nodeQuery(`INSERT INTO node_enroll_tokens(id,label,secret_hash,policy_json,created_by,created_at,expires_at)
        VALUES (?,?,?,?,?,?,?)`, [id, parsed.data.label, nodeHash(token), JSON.stringify(parsed.data.policy), actor, created_at, expires_at]);
      s.nodeAudit(id, 'enroll_token_minted', actor, { label: parsed.data.label, allowed_task_types: parsed.data.policy.allowed_task_types });
      return { id, token, label: parsed.data.label, policy: parsed.data.policy, expires_at };
    });
  }

  listNodeEnrollTokens(): any[] {
    const now = Date.now();
    return (this.nodeQuery(ENROLL_TOKEN_LIST_SQL)).map((row: any) => projectEnrollToken(row, now));
  }

  /** gh-657: per-node revocation. Spends the token, rejects a pending
   *  enrollment it opened, and revokes the node (all credentials + session)
   *  if it was already approved — one transaction, one audit trail. */
  revokeNodeEnrollToken(id: string, actor: string): any {
    return this.nodeTransaction(s => {
      const t = (s.nodeQuery('SELECT * FROM node_enroll_tokens WHERE id=?', [id]))[0];
      if (!t) return nodeError('enrollment token unavailable', 404);
      const now = new Date().toISOString();
      if (!t.revoked_at) s.nodeQuery('UPDATE node_enroll_tokens SET revoked_at=? WHERE id=?', [now, id]);
      let node_id: string | null = null;
      if (t.enrollment_id) {
        s.nodeQuery("UPDATE node_enrollments SET status='rejected' WHERE id=? AND status='pending'", [t.enrollment_id]);
        node_id = (s.nodeQuery('SELECT node_id FROM node_enrollments WHERE id=?', [t.enrollment_id]))[0]?.node_id ?? null;
        if (node_id) {
          s.nodeQuery("UPDATE nodes SET state='revoked',session_epoch=NULL,session_expires_at=NULL WHERE id=?", [node_id]);
          s.nodeQuery('UPDATE node_tokens SET revoked_at=? WHERE node_id=? AND revoked_at IS NULL', [now, node_id]);
          s.nodeAudit(node_id, 'revoked', actor, { enroll_token_id: id });
        }
      }
      s.nodeAudit(id, 'enroll_token_revoked', actor, { node_id });
      return { id, state: 'revoked', node_id };
    });
  }

  revokeNode(id: string, actor: string): any {
    return this.nodeTransaction(s => {
      const rows = s.nodeQuery("UPDATE nodes SET state='revoked',session_epoch=NULL,session_expires_at=NULL WHERE id=? RETURNING id", [id]);
      if (!rows.length) return nodeError('node unavailable', 404);
      s.nodeQuery('UPDATE node_tokens SET revoked_at=? WHERE node_id=? AND revoked_at IS NULL', [new Date().toISOString(), id]);
      s.nodeAudit(id, 'revoked', actor);
      return { node_id: id, state: 'revoked' };
    });
  }

  private activeNodeAuthBackoff(token: string) {
    const row = this.nodeQuery('SELECT * FROM node_auth_failures WHERE fingerprint=?', [nodeCredentialFingerprint(token)])[0];
    const nextRetryAt = row ? Date.parse(row.next_retry_at) : NaN;
    if (!Number.isFinite(nextRetryAt) || nextRetryAt <= Date.now()) return null;
    return { retry_after: Math.max(1, Math.ceil((nextRetryAt - Date.now()) / 1000)) };
  }

  private recordNodeAuthFailure(token: string) {
    const fingerprint = nodeCredentialFingerprint(token);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const row = this.nodeQuery('SELECT * FROM node_auth_failures WHERE fingerprint=?', [fingerprint])[0];
    const nextRetryAt = row ? Date.parse(row.next_retry_at) : NaN;
    if (Number.isFinite(nextRetryAt) && nextRetryAt > nowMs) {
      return { failures: Number(row.failures), retry_after: Math.max(1, Math.ceil((nextRetryAt - nowMs) / 1000)), suppressed: true };
    }
    const lastSeenAt = row ? Date.parse(row.last_seen_at) : NaN;
    const failures = Number.isFinite(lastSeenAt) && nowMs - lastSeenAt < NODE_AUTH_FAILURE_RESET_MS ? Number(row.failures) + 1 : 1;
    const retryAfter = nodeAuthRetryAfterSeconds(failures);
    const next = new Date(nowMs + retryAfter * 1000).toISOString();
    this.nodeQuery(`INSERT INTO node_auth_failures(fingerprint,failures,first_seen_at,last_seen_at,next_retry_at) VALUES (?,?,?,?,?)
      ON CONFLICT(fingerprint) DO UPDATE SET failures=excluded.failures,last_seen_at=excluded.last_seen_at,next_retry_at=excluded.next_retry_at`,
      [fingerprint, failures, now, now, next]);
    return { failures, retry_after: retryAfter, suppressed: false };
  }

  private denyNodeAuth(token: string, sessionId: string | undefined, context: NodeAuthContext | undefined, row: any, reason: string): NodeError {
    const backoff = this.recordNodeAuthFailure(token);
    if (!backoff.suppressed) {
      const fingerprint = nodeCredentialFingerprint(token);
      this.nodeAudit(row?.node_id ?? `credential:${fingerprint}`, 'authorization_denied', 'node-protocol', {
        reason,
        credential_fingerprint: fingerprint,
        token_id: row?.token_id ?? null,
        node_id: row?.node_id ?? null,
        node_name: row?.name ?? null,
        node_state: row?.state ?? null,
        token_expires_at: row?.expires_at ?? null,
        token_revoked_at: row?.revoked_at ?? null,
        session_fingerprint: sessionId ? nodeHash(sessionId).slice(0, 12) : null,
        session_expires_at: row?.session_expires_at ?? null,
        failure_count: backoff.failures,
        retry_after_seconds: backoff.retry_after,
        store_backend: 'sqlite',
        remote_addr: context?.remote_addr ?? null,
        user_agent: context?.user_agent ? boundNodeResult(context.user_agent).slice(0, 160) : null,
        presented_node_id: context?.presented_node_id ?? null,
        presented_build_time: context?.presented_build_time ?? null,
      });
    }
    return { ...nodeError(), retry_after: backoff.retry_after };
  }

  authenticateNode(token: string, sessionId?: string, context?: NodeAuthContext): NodePrincipal | NodeError {
    if (!/^uw_node_[a-f0-9]{64}$/.test(token)) {
      this.nodeAudit('credential', 'authorization_denied', 'node-protocol', {
        reason: 'malformed_credential',
        store_backend: 'sqlite',
        remote_addr: context?.remote_addr ?? null,
        user_agent: context?.user_agent ? boundNodeResult(context.user_agent).slice(0, 160) : null,
        presented_node_id: context?.presented_node_id ?? null,
        presented_build_time: context?.presented_build_time ?? null,
      });
      return nodeError();
    }
    const rows = this.nodeQuery(`SELECT t.id AS token_id,t.node_id,t.expires_at,t.revoked_at,n.name,n.state,n.session_epoch,n.session_expires_at,n.policy_json
      FROM node_tokens t JOIN nodes n ON n.id=t.node_id
      WHERE t.secret_hash=?`, [nodeHash(token)]);
    const r = rows[0];
    const now = new Date().toISOString();
    let reason: string | null = null;
    if (!r) reason = 'unknown_credential';
    else if (r.revoked_at) reason = 'credential_revoked';
    else if (r.expires_at <= now) reason = 'credential_expired';
    else if (!['approved', 'draining'].includes(r.state)) reason = 'node_not_active';
    else if (sessionId !== undefined) {
      if (r.session_epoch !== sessionId) reason = 'session_mismatch';
      else if (!r.session_expires_at || r.session_expires_at <= now) reason = 'session_expired';
    }
    if (reason) return this.denyNodeAuth(token, sessionId, context, r, reason);
    return { node_id: r.node_id, token_id: r.token_id, expires_at: r.expires_at, session_id: r.session_epoch, policy: JSON.parse(r.policy_json) };
  }

  startNodeSession(token: string, context?: NodeAuthContext): any {
    const throttled = this.activeNodeAuthBackoff(token);
    if (throttled) return { ...nodeError(), retry_after: throttled.retry_after };
    return this.nodeTransaction(s => {
      const principal = s.authenticateNode(token, undefined, context);
      if ('error' in principal) return principal;
      const session_id = randomUUID();
      const expires_at = nodeExpiry(NODE_SESSION_SECONDS);
      s.nodeQuery('UPDATE nodes SET session_epoch=?,session_expires_at=? WHERE id=?', [session_id, expires_at, principal.node_id]);
      s.nodeAudit(principal.node_id, 'session_started');
      return { policy: principal.policy, node_id: principal.node_id, session_id, expires_at, server_time: new Date().toISOString(), heartbeat_seconds: 15, lease_seconds: NODE_LEASE_SECONDS };
    });
  }

  private nodePolicyAllows(policy: NodePolicy, spec: { kind: string; workspace_id?: string; payload?: Record<string, unknown> }, capabilitiesJson?: string, observedAt?: unknown) {
    return nodeSpecAllowed(policy, spec, capabilitiesJson, observedAt);
  }

  submitNodeTask(args: SubmitNodeTaskArgs) {
    const parsed = nodeSpecSchema.safeParse(args.node_spec);
    if (!parsed.success) return nodeError("invalid node_spec", 400);
    const spec = parsed.data;
    return this.nodeTransaction(s => {
      const targetId = args.target_node_id ?? selectNode(
        s.nodeQuery("SELECT id,policy_json,capabilities_json,capabilities_observed_at,last_seen_at FROM nodes WHERE state='approved' AND operational_state='running'") as NodeCandidate[],
        spec,
      );
      let configPush: { config_hash: string; sections: string[] } | undefined;
      if (spec.kind === "configure-node") {
        const checked = checkConfigurePush(spec, args.target_node_id, args.agent_id);
        if ("error" in checked) { s.nodeAudit(args.target_node_id ?? "node", "config_push_denied", args.agent_id ?? "admin", { reason: checked.error }); return checked; }
        configPush = checked;
      }
      let updatePush: { target: string } | undefined;
      if (spec.kind === "update") {
        const checked = checkUpdatePush(spec, args.target_node_id, args.agent_id);
        if ("error" in checked) { s.nodeAudit(args.target_node_id ?? "node", "update_denied", args.agent_id ?? "admin", { reason: checked.error }); return checked; }
        updatePush = checked;
      }
      if (!targetId) return nodeError(args.target_node_id ? "node unavailable" : "no capable node", 404);
      const node = (s.nodeQuery("SELECT * FROM nodes WHERE id=? AND state='approved'", [targetId]))[0];
      if (!node) return nodeError("node unavailable", 404);
      if (!nodeAcceptsWork(node)) return nodeError(`node is ${nodeOperationalState(node)}; resume_node before submitting work`, 409);
      const policy = JSON.parse(node.policy_json) as NodePolicy;
      if (!s.nodePolicyAllows(policy, spec, node.capabilities_json, node.capabilities_observed_at)) return nodeError(spec.kind === "launch-agent" ? "launch requires fresh ready capability and approved policy" : "operation not permitted", 403);
      if (spec.kind === 'launch-agent') {
        // gh-489: observed exhaustion (provider_quota + billing_daily_caps)
        // overlays attested caps for direct submits the same as dispatch.
        const inventory = JSON.parse(s.capacityCapabilities(node.capabilities_json || '{}'));
        const harness = inventory.harnesses?.find((h: any) => h.id === spec.payload.harness);
        if (!args.task_id || !args.agent_id || !spec.workspace_id || spec.payload.workspace_id !== spec.workspace_id ||
            !node.capabilities_observed_at || Date.now() - Date.parse(String(node.capabilities_observed_at)) > 120000 ||
            !harness?.installed || harness.auth_status !== 'ready' || smokeBlocks(harness) || !quotaAllows(harness.quota)) return nodeError('launch requires task, agent and fresh ready harness capability', 403);
        const reserved = (s.nodeQuery("SELECT * FROM jobs WHERE type='node' AND task_id=? AND agent_id=? AND status IN ('queued','running') AND (dedupe_key LIKE 'launch:%' OR dedupe_key LIKE 'failover:%')", [args.task_id, args.agent_id]))[0];
        if (reserved) return { ...publicNodeJob(reserved), deduped: true };
      }
      if (args.retry_of) {
        const prior = (s.nodeQuery("SELECT id FROM jobs WHERE id=? AND type='node'", [args.retry_of]))[0];
        if (!prior) return nodeError("retry_of not found", 404);
        if (spec.kind === 'launch-agent' && args.task_id) {
          const priorEvents = (s.nodeQuery("SELECT status,summary FROM task_ledger WHERE task_id=? ORDER BY rowid DESC LIMIT 20", [args.task_id]) as any[]).reverse();
          if (priorEvents.length) spec.payload.prompt =
            `Prior ledger for ${args.task_id} (continue from it, do not restart): ` +
            priorEvents.map(e => `[${e.status}] ${e.summary}`).join(' | ') +
            '\n\n' + spec.payload.prompt;
        }
      }
      const dedupe = spec.kind === 'launch-agent' ? 'launch:' + nodeHash(args.task_id + ':' + args.agent_id) : args.dedupe_key ?? spec.idempotency_key ?? null;
      if (dedupe) {
        const existing = (s.nodeQuery(
          "SELECT * FROM jobs WHERE target_node_id=? AND dedupe_key=? AND status IN ('queued','running')",
          [targetId, dedupe],
        ))[0];
        if (existing) return { ...publicNodeJob(existing), deduped: true };
      }
      const id = `job-${randomUUID().slice(0, 8)}`;
      try {
        s.nodeQuery(
          `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,dedupe_key,retry_of)
           VALUES (?,?,?,'node','',?,?,?,?)`,
          [id, args.task_id ?? null, args.agent_id ?? "admin", targetId, JSON.stringify(spec), dedupe, args.retry_of ?? null],
        );
      } catch {
        const existing = (s.nodeQuery(
          "SELECT * FROM jobs WHERE target_node_id=? AND dedupe_key=? AND status IN ('queued','running')",
          [targetId, dedupe],
        ))[0];
        if (existing) return { ...publicNodeJob(existing), deduped: true };
        throw new Error("node task insert failed");
      }
      s.log("job", id, "submitted", args.agent_id ?? "admin", { type: "node", target_node_id: targetId, kind: spec.kind, retry_of: args.retry_of ?? null });
      if (spec.kind === 'launch-agent') {
        const hId = spec.payload?.harness as string | undefined;
        const caps = getDispatcherPolicy().billing_daily_caps;
        if (hId && (caps[hId] !== undefined || (nodeInventoryBillingClass(node.capabilities_json, hId) === 'per_request'))) s.billingCharge(hId);
      }
      // gh-151: every config push is audit-logged on the node with the pushed
      // content hash (the version ref); finish records what was applied.
      if (configPush) s.nodeAudit(targetId, "config_push_submitted", args.agent_id ?? "admin", { job_id: id, pushed_hash: configPush.config_hash, sections: configPush.sections });
      // gh-279: every update request is audit-logged with its resolved target
      // (exact version or 'latest'); finish records what the daemon applied.
      if (updatePush) s.nodeAudit(targetId, "update_submitted", args.agent_id ?? "admin", { job_id: id, target: updatePush.target });
      return { id, status: "queued", target_node_id: targetId };
    });
  }

  issueNodeWorker(token: string, sessionId: string, jobId: string, leaseToken: string) {
    return this.nodeTransaction(s => {
      const principal = s.authenticateNode(token, sessionId);
      if ('error' in principal) return principal;
      const job = s.nodeQuery("SELECT * FROM jobs WHERE id=? AND target_node_id=? AND status='running' AND session_id=? AND lease_token=? AND lease_expires>?", [jobId, principal.node_id, sessionId, leaseToken, new Date().toISOString()])[0];
      if (!job || !job.task_id || JSON.parse(job.node_spec).kind !== 'launch-agent') return nodeError('worker requires a live task launch', 403);
      const worker = 'uw_worker_' + nodeSecret();
      // gh-191: a failovered launch carries its next seat in the spec env
      // (CODEX_HOME + tried list). Surface it as worker env so the executor's
      // child process actually rotates accounts. Names/values are bounded —
      // this crosses from the job record into a spawned process env.
      let env: Record<string, string> | undefined;
      try {
        const specEnv = JSON.parse(job.node_spec || '{}').env;
        if (specEnv && typeof specEnv === 'object') {
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(specEnv)) {
            if (Object.keys(clean).length >= 16) break;
            if (/^[A-Z0-9_]{1,64}$/.test(k) && typeof v === 'string' && v.length <= 512) clean[k] = v;
          }
          if (Object.keys(clean).length) env = clean;
        }
      } catch { /* no env on the spec */ }
      s.nodeQuery('DELETE FROM node_workers WHERE job_id=?', [jobId]);
      s.nodeQuery('INSERT INTO node_workers(secret_hash,node_id,token_id,session_id,task_id,agent_id,job_id,attempt_id) VALUES (?,?,?,?,?,?,?,?)', [nodeHash(worker), principal.node_id, principal.token_id, sessionId, job.task_id, job.agent_id, jobId, job.attempt_id]);
      s.log('job', jobId, 'worker_issued', principal.node_id, { attempt_id: job.attempt_id });
      // gh-327: the governing spec ref (issue URL) for node pre_exec/post_exec hooks.
      const specRef = (s.getTask(job.task_id))?.spec_ref;
      return { token: worker, task_id: job.task_id, agent_id: job.agent_id, job_id: jobId, attempt_id: job.attempt_id, ...(specRef ? { spec_ref: specRef } : {}), ...(env ? { env } : {}) };
    });
  }

  workerTool(token: string, name: string, args: Record<string, unknown>) {
    if (!/^uw_worker_[a-f0-9]{64}$/.test(token)) return nodeError();
    return this.nodeTransaction(s => {
      const now = new Date().toISOString();
      const w = s.nodeQuery(`SELECT w.* FROM node_workers w
        JOIN jobs j ON j.id=w.job_id AND j.attempt_id=w.attempt_id AND j.session_id=w.session_id
        AND j.task_id=w.task_id AND j.agent_id=w.agent_id AND j.target_node_id=w.node_id AND j.type='node'
        JOIN nodes n ON n.id=w.node_id AND n.session_epoch=w.session_id
        JOIN node_tokens t ON t.id=w.token_id
        WHERE w.secret_hash=? AND j.status='running' AND j.lease_expires>?
        AND n.state IN ('approved','draining') AND n.session_expires_at>?
        AND t.revoked_at IS NULL AND t.expires_at>?`, [nodeHash(token), now, now, now])[0];
      if (!w) return nodeError();
      const task = s.getTask(w.task_id);
      // gh-154: scope by task type — groom/triage tasks read board-wide and
      // may update DoR fields on their named subjects; others stay task-scoped.
      const scope = workerScope(task);
      const target = typeof args.task_id === 'string' ? args.task_id : undefined;
      const reviewSubject = task?.type === 'review' && typeof task.review_of === 'string' ? task.review_of : undefined;
      const reviewRead = reviewSubject === target && (name === 'get_task' || name === 'get_evidence' || name === 'list_artifacts');
      if ((args.task_id !== undefined && args.task_id !== w.task_id && !crossTaskAllowed(scope, name) && !reviewRead) || (args.agent_id !== undefined && args.agent_id !== w.agent_id)) return nodeError('worker scope mismatch', 403);
      switch (name) {
        case 'get_task': return target && target !== w.task_id ? (s.getTask(target) ?? { error: `task ${target} not found` }) : task;
        case 'board': return { scope, tasks: task ? [task] : [] };
        case 'list_tasks': {
          if (scope !== 'groom') return nodeError('worker tool denied', 403);
          const status = typeof args.status === 'string' ? args.status as TaskStatus : undefined;
          return s.listTasks(status);
        }
        case 'update_task': {
          // gh-637: any worker may record blockers / fix sizing on its OWN task.
          if (!target || target === w.task_id) {
            if (args.actor !== undefined && args.actor !== w.agent_id) return nodeError('worker scope mismatch', 403);
            const { patch, error } = selfPatch(args, (task?.blocked_by as string[] | undefined) ?? []);
            if (error) return nodeError(error, 403);
            const updated = s.updateTaskAtomic(w.task_id, patch as Partial<CreateTaskArgs>, w.agent_id);
            if (!updated?.error) s.log('task', w.task_id, 'worker_self_updated', w.agent_id, { job_id: w.job_id, attempt_id: w.attempt_id, fields: Object.keys(patch), ...(patch.blocked_by ? { blocked_by: patch.blocked_by } : {}) });
            return updated;
          }
          if (scope !== 'groom') return nodeError('worker scope mismatch', 403);
          if (!groomSubjects(task).includes(target)) return nodeError(`task ${target} is not a subject of ${w.task_id}`, 403);
          const { patch, error } = groomPatch(args);
          if (error) return nodeError(error, 403);
          const updated = s.updateTaskAtomic(target, patch as Partial<CreateTaskArgs>, w.agent_id);
          if (!updated?.error) s.log('task', target, 'subject_updated', w.agent_id, { groom_task_id: w.task_id, subject_task_id: target, job_id: w.job_id, attempt_id: w.attempt_id, fields: Object.keys(patch) });
          return updated;
        }
        case 'get_evidence': return s.getEvidence(target ?? w.task_id);
        case 'list_artifacts': return s.listArtifacts(target ?? w.task_id);
        case 'claim_task': return s.claimTask(w.task_id, w.agent_id);
        case 'renew_lease': return s.renewLease(w.task_id, w.agent_id);
        case 'release_task': return s.releaseTask(w.task_id, w.agent_id, true);
        case 'complete_task': return s.completeTask(w.task_id, w.agent_id, true);
        case 'post_artifact': return s.postArtifact({ ...args, task_id: w.task_id, agent_id: w.agent_id } as any);
        case 'report_evidence': return s.reportEvidence(foldHeadSha({ ...args, task_id: w.task_id, agent_id: w.agent_id } as any) as any);
        case 'record_progress': return s.recordProgress({ ...args, task_id: w.task_id, agent_id: w.agent_id, job_id: w.job_id, attempt_id: w.attempt_id } as any);
        case 'search_context': return s.searchContext(String(args.query ?? ""), args.kinds as string[] | undefined);
        case 'get_helper': return s.getHelper({ id: args.id as string | undefined, path: args.path as string | undefined, symbol: args.symbol as string | undefined });
        case 'register_helper': return s.registerHelper({ path: String(args.path ?? ''), symbol: args.symbol as string | undefined, kind: String(args.kind ?? 'util'), summary: String(args.summary ?? ''), content: args.content as string | undefined, usage: args.usage as string | undefined, agent_id: w.agent_id, status: 'candidate', source_job_id: w.job_id, source_task_id: w.task_id });
        case 'send_message': return s.sendMessage("human", w.agent_id, String(args.body ?? ""), w.task_id);
        default: return nodeError('worker tool denied', 403);
      }
    });
  }

  private nodeRetryDepth(jobId: string, s = this): number {
    let depth = 0, cur = jobId;
    while (depth < 100) {
      const parent = s.nodeQuery("SELECT retry_of FROM jobs WHERE id=?", [cur])[0]?.retry_of;
      if (!parent) return depth;
      cur = parent; depth++;
    }
    return depth;
  }

  /** gh-192: is this expired job's runner demonstrably alive and still claiming
   *  it? The daemon heartbeats its claimed job set every ~15s, so a fresh
   *  last_seen_at naming this job means "renew blocked" (e.g. a server-side DB
   *  stall), not "runner dead" — the sweeper must extend, not fail. Bounded by
   *  nodeJobGraceMs (30m, or the spec budget + 5m — gh-332) so a runner claiming a job it cannot finish cannot
   *  hold the lease forever. */
  private nodeJobLiveClaimed(s: SqliteStore, job: any): boolean {
    if (!job.target_node_id || !job.started_at) return false;
    if (Date.now() - Date.parse(job.started_at) > nodeJobGraceMs(job.node_spec)) return false;
    const node = (s.nodeQuery("SELECT last_seen_at, active_job_ids FROM nodes WHERE id=?", [job.target_node_id]))[0];
    if (!node || !node.last_seen_at) return false;
    if (Date.now() - Date.parse(node.last_seen_at) > NODE_STALE_MS) return false;
    try { return (JSON.parse(node.active_job_ids || "[]") as string[]).includes(job.id); } catch { return false; }
  }

  /** Lease-extend a live-claimed job instead of failing it. Returns the new
   *  expiry when the grace applied. */
  private graceExtendNodeJob(s: SqliteStore, job: any, actor: string): string | undefined {
    const leaseExpires = nodeExpiry(NODE_LEASE_SECONDS);
    const updated = s.nodeQuery(
      "UPDATE jobs SET lease_expires=? WHERE id=? AND status='running' RETURNING id",
      [leaseExpires, job.id],
    );
    if (!updated.length) return undefined;
    s.log("job", job.id, "lease_graced", actor, { attempt_id: job.attempt_id, lease_expires: leaseExpires });
    return leaseExpires;
  }

  sweepExpiredNodeJobs() {
    const now = new Date().toISOString();
    return this.nodeTransaction(s => {
      const expired = s.nodeQuery(
        `SELECT * FROM jobs WHERE type='node' AND status='running' AND lease_expires<=?`, [now]) as any[];
      const retry = getDispatcherPolicy().node_retry;
      const retried: string[] = [];
      const graced: string[] = [];
      for (const job of expired) {
        // A runner still heartbeating this job as active is alive — its renew
        // was blocked, not lost. Extend and let it recover (gh-192).
        if (s.nodeJobLiveClaimed(s, job)) {
          if (s.graceExtendNodeJob(s, job, "lease-sweeper")) { graced.push(job.id); continue; }
        }
        let spec: any = {};
        try { spec = JSON.parse(job.node_spec || "{}"); } catch {}
        const node = job.target_node_id
          ? (s.nodeQuery("SELECT name, last_seen_at FROM nodes WHERE id=?", [job.target_node_id]))[0]
          : undefined;
        let taskClosed = false;
        let evidenceCount: number | undefined;
        let ledgerLast: { status: string; summary: string; created_at?: string } | null = null;
        if (job.task_id) {
          const taskRow = (s.nodeQuery("SELECT status FROM tasks WHERE id=?", [job.task_id]))[0];
          taskClosed = taskRow?.status === "done" || taskRow?.status === "cancelled";
          const evRow = (s.nodeQuery("SELECT COUNT(*) AS c FROM evidence WHERE task_id=?", [job.task_id]))[0];
          evidenceCount = Number(evRow?.c ?? 0);
          const led = (s.nodeQuery("SELECT status, summary, created_at FROM task_ledger WHERE task_id=? ORDER BY created_at DESC LIMIT 1", [job.task_id]))[0];
          if (led) ledgerLast = { status: String(led.status), summary: String(led.summary ?? ""), created_at: isoTimestamp(led.created_at) ?? undefined };
        }
        let successor: string | undefined;
        if (!taskClosed && shouldRequeueLeaseLost(spec.kind, s.nodeRetryDepth(job.id), retry)) {
          successor = `job-${randomUUID().slice(0, 8)}`;
        }
        // gh-802: build non-empty lease_lost result naming last heartbeat time
        // and branch state, then close the expired row BEFORE inserting the
        // successor so partial unique indexes (jobs_active_dedupe /
        // jobs_active_dispatch_task) release inside this transaction.
        const report = buildLeaseLostReport({
          jobId: job.id,
          taskId: job.task_id,
          nodeId: job.target_node_id,
          nodeName: node?.name ?? null,
          lastHeartbeatAt: isoTimestamp(node?.last_seen_at) ?? isoTimestamp(job.started_at),
          leaseExpiredAt: isoTimestamp(job.lease_expires),
          existingResult: job.result,
          successorJobId: successor,
          evidenceCount,
          ledgerLast,
          source: "sweeper",
        });
        const reason = report.outcomeReason;
        s.nodeQuery(
          `UPDATE jobs SET status='failed', finished_at=?, outcome_reason=?, result=?, result_metadata=?, lease_expires=NULL WHERE id=?`,
          [now, reason, boundNodeResult(report.result), JSON.stringify(report.metadata), job.id],
        );
        if (successor) {
          const successorSpec = withLeaseLostResumeSpec(job.node_spec, {
            priorJobId: job.id,
            lastHeartbeatAt: (report.metadata.last_heartbeat_at as string | null) ?? null,
            branch: (report.metadata.branch as any) ?? null,
            pr: (report.metadata.pr as string | null) ?? null,
          });
          s.nodeQuery(
            `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,dedupe_key,retry_of)
             VALUES (?,?,?,'node','',?,?,?,?)`,
            [successor, job.task_id ?? null, job.agent_id, job.target_node_id, successorSpec, job.dedupe_key ?? null, job.id],
          );
          retried.push(successor);
        }
        s.log("job", job.id, "failed", "lease-sweeper", {
          reason,
          last_heartbeat_at: report.metadata.last_heartbeat_at ?? null,
          branch: report.metadata.branch ?? null,
          ...(successor ? { successor } : {}),
        });
        s.dispatchFailStreakCeiling(job, "lease-sweeper", job.id, reason);
      }
      return { expired: expired.map((row: any) => row.id as string), retried, graced };
    });
  }


  /** gh-642: dispatch failure ceiling. Three consecutive failed dispatch jobs
   *  for the same task is a deterministic failure mode, not noise — park the
   *  task blocked with the streak cited instead of burning jobs forever. The
   *  streak is inferred from jobs (no stored counter); environmental outcomes
   *  (quota, hook, lease_lost, closed-parent) don't count toward it. */
  private dispatchFailStreakCeiling(job: { task_id?: string | null; agent_id?: string | null; dedupe_key?: string | null }, actor: string, lastJobId: string, lastOutcome: string | null) {
    if (!job.task_id || !job.dedupe_key?.startsWith("dispatch:")) return;
    if (isStrikeExemptOutcome(lastOutcome)) return;
    const LIMIT = 3;
    const recent = this.nodeQuery(
      `SELECT status, outcome_reason FROM jobs WHERE task_id=? AND type='node' AND dedupe_key=? AND status IN ('done','failed')
       ORDER BY finished_at DESC LIMIT ?`, [job.task_id, job.dedupe_key, LIMIT]) as any[];
    const streak = recent.length >= LIMIT && recent.every(j =>
      j.status === 'failed' && !isStrikeExemptOutcome(j.outcome_reason));
    if (!streak) return;
    const moved = this.nodeQuery(
      "UPDATE tasks SET status='blocked', updated_at=datetime('now') WHERE id=? AND status IN ('open','claimed') RETURNING id",
      [job.task_id]) as any[];
    if (!moved.length) return;
    this.nodeQuery("DELETE FROM claims WHERE task_id=? AND agent_id=?", [job.task_id, job.agent_id]);
    this.postArtifactAtomic({ task_id: job.task_id, agent_id: actor, kind: "blocked", title: "dispatch-fail-ceiling",
      content: autoBlockContent(LIMIT, lastOutcome, lastJobId) });
    telemetry().event("dispatch.fail_streak", { task_id: job.task_id, job_id: lastJobId, streak: LIMIT, last_outcome: lastOutcome, agent_id: job.agent_id ?? null, actor });
  }

  sweepClosedTaskJobs() {
    const now = new Date().toISOString();
    return this.nodeTransaction(s => {
      const stale = s.nodeQuery(
        `SELECT j.id,j.task_id FROM jobs j JOIN tasks t ON t.id=j.task_id
         WHERE j.status='queued' AND t.status IN ('done','cancelled') LIMIT 100`, []) as any[];
      const reaped: string[] = [];
      for (const job of stale) {
        const updated = s.nodeQuery(
          `UPDATE jobs SET status='failed', finished_at=?, result=?, outcome_reason='task_closed', lease_expires=NULL
           WHERE id=? AND status='queued' RETURNING id`,
          [now, `reaped: parent task ${job.task_id} is closed`, job.id],
        ) as any[];
        if (!updated.length) continue;
        reaped.push(job.id);
        s.log("job", job.id, "failed", "job-sweeper", { reason: "task_closed", task_id: job.task_id });
      }
      return { reaped };
    });
  }

  /** gh-796: re-probe auto-blocks. Transient causes reopen once cleared;
   *  needs-human, spec-gap, and work failures stay parked. */
  sweepTransientBlocks(nowMs = Date.now()): Promise<TransientReprobeResult> {
    return runTransientReprobe(
      (sql, params = []) => this.nodeQuery(sql, params),
      {
        reopen: (id, reason) => this.reopenTask(id, TRANSIENT_REPROBE_ACTOR, reason),
        logHold: (id, data) => this.log("task", id, "transient_reprobe", TRANSIENT_REPROBE_ACTOR, data),
      },
      nowMs,
    ).then(result => {
      for (const row of result.reopened) {
        telemetry().event("dispatch.transient_reopened", { task_id: row.task_id, cause: row.cause });
      }
      return result;
    });
  }

  private leaseNodeJob(token: string, sessionId: string, exclude: string[] = []) {
    // The dedicated sweeper ticks every 60s — this per-poll sweep is bonus
    // cleanup. Cap it: the expired-lease scan ran every poll retry (~28/s
    // fleet-wide) and cost ~15ms each before the index existed.
    const lastSweep = this.lastJobSweep ?? 0;
    if (Date.now() - lastSweep >= 1000) { this.lastJobSweep = Date.now(); this.sweepExpiredNodeJobs(); }
    const principal = this.authenticateNode(token, sessionId);
    if ("error" in principal) return principal;
    const now = new Date().toISOString();
    return this.nodeTransaction(s => {
      // last_poll_at is liveness bookkeeping — once per second per node is
      // plenty; the 50ms retry loop was committing a WAL write ~20×/s/slot.
      const lastPollWrite = this.lastPollWrite.get(principal.node_id) ?? 0;
      if (Date.now() - lastPollWrite >= 1000) {
        this.lastPollWrite.set(principal.node_id, Date.now());
        s.nodeQuery("UPDATE nodes SET last_seen_at=?, last_poll_at=? WHERE id=?", [now, now, principal.node_id]);
      }
      const node = (s.nodeQuery("SELECT name, policy_json, capabilities_json, capabilities_observed_at, state, operational_state FROM nodes WHERE id=?", [principal.node_id]))[0];
      if (!node || (node.state !== "approved" && node.state !== "draining")) return nodeError();
      // gh-91: capacity is the node's attested max_concurrency, not 1. Running
      // jobs from any session on this node count against it.
      const running = s.nodeQuery(
        "SELECT * FROM jobs WHERE type='node' AND target_node_id=? AND status='running' AND lease_expires>?",
        [principal.node_id, now],
      ) as any[];
      let maxConcurrency = 1;
      try {
        const caps = JSON.parse(node.capabilities_json || "{}");
        const advertised = Number(caps.max_concurrency);
        if (Number.isFinite(advertised)) maxConcurrency = Math.max(1, Math.min(8, Math.floor(advertised)));
      } catch { /* default 1 */ }
      // gh-755: paused/draining nodes have no capacity for new leases or
      // matches. Held jobs are redelivered, renewed and finished as usual.
      if (!nodeAcceptsWork(node)) maxConcurrency = 0;
      const held = running.find((j: any) => j.session_id === sessionId && !exclude.includes(j.id));
      // gh-250: re-deliver the session's already-running job before leasing new
      // work. A slot whose /finish failed transiently drops the job from its
      // held_job_ids; returning it here lets the next poll report the journaled
      // outcome before the lease expires. Slots that still hold a job exclude
      // it via held_job_ids, so idle slots cannot livelock on it.
      if (held) return publicNodeJob(held);
      const queuedSql = "SELECT * FROM jobs WHERE type='node' AND target_node_id=? AND status='queued' ORDER BY created_at,id LIMIT 1";
      let queued = running.length < maxConcurrency ? (s.nodeQuery(queuedSql, [principal.node_id]))[0] : undefined;
      // Throttle pull-through matching: the poll retry loop calls us every
      // ~50ms and dispatchToNode costs dozens of synchronous queries — under
      // idle polling it saturated the event loop and starved /health, MCP and
      // lease renewals. Env override is read per call so tests can tune it.
      const throttleMs = Number(process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS ?? NODE_DISPATCH_THROTTLE_MS);
      const lastMatch = this.lastDispatchAttempt.get(principal.node_id) ?? 0;
      if (!queued && running.length < maxConcurrency && Date.now() - lastMatch >= throttleMs) {
        // gh-126 pull-through dispatch: no pre-queued job — match eligible
        // board tasks to this node's live capabilities and form one.
        this.lastDispatchAttempt.set(principal.node_id, Date.now());
        const meta = this.dispatchToNode(s, principal.node_id, node, now);
        if (meta.formed) queued = (s.nodeQuery(queuedSql, [principal.node_id]))[0];
        if (!queued) {
          telemetry().event("node.poll", { node_id: principal.node_id, outcome: pollOutcome(meta), ...matchAttrs(meta) });
          return { empty: true, status_code: 204, match: meta };
        }
      }
      if (!queued) return { empty: true, status_code: 204 };
      let spec: any = {};
      try { spec = JSON.parse(queued.node_spec || "{}"); } catch { spec = {}; }
      if (!s.nodePolicyAllows(JSON.parse(node.policy_json), spec, node.capabilities_json, node.capabilities_observed_at)) {
        s.nodeQuery(
          "UPDATE jobs SET status='failed', finished_at=?, outcome_reason='policy_denied', lease_expires=NULL WHERE id=? AND status='queued'",
          [now, queued.id],
        );
        s.log("job", queued.id, "failed", principal.node_id, { reason: "policy_denied" });
        s.dispatchFailStreakCeiling(queued, principal.node_id, queued.id, "policy_denied");
        return { empty: true, status_code: 204 };
      }
      const attempt_id = randomUUID();
      const lease_token = randomUUID();
      const lease_expires = nodeExpiry(NODE_LEASE_SECONDS);
      const updated = s.nodeQuery(
        `UPDATE jobs SET status='running', started_at=?, finished_at=NULL, result='',
         runner_id=?, lease_token=?, lease_expires=?, attempt_id=?, session_id=?
         WHERE id=? AND status='queued' RETURNING *`,
        [now, principal.node_id, lease_token, lease_expires, attempt_id, sessionId, queued.id],
      );
      if (!updated[0]) return { empty: true, status_code: 204 };
      s.log("job", queued.id, "started", principal.node_id, { attempt_id, lease_expires });
      return publicNodeJob(updated[0]);
    });
  }

  /** gh-126 pull-through dispatch: find the best eligible board task for this
   *  node and enqueue a launch-agent job for it. Runs inside the poll's
   *  transaction so the insert + lease are atomic for this store; concurrent
   *  pollers lose the live_job check and skip. Returns match metadata so empty
   *  polls can explain starvation. */
  private dispatchToNode(s: SqliteStore, nodeId: string, node: any, now: string): DispatchMeta & { formed: boolean } {
    const span = telemetry().span("dispatch.match", { node_id: nodeId, node: node.name ?? nodeId });
    const meta: DispatchMeta & { formed: boolean } = { formed: false, eligible: 0, considered: 0, skipped: {} };
    const dispatch = getDispatchPolicy();
    if (!dispatch.enabled) { meta.disabled = true; span.end(); return meta; }
    const routing = getModelRouting();
    // Agent ids this node can execute as: harness@node for every attested
    // ready harness. Tasks claimed to one of these stay dispatchable to this
    // node — mailbox assignment to a fleet agent otherwise parks work forever
    // (node daemons don't read inboxes, and 'claimed' is outside the open pool).
    const myAgents = new Set<string>();
    try {
      for (const h of (JSON.parse(node.capabilities_json || "{}").harnesses ?? []) as any[])
        if (h.installed && h.auth_status === "ready" && !smokeBlocks(h)) myAgents.add(`${h.id}@${node.name ?? nodeId}`);
    } catch { /* capabilities unreadable — matcher decides harness anyway */ }
    // gh-256 WIP gate: above review_wip_limit in_review tasks, only review
    // work may dispatch — feature dispatch pauses until the lane drains.
    const inReview = dispatch.review_wip_limit > 0
      ? Number((s.nodeQuery("SELECT COUNT(*) c FROM tasks WHERE status='in_review'") as any[])[0]?.c ?? 0)
      : 0;
    const wipGate = dispatch.review_wip_limit > 0 && inReview > dispatch.review_wip_limit;
    const eligibleSql = `tasks.estimate<>'' AND tasks.ac_ids<>'[]' AND (
         tasks.status='open'${myAgents.size
           ? ` OR (tasks.status='claimed' AND tasks.id IN (SELECT task_id FROM claims WHERE agent_id IN (${[...myAgents].map(() => "?").join(",")})))`
           : ""})`;
    // gh-717: dep-blocked tasks are excluded in SQL; count them so the match
    // metadata still explains starvation (skipped.blocked_deps).
    const depBlocked = Number(((s.nodeQuery(
      `SELECT COUNT(*) c FROM tasks WHERE ${eligibleSql} AND NOT ${DISPATCH_DEPS_SATISFIED_SQL}`, [...myAgents],
    )) as any[])[0]?.c ?? 0);
    const pausedRepos = new Set(s.listAutonomyStates().filter((state) => state.paused && state.scope !== "fleet").map((state) => state.scope));
    // Paused-repo and unmapped-repo tasks are excluded while filling the
    // candidate pool, not after it: otherwise enough of either can occupy
    // every ranked slot and starve runnable tasks. When either filter is on,
    // scan the ordered eligible set before applying the pool bound in memory.
    const refuseUnmapped = dorRequiresMappedWorkspace();
    const scanAll = pausedRepos.size > 0 || refuseUnmapped;
    const rows = s.nodeQuery(
      `SELECT tasks.id,tasks.title,tasks.type,tasks.estimate,tasks.ac_ids,tasks.spec_ref,tasks.review_kind,tasks.priority,tasks.updated_at,tasks.cluster,subj.spec_ref AS subject_spec_ref FROM tasks
       LEFT JOIN tasks subj ON subj.id=tasks.review_of
       WHERE ${eligibleSql} AND ${DISPATCH_DEPS_SATISFIED_SQL}
       ORDER BY tasks.priority ASC, tasks.updated_at ASC, tasks.rowid ASC${scanAll ? "" : ` LIMIT ${DISPATCH_CANDIDATE_POOL}`}`,
      [...myAgents],
    ) as DispatchTask[];
    const { pool, repoPaused: repoPausedCount, unmapped: unmappedCount } = fillDispatchPool(rows, {
      pausedRepos, workspaces: dispatch.workspaces, refuseUnmapped, limit: DISPATCH_CANDIDATE_POOL,
    });
    // gh-175: rank by fan-out (unfinished dependents), priority, age, review boost.
    const edges = s.nodeQuery(
      "SELECT d.task_id, d.blocker_id FROM task_dependencies d JOIN tasks t ON t.id=d.task_id WHERE t.status<>'done'", [],
    ) as DependencyEdge[];
    const ranked = rankDispatchCandidates(pool, edges, dispatch.scoring, Date.parse(now));
    const candidates = ranked.slice(0, DISPATCH_CANDIDATE_WINDOW);
    meta.eligible = candidates.length;
    const skip = (r: SkipReason) => { meta.skipped[r] = (meta.skipped[r] ?? 0) + 1; };
    if (repoPausedCount > 0) meta.skipped.repo_paused = repoPausedCount;
    if (unmappedCount > 0) meta.skipped.no_workspace = unmappedCount;
    if (depBlocked > 0) meta.skipped.blocked_deps = depBlocked;
    if (autonomyPaused(s.getAutonomyState("fleet"))) {
      if (candidates.length) meta.skipped.autonomy_paused = candidates.length;
      span.end("ok", undefined, matchAttrs(meta));
      return meta;
    }
    const policy = JSON.parse(node.policy_json || "{}");
    // Provider-level exhaustion observed from job results folds into the
    // node's attested caps — quotaAllows then blocks it on every node, and
    // dispatch.free_fallback promotes zero-cost harnesses while quota is scarce.
    // Node-local harness breakage (harness_health) overlays the same way.
    let capabilitiesJson = this.capacityCapabilities(node.capabilities_json);
    capabilitiesJson = mergeObservedQuota(capabilitiesJson, this.observedBrokenHarnesses(nodeId));
    // gh-566: all-down seat pools with a return ETA park tasks on the
    // earliest return — the same deferral seam gh-490 uses for quota resets.
    const seatEtas = this.seatReturnEtas(Date.parse(now));
    const rd = dispatch.reset_deferral;
    const billingHarnesses = new Set<string>(Object.keys(getDispatcherPolicy().billing_daily_caps));
    try {
      for (const h of JSON.parse(node.capabilities_json || "{}")?.harnesses ?? [])
        if (h?.billing === "per_request" && h?.id) billingHarnesses.add(h.id);
    } catch { /* malformed caps json falls through to match's own parse */ }
    // Per-(node,harness) backoff: dispatch-formed failures in the last 15 min
    // (excluding gh-327 hook-decided outcomes) park that harness — attested quota/readiness can lie (out-of-credits,
    // bad node-local config) and only execution reveals it.
    const avoid = new Set(
      (s.nodeQuery(
        "SELECT agent_id FROM jobs WHERE type='node' AND target_node_id=? AND dedupe_key LIKE 'dispatch:%' AND status='failed' AND substr(COALESCE(outcome_reason,''),1,5) <> 'hook_' AND substr(COALESCE(outcome_reason,''),1,10) <> 'lease_lost' AND datetime(finished_at) > datetime('now','-15 minutes')",
        [nodeId],
      ) as Array<{ agent_id: string }>).map(r => r.agent_id.split("@")[0]),
    );
    // gh-800: open signature breakers and fresh nodes, read once per poll.
    const signatureBoard = s.loadSignatureBoard();
    // gh-669: live jobs per lane, read once per poll (one job forms per poll).
    const laneInflight = Object.keys(dispatch.lanes).length ? inflightMap(s.nodeQuery(LANE_INFLIGHT_SQL, []) as any[]) : new Map<string, number>();
    for (const task of candidates) {
      meta.considered++;
      const claim = (s.nodeQuery("SELECT agent_id FROM claims WHERE task_id=? AND lease_expires>? LIMIT 1", [task.id, now]) as any[])[0];
      if (claim && !myAgents.has(claim.agent_id)) { skip("claimed"); continue; }
      if (wipGate && task.type !== "review") { skip("wip_gate"); continue; }
      // Review tasks depend on their subject to prevent reviewing unfinished
      // work — 'in_review' IS the delivered-awaiting-review state, so it
      // satisfies the dep. Otherwise review ↔ subject deadlock (gh-179).
      const depSatisfied = task.type === "review" ? "('done','in_review')" : "('done')";
      if ((s.nodeQuery(`SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocker_id WHERE d.task_id=? AND b.status NOT IN ${depSatisfied} LIMIT 1`, [task.id]))[0]) { skip("blocked_deps"); continue; }
      if ((s.nodeQuery("SELECT 1 FROM jobs WHERE task_id=? AND status IN ('queued','running') LIMIT 1", [task.id]))[0]) { skip("live_job"); continue; }
      // gh-669: lane cap — a cluster at dispatch.lanes.<c>.max_inflight live
      // jobs holds its siblings back; other clusters and unclustered work pass.
      if (laneAtCap(task.cluster, dispatch.lanes, laneInflight)) { skip("lane_cap"); continue; }
      // Cooldown: any dispatch-formed job that finished in the last 5 min
      // parks the task. Failure is the obvious case; a 'done' job on a task
      // still open means the agent couldn't complete it via the board —
      // re-dispatching instantly just reruns the same dead-end session.
      if ((s.nodeQuery("SELECT 1 FROM jobs WHERE type='node' AND task_id=? AND dedupe_key=? AND status IN ('failed','done') AND datetime(finished_at) > datetime('now','-5 minutes') LIMIT 1", [task.id, `dispatch:${task.id}`]))[0]) { skip("recent_failure"); continue; }
      // gh-490: parked until a constrained seat's reset passes — a timed
      // deferral, not a drop. Expired rows clear and the task dispatches.
      const parked = (s.nodeQuery("SELECT defer_until, harness, reason FROM dispatch_deferrals WHERE task_id=?", [task.id]))[0] as { defer_until: string; harness: string; reason: string } | undefined;
      // gh-800 signature deferrals are re-checked below — a smoke pass or a
      // new harness/node clears them instead of waiting out the window.
      if (parked && !String(parked.reason ?? "").startsWith("error_signature:")) {
        // gh-566: seat-return deferrals re-evaluate against the live gate —
        // a seat that reports back early releases its parked work now, and a
        // revised estimate shifts the wake-up to the new ETA.
        if (parked.reason?.startsWith("seat_return:")) {
          const eta = seatEtas.get(parked.harness);
          const gateOpen = launchableHarnesses(capabilitiesJson, [parked.harness], Date.parse(now)).includes(parked.harness);
          if (gateOpen || !eta || Date.parse(eta) <= Date.parse(now)) {
            s.nodeQuery("DELETE FROM dispatch_deferrals WHERE task_id=?", [task.id]);
            s.log("task", task.id, "deferral_expired", "dispatch", { defer_until: parked.defer_until, reason: parked.reason });
          } else {
            if (Date.parse(eta) !== Date.parse(parked.defer_until)) {
              s.nodeQuery("UPDATE dispatch_deferrals SET defer_until=?, reason=? WHERE task_id=?", [eta, `seat_return:${parked.harness} returns ${eta}`, task.id]);
              s.log("task", task.id, "deferral_revised", "dispatch", { harness: parked.harness, from: parked.defer_until, to: eta });
            }
            skip("deferred_seat_return"); continue;
          }
        } else if (Date.parse(parked.defer_until) > Date.parse(now)) { skip("deferred_reset"); continue; }
        else {
          s.nodeQuery("DELETE FROM dispatch_deferrals WHERE task_id=?", [task.id]);
          s.log("task", task.id, "deferral_expired", "dispatch", { defer_until: parked.defer_until });
        }
      }
      // A task claimed to one of this node's agents must be matched AS that
      // exact agent — constrain the search to its harness. Unconstrained,
      // harness_order picks claude first and the claim check then rejects the
      // mismatch, so claims on any non-top harness churned without executing.
      const matchDispatch = claim
        ? { ...dispatch, harness_order: [claim.agent_id.split("@")[0]], free_fallback: [] }
        : dispatch;
      // gh-800: skip a tripped (node, harness) pair, and refuse to retry a
      // task on the same node+harness+seat. No alternative → defer, named.
      const nowMs = Date.parse(now);
      const launchable = launchableHarnesses(capabilitiesJson, matchDispatch.harness_order, nowMs, matchDispatch.free_fallback);
      const plan = s.planForTask(nodeId, task.id, launchable, avoid, signatureBoard, nowMs, !claim);
      const taskAvoid = new Set(avoid);
      for (const h of plan.avoid) taskAvoid.add(h);
      if (plan.defer) {
        if (parked?.reason !== plan.defer.reason) {
          s.nodeQuery(
            `INSERT INTO dispatch_deferrals(task_id,harness,defer_until,reason,created_at) VALUES (?,?,?,?,?)
             ON CONFLICT(task_id) DO UPDATE SET harness=excluded.harness, defer_until=excluded.defer_until, reason=excluded.reason`,
            [task.id, plan.defer.harness, signatureDeferUntil(nowMs), plan.defer.reason, now],
          );
          s.log("task", task.id, "dispatch_decision", "dispatch", {
            decision: "defer", reason: plan.defer.reason, harness: plan.defer.harness, node_id: nodeId,
          });
          s.log("task", task.id, "deferred_signature", "dispatch", { harness: plan.defer.harness, reason: plan.defer.reason });
        }
        skip("error_signature");
        continue;
      }
      if (parked?.reason?.startsWith("error_signature:")) {
        s.nodeQuery("DELETE FROM dispatch_deferrals WHERE task_id=?", [task.id]);
        s.log("task", task.id, "deferral_expired", "dispatch", { defer_until: parked.defer_until, reason: parked.reason });
      }
      const result = matchTaskToNode(task, {
        name: node.name ?? nodeId,
        policy,
        capabilitiesJson,
        capabilitiesObservedAt: node.capabilities_observed_at,
      }, matchDispatch, routing, nowMs, taskAvoid);
      if ("skip" in result) {
        // gh-566: nothing launchable — but if the only blocker is a down seat
        // pool with a return ETA, park the task on the earliest return rather
        // than re-skipping every poll. Ordinary matching already ran, so live
        // fallback capacity wins first; the re-match opens only the returning
        // gates and asks which of them the task would take.
        if (result.skip === "no_harness" && seatEtas.size
            && (task.priority ?? 0) >= (rd?.urgent_below_priority ?? 2)) {
          const openCaps = reopenSeatGates(capabilitiesJson, node.capabilities_json ?? "{}", new Set(seatEtas.keys()));
          const hypo = matchTaskToNode(task, {
            name: node.name ?? nodeId, policy,
            capabilitiesJson: openCaps, capabilitiesObservedAt: node.capabilities_observed_at,
          }, matchDispatch, routing, Date.parse(now), taskAvoid);
          const eta = "match" in hypo ? seatEtas.get(hypo.match.harness) : undefined;
          if (eta && "match" in hypo) {
            s.nodeQuery(
              `INSERT INTO dispatch_deferrals(task_id,harness,defer_until,reason,created_at) VALUES (?,?,?,?,?)
               ON CONFLICT(task_id) DO UPDATE SET defer_until=excluded.defer_until, reason=excluded.reason`,
              [task.id, hypo.match.harness, eta, `seat_return:${hypo.match.harness} returns ${eta}`, now],
            );
            s.log("task", task.id, "deferred_seat_return", "dispatch", { harness: hypo.match.harness, defer_until: eta });
            skip("deferred_seat_return"); continue;
          }
        }
        skip(result.skip); continue;
      }
      const m = result.match;
      // A task claimed to one of this node's agents must run AS that agent —
      // the worker's claim_task only renews its own claim, so a different
      // harness would be denied and burn the attempt.
      if (claim && m.agent_id !== claim.agent_id) { skip("claimed"); continue; }
      // gh-490: a deferrable task routed to a near-spent seat whose window
      // resets soon gets parked until just-after reset — urgent priorities
      // (below urgent_below_priority) and seats with headroom dispatch now.
      const rdThreshold = rd?.threshold ?? 0;
      if (rdThreshold > 0 && (task.priority ?? 0) >= (rd?.urgent_below_priority ?? 2)) {
        const win = pickResetDeferral(
          s.nodeQuery("SELECT percent_used, reset_at FROM seat_quota_windows WHERE provider=?", [m.harness]) as { percent_used: number | null; reset_at: string | null }[],
          rdThreshold, (rd?.horizon_minutes ?? 360) * 60_000, Date.parse(now));
        if (win) {
          s.nodeQuery(
            `INSERT INTO dispatch_deferrals(task_id,harness,defer_until,reason,created_at) VALUES (?,?,?,?,?)
             ON CONFLICT(task_id) DO UPDATE SET defer_until=excluded.defer_until, reason=excluded.reason`,
            [task.id, m.harness, win.reset_at, `${m.harness} at ${win.percent_used}% used`, now],
          );
          s.log("task", task.id, "deferred_reset", "dispatch", { harness: m.harness, defer_until: win.reset_at, percent_used: win.percent_used });
          skip("deferred_reset"); continue;
        }
      }
      const id = `job-${randomUUID().slice(0, 8)}`;
      const rubric = getRubric(repoFromSpecRef(task.spec_ref));
      const resumeRow = (s.nodeQuery(
        `SELECT content FROM artifacts
         WHERE task_id=? AND kind='note' AND agent_id='underwright' AND title LIKE ?
           AND datetime(created_at) >= COALESCE((SELECT MAX(datetime(finished_at)) FROM jobs WHERE task_id=? AND status IN ('done','failed')), '')
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        [task.id, `${BLOCKER_RESOLVED_TITLE_PREFIX}%`, task.id],
      ))[0] as { content?: string } | undefined;
      const seatEnv = plan.seatEnv?.harness === m.harness ? plan.seatEnv.env : undefined;
      const spec = buildLaunchSpec({
        taskId: task.id, agentId: m.agent_id, host: node.name ?? nodeId, jobId: id,
        workspace: m.workspace, harness: m.harness, model: m.model, model_flag: m.model_flag,
        promptExtra: rubric?.prompt,
        resumeContext: resumeRow?.content,
        timeoutSeconds: launchTimeoutSeconds(task.estimate),
        env: seatEnv,
      });
      try {
        s.nodeQuery(
          `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,dedupe_key)
           VALUES (?,?,?,'node','',?,?,'dispatch:'||?)`,
          [id, task.id, m.agent_id, nodeId, JSON.stringify(spec), task.id],
        );
      } catch { skip("live_job"); continue; }
      for (const d of plan.decisions) s.log("task", task.id, "dispatch_decision", "dispatch", { ...d, node_id: nodeId });
      s.log("job", id, "submitted", "dispatch", {
        type: "node", via: "pull-through", target_node_id: nodeId, task_id: task.id,
        harness: m.harness, tier: m.tier, model: m.model ?? null, workspace: m.workspace,
        ...(plan.decisions.length ? { signature_decisions: plan.decisions } : {}),
        ...(seatEnv?.UW_SEAT ? { seat: seatEnv.UW_SEAT } : {}),
      });
      if (billingHarnesses.has(m.harness)) s.billingCharge(m.harness);
      meta.formed = true;
      span.end("ok", undefined, { ...matchAttrs(meta), task_id: task.id, harness: m.harness, tier: m.tier, model: m.model ?? null, job_id: id });
      return meta;
    }
    span.end("ok", undefined, matchAttrs(meta));
    return meta;
  }

  async pollNodeJob(token: string, sessionId: string, waitSeconds = 0, signal?: AbortSignal, exclude: string[] = []) {
    const waitMs = Math.max(0, Math.min(NODE_POLL_MAX_WAIT, waitSeconds)) * 1000;
    const deadline = Date.now() + waitMs;
    try {
      let emptyRetries = 0;
      while (true) {
        if (signal?.aborted) return nodeError("canceled", 499);
        const leased = this.leaseNodeJob(token, sessionId, exclude);
        if (!leased || !("empty" in leased)) return leased;
        if (Date.now() >= deadline) return leased;
        const backoff = Math.min(NODE_POLL_RETRY_MAX_MS, NODE_POLL_RETRY_MS * 2 ** Math.min(emptyRetries++, 3));
        await sleepSignal(Math.min(backoff, Math.max(1, deadline - Date.now())), signal);
      }
    } catch (error) {
      if ((error as { canceled?: boolean }).canceled) return nodeError("canceled", 499);
      throw error;
    }
  }

  renewNodeJob(token: string, sessionId: string, jobId: string, leaseToken: string, result?: string) {
    const principal = this.authenticateNode(token, sessionId);
    if ("error" in principal) return principal;
    const now = new Date().toISOString();
    const lease_expires = nodeExpiry(NODE_LEASE_SECONDS);
    const updated = this.nodeQuery(
      `UPDATE jobs SET lease_expires=?, result=COALESCE(?,result)
       WHERE id=? AND type='node' AND status='running' AND target_node_id=? AND runner_id=?
       AND session_id=? AND lease_token=? AND lease_expires>? RETURNING id`,
      [lease_expires, result === undefined ? null : boundNodeResult(result), jobId, principal.node_id, principal.node_id, sessionId, leaseToken, now],
    );
    if (updated.length) {
      this.log("job", jobId, "renewed", principal.node_id);
      return { id: jobId, lease_expires };
    }
    // gh-192: the lease lapsed while the server was unresponsive (DB stall) and
    // this is the first renew to get through. If the runner is still alive and
    // heartbeating this job as active, the lease is recoverable — re-own it
    // instead of 409ing, so a healthy agent run survives the stall window.
    const job = (this.nodeQuery(
      "SELECT * FROM jobs WHERE id=? AND type='node' AND status='running' AND target_node_id=? AND runner_id=? AND session_id=? AND lease_token=?",
      [jobId, principal.node_id, principal.node_id, sessionId, leaseToken],
    ))[0];
    if (job && this.nodeJobLiveClaimed(this, job)) {
      const graced = this.graceExtendNodeJob(this, job, principal.node_id);
      if (graced) return { id: jobId, lease_expires: graced };
    }
    return nodeError("job lease not owned or expired", 409);
  }

  finishNodeJob(token: string, sessionId: string, jobId: string, leaseToken: string, status: "done" | "failed", result: string, resultMetadata?: unknown) {
    const principal = this.authenticateNode(token, sessionId);
    if ("error" in principal) return principal;
    const bounded = boundNodeResult(result);
    let taskForReview: string | null = null;
    const res = this.nodeTransaction(s => {
      const job = (s.nodeQuery("SELECT * FROM jobs WHERE id=? AND type='node' AND target_node_id=?", [jobId, principal.node_id]))[0];
      if (!job) return nodeError("job lease not owned or expired", 409);
      if (job.lease_token !== leaseToken || job.session_id !== sessionId) return nodeError("job lease not owned or expired", 409);
      const digest = nodeReceiptDigest(job.attempt_id ?? "", status, bounded);
      if (job.status === "done" || job.status === "failed") {
        if (job.receipt_status === status && job.receipt_digest === digest) {
          return { id: jobId, status: job.status, attempt_id: job.attempt_id, receipt_digest: job.receipt_digest, idempotent: true };
        }
        return nodeError("conflicting completion", 409);
      }
      const now = new Date().toISOString();
      if (job.status !== "running" || !job.lease_expires || job.lease_expires <= now) {
        return nodeError("job lease not owned or expired", 409);
      }
      const metaObj = resultMetadata != null && typeof resultMetadata === "object" ? resultMetadata as Record<string, unknown> : undefined;
      const reportedReason = nodeOutcomeReason(status, metaObj);
      let finishedSpec: any = job.node_spec;
      if (typeof finishedSpec === "string") { try { finishedSpec = JSON.parse(finishedSpec); } catch { finishedSpec = {}; } }
      // gh-802: a draining daemon that could not finish an in-flight job
      // reports outcome_reason='lease_lost' before exiting its session —
      // requeue without a strike using the same retry policy as the sweeper.
      let leaseLostSuccessor: string | undefined;
      let finalResult = bounded;
      let finalMetaObj: Record<string, unknown> | undefined = metaObj;
      let outcomeReason: string | null;
      if (status === "failed" && reportedReason === "lease_lost") {
        const retry = getDispatcherPolicy().node_retry;
        let taskClosed = false;
        let evidenceCount: number | undefined;
        let ledgerLast: { status: string; summary: string; created_at?: string } | null = null;
        if (job.task_id) {
          const taskRow = (s.nodeQuery("SELECT status FROM tasks WHERE id=?", [job.task_id]))[0];
          taskClosed = taskRow?.status === "done" || taskRow?.status === "cancelled";
          const evRow = (s.nodeQuery("SELECT COUNT(*) AS c FROM evidence WHERE task_id=?", [job.task_id]))[0];
          evidenceCount = Number(evRow?.c ?? 0);
          const led = (s.nodeQuery("SELECT status, summary, created_at FROM task_ledger WHERE task_id=? ORDER BY created_at DESC LIMIT 1", [job.task_id]))[0];
          if (led) ledgerLast = { status: String(led.status), summary: String(led.summary ?? ""), created_at: isoTimestamp(led.created_at) ?? undefined };
        }
        if (!taskClosed && shouldRequeueLeaseLost(finishedSpec?.kind, s.nodeRetryDepth(job.id), retry)) {
          leaseLostSuccessor = `job-${randomUUID().slice(0, 8)}`;
        }
        const node = (s.nodeQuery("SELECT name, last_seen_at FROM nodes WHERE id=?", [principal.node_id]))[0];
        const report = buildLeaseLostReport({
          jobId: job.id,
          taskId: job.task_id,
          nodeId: principal.node_id,
          nodeName: node?.name ?? null,
          lastHeartbeatAt: (typeof metaObj?.last_heartbeat_at === "string" ? metaObj.last_heartbeat_at : null) ?? isoTimestamp(node?.last_seen_at) ?? isoTimestamp(job.started_at),
          leaseExpiredAt: isoTimestamp(job.lease_expires),
          existingResult: bounded || job.result,
          branch: metaObj?.branch && typeof metaObj.branch === "object" ? metaObj.branch as any : null,
          successorJobId: leaseLostSuccessor,
          evidenceCount,
          ledgerLast,
          source: "daemon_shutdown",
        });
        outcomeReason = report.outcomeReason;
        if (!finalResult.trim()) finalResult = boundNodeResult(report.result);
        finalMetaObj = { ...(metaObj ?? {}), ...report.metadata };
      } else {
        // gh-801: exit_nonzero (or no reported reason) is classified from the
        // result tail into its retry disposition; specific reported reasons
        // (timeout, aborted, spawn_error, hook_*) keep their meaning.
        outcomeReason = status === "failed" && !isHookOutcome(reportedReason) && (reportedReason === "exit_nonzero" || reportedReason === null)
          ? (classifyJobOutcome(bounded) ?? reportedReason) : reportedReason;
      }
      const mergedMeta = withUsage(finalMetaObj, finalMetaObj, parseResultJson(finalResult));
      const metadata = mergedMeta == null ? null : JSON.stringify(mergedMeta);
      const updated = s.nodeQuery(
        `UPDATE jobs SET status=?, result=?, finished_at=?, lease_expires=NULL, receipt_digest=?, receipt_status=?, result_metadata=?, outcome_reason=?
         WHERE id=? AND status='running' AND lease_token=? AND session_id=? AND lease_expires>? RETURNING id`,
        [status, finalResult, now, digest, status, metadata, outcomeReason, jobId, leaseToken, sessionId, now],
      );
      if (!updated.length) return nodeError("job lease not owned or expired", 409);
      if (leaseLostSuccessor) {
        const successorSpec = withLeaseLostResumeSpec(job.node_spec, {
          priorJobId: job.id,
          lastHeartbeatAt: (finalMetaObj?.last_heartbeat_at as string | null) ?? null,
          branch: (finalMetaObj?.branch as any) ?? null,
          pr: (finalMetaObj?.pr as string | null) ?? null,
        });
        s.nodeQuery(
          `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,dedupe_key,retry_of)
           VALUES (?,?,?,'node','',?,?,?,?)`,
          [leaseLostSuccessor, job.task_id ?? null, job.agent_id, job.target_node_id, successorSpec, job.dedupe_key ?? null, job.id],
        );
      }
      s.log("job", jobId, status, principal.node_id, {
        attempt_id: job.attempt_id, receipt_digest: digest,
        ...(isLeaseLostOutcome(outcomeReason) ? { reason: outcomeReason, ...(leaseLostSuccessor ? { successor: leaseLostSuccessor } : {}) } : {}),
      });
      // gh-327 / gh-802: hook-decided outcomes and daemon-shutdown lease_lost
      // say nothing about the harness or provider — never quarantine or mark quota.
      if (!isHookOutcome(outcomeReason) && !isLeaseLostOutcome(outcomeReason)) s.observeProviderOutcome(jobId, job.agent_id, status, finalResult, principal.node_id);
      if (job.task_id) s.notifyWatchers(job.task_id, `job ${jobId} (node) → ${status}`);
      if (finishedSpec?.kind === "configure-node") {
        const m = (metaObj ?? {}) as Record<string, unknown>;
        s.nodeAudit(principal.node_id, status === "done" ? "config_push_applied" : "config_push_failed", principal.node_id, {
          job_id: jobId, config_hash: m.config_hash ?? null, pushed_hash: m.pushed_hash ?? null,
          previous_hash: m.previous_hash ?? null, backup_path: m.backup_path ?? null,
        });
      }
      if (finishedSpec?.kind === "update") {
        const m = (metaObj ?? {}) as Record<string, unknown>;
        s.nodeAudit(principal.node_id, status === "done" ? "update_applied" : "update_failed", principal.node_id, {
          job_id: jobId, update_applied: m.update_applied === true, target_version: m.target_version ?? null,
          previous_version: m.previous_version ?? null, target_build_time: m.target_build_time ?? null,
        });
      }
      // A dispatch-formed job that reports done on a still-open task could not
      // close it (worker jobs hold no control-plane credential). Leaving the
      // task 'open' re-dispatches it after every cooldown — deterministic quota
      // burn. Delivered work (evidence, not blocked after it) moves to
      // in_review for the closer/reviewer path; undelivered work — a blocked
      // artifact, or no evidence at all — goes to 'blocked' (gh-286): out of
      // the dispatch pool but visible and claimable, never fossilized in review.
      if (status === "done" && job.task_id && job.dedupe_key?.startsWith("dispatch:")) {
        const undelivered = (s.nodeQuery(`SELECT ${undeliveredSql("sqlite")} AS u FROM tasks t WHERE t.id=?`, [job.task_id])[0] as any)?.u;
        // gh-527: a worker that exits with no board close-out at all — no
        // evidence, no blocked artifact — gets exactly one re-dispatch: its
        // output is attached as draft evidence so the retry (and human triage)
        // starts from real state. A worker that already escalated via a
        // 'blocked' artifact made a judgment call; that still blocks
        // immediately rather than earning a quota-burning retry. The telemetry
        // counter makes a prompt-deficient harness measurable, not anecdotal.
        const escalated = undelivered
          ? (s.nodeQuery("SELECT 1 FROM artifacts WHERE task_id=? AND kind='blocked' LIMIT 1", [job.task_id])).length > 0
          : false;
        const reminded = undelivered && !escalated
          ? (s.nodeQuery("SELECT 1 FROM artifacts WHERE task_id=? AND kind='note' AND title='draft-evidence' LIMIT 1", [job.task_id])).length > 0
          : false;
        let next = !undelivered ? "in_review" : escalated || reminded ? "blocked" : null;
        let decisionGateError: string | null = null;
        if (next === "in_review") {
          decisionGateError = s.decisionGateBlockAtomic(job.task_id, principal.node_id, "job_finish:in_review");
          if (decisionGateError) {
            // Park rather than advance: a blocked artifact would make the work
            // undelivered under gh-286, so this is a note plus blocked status.
            next = "blocked";
            s.postArtifactAtomic({ task_id: job.task_id, agent_id: principal.node_id, kind: "note", title: "decision-gate",
              content: `${decisionGateError}

Job ${jobId} finished with delivery evidence, but the in_review transition is gated. Record or supersede the pending decision, then reopen the task and move the delivered work through review.` });
          }
        }
        if (undelivered && !escalated && !reminded) {
          s.postArtifactAtomic({ task_id: job.task_id, agent_id: job.agent_id ?? principal.node_id, kind: "note", title: "draft-evidence",
            content: `Job ${jobId} (${job.agent_id ?? "dispatch"}) finished done without report_evidence/complete_task — task left open for one re-dispatch. Worker output:\n\n${bounded.slice(0, 4000)}` });
          telemetry().event("dispatch.job_done_no_evidence", { task_id: job.task_id, job_id: jobId, agent_id: job.agent_id ?? null, node_id: principal.node_id });
          s.log("task", job.task_id, "reminder", principal.node_id, { job_id: jobId, reason: "dispatch job done without completion evidence — one re-dispatch before block" });
          // release this job's dispatch claim so the grace re-dispatch is
          // eligible as soon as the finished-job cooldown passes — a dispatched
          // task is 'claimed', not 'open', and would otherwise wait out the
          // claim lease. Agent-scoped: a foreign claim stays.
          s.nodeQuery("DELETE FROM claims WHERE task_id=? AND agent_id=?", [job.task_id, job.agent_id]);
          s.nodeQuery("UPDATE tasks SET status='open', updated_at=datetime('now') WHERE id=? AND status='claimed' AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.task_id=tasks.id)", [job.task_id]);
        }
        // dispatched tasks are 'claimed' while their job runs — gating on
        // 'open' alone means the transition can never fire in-window, and a
        // second silent finish loops claim→sweep→re-dispatch instead of blocking
        const moved = next == null ? [] : s.nodeQuery(
          `UPDATE tasks SET status='${next}', updated_at=datetime('now') WHERE id=? AND status IN ('open','claimed') RETURNING id`,
          [job.task_id],
        );
        if (moved.length && next != null) {
          s.nodeQuery("DELETE FROM claims WHERE task_id=? AND agent_id=?", [job.task_id, job.agent_id]);
          s.log("task", job.task_id, next, principal.node_id, decisionGateError
            ? { reason: decisionGateError, job_id: jobId }
            : undelivered
              ? { reason: "dispatch job done without completion evidence — blocked for attention", job_id: jobId }
              : { reason: "dispatch job done; task not closed — queued for review", job_id: jobId });
          if (!undelivered && !decisionGateError) {
            s.unblockDependents(job.task_id, principal.node_id, "open");
            taskForReview = job.task_id;
          }
        }
      }
      if (status === "failed") s.dispatchFailStreakCeiling(job, principal.node_id, jobId, outcomeReason);
      return { id: jobId, status, attempt_id: job.attempt_id, receipt_digest: digest, ...(leaseLostSuccessor ? { successor: leaseLostSuccessor } : {}) };
    });
    // in_review is the "work delivered, considered for review" transition —
    // the repo rubric's review gate attaches here (also at complete_task for
    // repos where workers close tasks directly).
    if (taskForReview) {
      const task = this.getTask(taskForReview);
      if (task) this.spawnRubricReview(task, getRubric(repoFromSpecRef(task.spec_ref)));
    }
    return res;
  }

  nodeHeartbeat(token: string, sessionId: string, body: { capabilities_version?: number; active_job_id?: string; active_job_ids?: string[]; phase?: string } = {}) {
    const principal = this.authenticateNode(token, sessionId);
    if ("error" in principal) return principal;
    const now = new Date().toISOString();
    this.nodeQuery("UPDATE nodes SET last_seen_at=? WHERE id=?", [now, principal.node_id]);
    // gh-333: slide the session so a heartbeating daemon never hits a hard
    // hourly expiry (which 401s polls/renews and aborts every running job).
    this.nodeQuery("UPDATE nodes SET session_expires_at=? WHERE id=? AND session_epoch=?", [nodeExpiry(NODE_SESSION_SECONDS), principal.node_id, sessionId]);
    // The claimed-job set drives gh-192 sweeper grace: persist it whenever the
    // heartbeat carries one (new daemons send the full list; old daemons send
    // active_job_id only). Absent keys leave the last claim in place.
    if (body.active_job_ids !== undefined || body.active_job_id !== undefined) {
      const claimed = body.active_job_ids ?? (body.active_job_id ? [body.active_job_id] : []);
      this.nodeQuery("UPDATE nodes SET active_job_ids=? WHERE id=?", [JSON.stringify(claimed.slice(0, 32)), principal.node_id]);
    }
    // Liveness doubles as attestation freshness: nodes re-PUT capabilities
    // only when the inventory changes, so a quiet node's observed_at ages past
    // NODE_STALE_MS and every launch-agent probe is denied while heartbeats
    // keep landing. When the heartbeat echoes the stored capabilities_version
    // the node is asserting that inventory is still current — refresh it.
    if (typeof body.capabilities_version === "number" && body.capabilities_version > 0)
      this.nodeQuery(
        "UPDATE nodes SET capabilities_observed_at=? WHERE id=? AND capabilities_version=?",
        [now, principal.node_id, body.capabilities_version],
      );
    // gh-797: liveness is the node row (last_seen_at, active_job_ids,
    // capabilities_observed_at). A per-heartbeat audit row made events ~96%
    // noise and every full-table reader paid for it.
    const [row] = this.nodeQuery("SELECT * FROM nodes WHERE id=?", [principal.node_id]);
    // gh-279: carry the desired-build pin so the daemon can converge without
    // an operator pushing an update job per node.
    return { node_id: principal.node_id, server_time: now, ...projectNode(row), pinned_build: this.pinnedBuildForNode() };
  }

  putNodeCapabilities(token: string, sessionId: string, version: number, inventory: unknown) {
    const parsed = nodeInventorySchema.safeParse(inventory);
    if (!parsed.success) return nodeError("invalid inventory", 400);
    const principal = this.authenticateNode(token, sessionId);
    if ("error" in principal) return principal;
    const now = new Date().toISOString();
    const inventoryJson = JSON.stringify(parsed.data);
    if (inventoryJson.includes("uw_node_")) return nodeError("invalid inventory", 400);
    const prior = (this.nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [principal.node_id]))[0];
    this.auditQuotaTransitions(principal.node_id, prior?.capabilities_json, parsed.data.harnesses);
    // gh-279: pin convergence transitions are fleet evidence — audit them once
    // per (target, phase) change instead of on every capabilities refresh.
    const nextPin = (parsed.data as any).pin_status;
    if (nextPin) {
      let priorPin: any;
      try { priorPin = JSON.parse(prior?.capabilities_json ?? '{}').pin_status; } catch { priorPin = undefined; }
      if (priorPin?.target !== nextPin.target || priorPin?.phase !== nextPin.phase)
        this.nodeAudit(principal.node_id, nextPin.phase === 'failed' ? 'pin_failed' : nextPin.phase === 'applied' ? 'pin_applied' : 'pin_verifying', principal.node_id, nextPin);
    }
    this.nodeQuery(
      "UPDATE nodes SET last_seen_at=?, capabilities_json=?, capabilities_version=?, capabilities_observed_at=? WHERE id=?",
      [now, inventoryJson, version, now, principal.node_id],
    );
    this.clearSignaturesOnSmoke(principal.node_id, parsed.data.harnesses);
    // gh-797: the inventory itself is the capabilities record. Quota
    // transitions and pin phase changes are audited above; a row per refresh
    // is not.
    return { node_id: principal.node_id, version, server_time: now };
  }

  constructor(path = "underwright.db") {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.db.exec(NODES_SCHEMA);   // before migrate: v10 alters nodes
    this.db.exec(SCHEDULE_FIRINGS_SCHEMA);
    this.db.exec(OUTBOX_SCHEMA_SQLITE);
    this.migrate();
    this.db.exec(JOBS_INDEXES);
    this.db.exec(EVENTS_READ_INDEXES);
    this.db.exec(HELPERS_INDEXES);
  }

  /** Schema versioning via PRAGMA user_version. */
  private migrate() {
    const v = (this.db.pragma("user_version", { simple: true }) as number) ?? 0;
    if (v < 1) {
      // v1: widen evidence.kind CHECK to the full taxonomy.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS evidence_v1 (
          id          TEXT PRIMARY KEY,
          task_id     TEXT NOT NULL REFERENCES tasks(id),
          agent_id    TEXT NOT NULL,
          kind        TEXT NOT NULL CHECK (kind IN ('test_run','ci_check','review','coverage','deploy','contract_test','security_scan','smoke_test','mutation')),
          command     TEXT NOT NULL DEFAULT '',
          exit_code   INTEGER,
          output      TEXT NOT NULL DEFAULT '',
          ac_ids      TEXT NOT NULL DEFAULT '[]',
          created_at  TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT OR IGNORE INTO evidence_v1 SELECT * FROM evidence;
        DROP TABLE evidence;
        ALTER TABLE evidence_v1 RENAME TO evidence;
        PRAGMA user_version = 1;
      `);
    }
    if (v < 2) {
      // v2: task type drives DoD policy dispatch.
      const hasType = this.db
        .prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='type'")
        .get();
      if (!hasType) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN type TEXT NOT NULL DEFAULT 'feature';");
      }
      this.db.exec("PRAGMA user_version = 2;");
    }
    if (v < 3) {
      // v3: triage fields — severity + effort estimate (definition of ready).
      const cols = new Set(
        this.db.prepare("SELECT name FROM pragma_table_info('tasks')").all().map((r: any) => r.name)
      );
      if (!cols.has("severity")) this.db.exec("ALTER TABLE tasks ADD COLUMN severity TEXT NOT NULL DEFAULT 'normal';");
      if (!cols.has("estimate")) this.db.exec("ALTER TABLE tasks ADD COLUMN estimate TEXT NOT NULL DEFAULT '';");
      this.db.exec("PRAGMA user_version = 3;");
    }
    if (v < 4) {
      // v4: resource locks (file/folder/entity claims) for dedupe below task level.
      const has = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='locks'").get();
      if (!has) {
        this.db.exec(`CREATE TABLE locks (
          resource TEXT PRIMARY KEY, agent_id TEXT NOT NULL, task_id TEXT,
          lease_expires TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
      }
      this.db.exec("PRAGMA user_version = 4;");
    }
    if (v < 5) {
      for (const tbl of ["messages", "watches"]) {
        const has = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tbl);
        if (!has) {
          this.db.exec(tbl === "messages"
            ? `CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, to_agent TEXT NOT NULL, from_agent TEXT NOT NULL, task_id TEXT, body TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))`
            : `CREATE TABLE watches (agent_id TEXT NOT NULL, task_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (agent_id, task_id))`);
        }
      }
      this.db.exec("PRAGMA user_version = 5;");
    }
    if (v < 6) {
      this.db.transaction(() => {
        this.db.exec("ALTER TABLE jobs RENAME TO jobs_v5");
        this.db.exec(JOBS_SCHEMA);
        this.db.exec(`INSERT INTO jobs (id,task_id,agent_id,type,status,command,result,created_at,started_at,finished_at)
          SELECT id,task_id,agent_id,type,CASE WHEN status='running' THEN 'queued' ELSE status END,
          command,result,created_at,started_at,finished_at FROM jobs_v5`);
        this.db.exec("DROP TABLE jobs_v5; PRAGMA user_version = 6;");
      })();
    }
    if (v < 7) {
      // v7: artifacts.kind gains 'blocked' for escalation records.
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE artifacts_v7 (
            id          TEXT PRIMARY KEY,
            task_id     TEXT REFERENCES tasks(id),
            agent_id    TEXT NOT NULL,
            kind        TEXT NOT NULL CHECK (kind IN (${ARTIFACT_KIND_SQL})),
            title       TEXT NOT NULL DEFAULT '',
            content     TEXT NOT NULL,
            created_at  TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO artifacts_v7 (id, task_id, agent_id, kind, title, content, created_at)
            SELECT id, task_id, agent_id, kind, title, content, created_at FROM artifacts;
          DROP TABLE artifacts;
          ALTER TABLE artifacts_v7 RENAME TO artifacts;
          PRAGMA user_version = 7;
        `);
      })();
    }
    if (v < 8) {
      this.db.transaction(() => {
        this.db.exec("ALTER TABLE jobs RENAME TO jobs_v7");
        this.db.exec(JOBS_SCHEMA);
        this.db.exec(`INSERT INTO jobs (id,task_id,agent_id,type,status,command,host,target_agent_id,runner_id,lease_token,lease_expires,agent_spec,result,created_at,started_at,finished_at)
          SELECT id,task_id,agent_id,type,status,command,host,target_agent_id,runner_id,lease_token,lease_expires,agent_spec,result,created_at,started_at,finished_at FROM jobs_v7`);
        this.db.exec("DROP TABLE jobs_v7;");
        this.db.exec(JOBS_INDEXES);
        this.db.exec("PRAGMA user_version = 8;");
      })();
    }
    if (v < 9) {
      // v9: review tasks point at the subject they review.
      const cols = new Set(
        this.db.prepare("SELECT name FROM pragma_table_info('tasks')").all().map((r: any) => r.name)
      );
      if (!cols.has("review_of")) this.db.exec("ALTER TABLE tasks ADD COLUMN review_of TEXT;");
      if (!cols.has("review_kind")) this.db.exec("ALTER TABLE tasks ADD COLUMN review_kind TEXT;");
      this.db.exec("CREATE INDEX IF NOT EXISTS tasks_review_of ON tasks(review_of);");
      this.db.exec("PRAGMA user_version = 9;");
    }
    if (v < 11) {
      // v11: poll liveness distinct from generic last_seen_at so
      // "heartbeating but not polling" is a queryable condition. Numbered 11,
      // not 10: a salvaged build already stamped 10 for an unrelated tasks
      // migration on live DBs, so a v10 block would never run there.
      const cols = new Set(
        this.db.prepare("SELECT name FROM pragma_table_info('nodes')").all().map((r: any) => r.name)
      );
      if (!cols.has("last_poll_at")) this.db.exec("ALTER TABLE nodes ADD COLUMN last_poll_at TEXT;");
      this.db.exec("PRAGMA user_version = 11;");
    }
    if (v < 12) {
      // v12: the heartbeat's full claimed-job set, so the lease sweeper can
      // tell "runner alive but renew blocked" (gh-192) from genuinely lost.
      const cols = new Set(
        this.db.prepare("SELECT name FROM pragma_table_info('nodes')").all().map((r: any) => r.name)
      );
      if (!cols.has("active_job_ids")) this.db.exec("ALTER TABLE nodes ADD COLUMN active_job_ids TEXT;");
      this.db.exec("PRAGMA user_version = 12;");
    }
    if (v < 13) {
      // v13: cluster batching key on tasks, set from cluster:<name> labels by
      // github sync (gh-171) and consumed by shared-branch batching (gh-85).
      const cols = new Set(
        this.db.prepare("SELECT name FROM pragma_table_info('tasks')").all().map((r: any) => r.name)
      );
      if (!cols.has("cluster")) this.db.exec("ALTER TABLE tasks ADD COLUMN cluster TEXT NOT NULL DEFAULT '';");
      this.db.exec("PRAGMA user_version = 13;");
    }
    if (v < 14) {
      // v14: gh-560 — seat projections keep the full observation: parsed
      // counters + the raw doc, so absolute-unit rows (credits/usd) stop
      // losing everything except a mislabeled "percent".
      const addCols = (table: string, cols: [string, string][]) => {
        const have = new Set(
          this.db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((r: any) => r.name)
        );
        for (const [name, type] of cols) {
          if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type};`);
        }
      };
      addCols("seat_quota_windows", [
        ["unit", "TEXT"], ["used_value", "REAL"], ["limit_value", "REAL"],
        ["remaining", "REAL"], ["facts", "TEXT"], ["doc", "TEXT"], ["observation_id", "TEXT"],
      ]);
      addCols("seat_states", [["facts", "TEXT"], ["doc", "TEXT"], ["observation_id", "TEXT"]]);
      // v14 (gh-558): reuse library — helper source, content hash, lifecycle.
      const cols = new Set(
        this.db.prepare("SELECT name FROM pragma_table_info('helpers')").all().map((r: any) => r.name)
      );
      for (const [name, ddl] of HELPER_LIBRARY_COLUMNS)
        if (!cols.has(name)) this.db.exec(`ALTER TABLE helpers ADD COLUMN ${name} ${ddl};`);
      this.db.exec("PRAGMA user_version = 14;");
    }
    if (v < 15) {
      // v15 (gh-352): per-subscriber webhook delivery lease. Existing rows get
      // NULL lease columns, i.e. unleased and free for the next pass.
      const cols = new Set(
        this.db.prepare("SELECT name FROM pragma_table_info('outbox_deliveries')").all().map((r: any) => r.name)
      );
      if (!cols.has("lease_owner")) this.db.exec("ALTER TABLE outbox_deliveries ADD COLUMN lease_owner TEXT;");
      if (!cols.has("lease_until")) this.db.exec("ALTER TABLE outbox_deliveries ADD COLUMN lease_until TEXT;");
      this.db.exec("PRAGMA user_version = 15;");
    }
    if (v < 16) {
      // v16 (gh-748): decisions may name the expected decider; when present,
      // recordDecision refuses answers under any other identity.
      const cols = new Set(
        this.db.prepare("SELECT name FROM pragma_table_info('decisions')").all().map((r: any) => r.name)
      );
      if (!cols.has("expected_decider")) this.db.exec("ALTER TABLE decisions ADD COLUMN expected_decider TEXT;");
      this.db.exec("PRAGMA user_version = 16;");
    }
    if (v < 17) {
      // v17 (gh-755): admin pause/drain state on nodes; existing nodes run.
      const cols = new Set(
        this.db.prepare("SELECT name FROM pragma_table_info('nodes')").all().map((r: any) => r.name)
      );
      for (const [name, ddl] of NODE_OPERATIONAL_COLUMNS)
        if (!cols.has(name)) this.db.exec(`ALTER TABLE nodes ADD COLUMN ${name} ${ddl};`);
      this.db.exec("PRAGMA user_version = 17;");
    }
  }

  notifyWatchers(taskId: string, body: string) {
    const watchers = this.db.prepare("SELECT agent_id FROM watches WHERE task_id=?").all(taskId) as any[];
    const stmt = this.db.prepare("INSERT INTO messages (to_agent, from_agent, task_id, body) VALUES (?,?,?,?)");
    for (const w of watchers) stmt.run(w.agent_id, "underwright", taskId, body);
  }

  /** Audit write — and, for canonical lifecycle actions, the gh-326 outbox
   *  row. Callers run this on the mutation's transaction, so the event lands
   *  atomically with the state change. */
  log(entityType: string, entityId: string, action: string, actor: string, data: unknown = {}) {
    const now = new Date().toISOString();
    this.db
      .prepare("INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES (?,?,?,?,?,?)")
      .run(entityType, entityId, action, actor, JSON.stringify(data), now);
    const ev = outboxRecordFor(entityType, entityId, action, actor, data, now);
    if (ev) {
      if (ev.task_id === null && entityType === "job")
        ev.task_id = (this.db.prepare("SELECT task_id FROM jobs WHERE id=?").get(entityId) as any)?.task_id ?? null;
      this.db.prepare(`INSERT INTO outbox_events (event_id, event_type, entity_type, entity_id, task_id, actor, payload_json, created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(ev.event_id, ev.event_type, ev.entity_type, ev.entity_id, ev.task_id, ev.actor, ev.payload_json, ev.created_at);
    }
  }

  /** gh-326 pull cursor: events with id > after, oldest first. */
  listOutboxEvents(q: OutboxQuery = {}): OutboxPage {
    const { after, types, limit } = normalizeOutboxQuery(q);
    const filter = types.length ? ` AND event_type IN (${types.map(() => "?").join(",")})` : "";
    const rows = this.db.prepare(`SELECT * FROM outbox_events WHERE id > ?${filter} ORDER BY id LIMIT ?`)
      .all(after, ...types, limit) as any[];
    const events = rows.map(rowToOutboxEvent);
    return { events, next_after: events.length ? events[events.length - 1].id : after };
  }

  outboxHead(): number {
    return (this.db.prepare("SELECT COALESCE(MAX(id),0) AS m FROM outbox_events").get() as any).m as number;
  }

  getOutboxDelivery(subscriber: string): OutboxDeliveryState | null {
    const r = this.db.prepare("SELECT * FROM outbox_deliveries WHERE subscriber=?").get(subscriber) as any;
    return r ? { ...r, cursor: Number(r.cursor) } : null;
  }

  /** gh-352: unleased saves are conditional too — never regress the cursor,
   *  never overwrite a row another replica holds a live lease on. With a
   *  lease, the write lands only while `lease.owner` still holds it; it also
   *  renews the lease to `lease.until`. Returns whether the row was written. */
  saveOutboxDelivery(st: OutboxDeliveryState, lease?: OutboxLease): boolean {
    const vals = [st.cursor, st.attempts, st.next_attempt_at, st.last_status, st.last_error, st.delivered, st.dead_lettered, new Date().toISOString()];
    if (lease) {
      return this.db.prepare(`UPDATE outbox_deliveries SET cursor=?, attempts=?, next_attempt_at=?, last_status=?, last_error=?,
        delivered=?, dead_lettered=?, updated_at=?, lease_until=?
        WHERE subscriber=? AND lease_owner=? AND lease_until > ? AND cursor <= ?`)
        .run(...vals, lease.until, st.subscriber, lease.owner, lease.now, st.cursor).changes > 0;
    }
    return this.db.prepare(`INSERT INTO outbox_deliveries (cursor, attempts, next_attempt_at, last_status, last_error, delivered, dead_lettered, updated_at, subscriber)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(subscriber) DO UPDATE SET cursor=excluded.cursor, attempts=excluded.attempts,
      next_attempt_at=excluded.next_attempt_at, last_status=excluded.last_status, last_error=excluded.last_error,
      delivered=excluded.delivered, dead_lettered=excluded.dead_lettered, updated_at=excluded.updated_at
      WHERE outbox_deliveries.cursor <= excluded.cursor
        AND (outbox_deliveries.lease_owner IS NULL OR outbox_deliveries.lease_until <= excluded.updated_at)`)
      .run(...vals, st.subscriber).changes > 0;
  }

  /** gh-352: take (or re-take) the subscriber's delivery lease, creating the
   *  row from `init` when absent. Succeeds when the row is unleased, already
   *  ours, or its lease expired at `lease.now`; returns the current state, or
   *  null when another owner holds a live lease. */
  acquireOutboxLease(init: OutboxDeliveryState, lease: OutboxLease): OutboxDeliveryState | null {
    const won = this.db.prepare(`INSERT INTO outbox_deliveries (subscriber, cursor, attempts, next_attempt_at, last_status, last_error, delivered, dead_lettered, updated_at, lease_owner, lease_until)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(subscriber) DO UPDATE SET lease_owner=excluded.lease_owner, lease_until=excluded.lease_until
      WHERE outbox_deliveries.lease_owner IS NULL OR outbox_deliveries.lease_owner = excluded.lease_owner OR outbox_deliveries.lease_until <= ?`)
      .run(init.subscriber, init.cursor, init.attempts, init.next_attempt_at, init.last_status, init.last_error, init.delivered, init.dead_lettered,
        new Date().toISOString(), lease.owner, lease.until, lease.now).changes > 0;
    return won ? this.getOutboxDelivery(init.subscriber) : null;
  }

  releaseOutboxLease(subscriber: string, owner: string): void {
    this.db.prepare("UPDATE outbox_deliveries SET lease_owner=NULL, lease_until=NULL WHERE subscriber=? AND lease_owner=?").run(subscriber, owner);
  }

  private index(entityType: string, entityId: string, title: string, content: string) {
    this.db
      .prepare("INSERT INTO search_idx (entity_type, entity_id, title, content) VALUES (?,?,?,?)")
      .run(entityType, entityId, title, content);
  }

  /** gh-253: one batched dependency lookup for a whole task list — two grouped
   *  queries total instead of two per task. board()/listTasks() over hundreds
   *  of tasks ran hundreds of synchronous round trips on the single thread;
   *  that per-request burst is a prime suspect for the serve wedges. */
  private dependenciesBatch(rows: { id: string; status: TaskStatus; type?: string }[]): Map<string, ReturnType<SqliteStore['dependencies']>> {
    const out = new Map<string, ReturnType<SqliteStore['dependencies']>>();
    if (!rows.length) return out;
    const ids = rows.map(r => r.id);
    const marks = ids.map(() => '?').join(',');
    const blockers = this.timedRead('all', `SELECT d.task_id, t.id AS blocker_id, t.status FROM task_dependencies d
      JOIN tasks t ON t.id=d.blocker_id WHERE d.task_id IN (${marks}) ORDER BY t.id`, ids) as any[];
    const blocks = this.timedRead('all', `SELECT blocker_id, task_id FROM task_dependencies WHERE blocker_id IN (${marks}) ORDER BY task_id`, ids) as any[];
    const blockersBy = new Map<string, any[]>();
    for (const b of blockers) { const arr = blockersBy.get(b.task_id) ?? []; arr.push(b); blockersBy.set(b.task_id, arr); }
    const blocksBy = new Map<string, any[]>();
    for (const b of blocks) { const arr = blocksBy.get(b.blocker_id) ?? []; arr.push(b); blocksBy.set(b.blocker_id, arr); }
    for (const row of rows) {
      const deps = blockersBy.get(row.id) ?? [];
      const dependentType = row.type;
      const unfinished = deps.filter(t => t.status !== 'done' && !(dependentType === 'review' && t.status === 'in_review')).map(t => t.blocker_id as string);
      out.set(row.id, {
        blocked_by: deps.map(t => t.blocker_id as string),
        blocks: (blocksBy.get(row.id) ?? []).map(t => t.task_id as string),
        unfinished_blockers: unfinished,
        status: row.status === 'open' && unfinished.length ? 'blocked' : row.status,
      });
    }
    return out;
  }

  private dependencies(id: string, status: TaskStatus, dependentType?: string) {
    const blockers = this.db.prepare(`SELECT t.id, t.status FROM task_dependencies d
      JOIN tasks t ON t.id=d.blocker_id WHERE d.task_id=? ORDER BY t.id`).all(id) as any[];
    const blocks = this.db.prepare("SELECT task_id FROM task_dependencies WHERE blocker_id=? ORDER BY task_id").all(id) as any[];
    // A review task's subject parked at in_review IS delivered work — the
    // review exists to close it, so that blocker is satisfied there.
    const unfinished_blockers = blockers.filter(t => t.status !== "done" && !(dependentType === "review" && t.status === "in_review")).map(t => t.id as string);
    return { blocked_by: blockers.map(t => t.id as string), blocks: blocks.map(t => t.task_id as string),
      unfinished_blockers, status: status === "open" && unfinished_blockers.length ? "blocked" : status };
  }

  private resolveDependencyRefs(refs: string[]) {
    const blockers: string[] = [];
    for (const ref of refs) {
      const resolved = dependencyRefCandidates(ref).find(candidate => this.getTask(candidate));
      if (!resolved) return { error: `blocker ${ref} not found`, blockers };
      blockers.push(resolved);
    }
    return { blockers };
  }

  private validateDependencies(id: string, blockers: string[]) {
    for (const blocker of new Set(blockers)) {
      if (blocker === id) return `task ${id} cannot depend on itself`;
      if (!this.db.prepare("SELECT 1 FROM tasks WHERE id=?").get(blocker)) return `blocker ${blocker} not found`;
      const cycle = this.db.prepare(`WITH RECURSIVE ancestors(id) AS (
        SELECT blocker_id FROM task_dependencies WHERE task_id=?
        UNION SELECT d.blocker_id FROM task_dependencies d JOIN ancestors a ON d.task_id=a.id
      ) SELECT 1 FROM ancestors WHERE id=?`).get(blocker, id);
      if (cycle) return `dependency on ${blocker} would create a cycle`;
    }
  }

  private replaceDependencies(id: string, blockers: string[]) {
    this.db.prepare("DELETE FROM task_dependencies WHERE task_id=?").run(id);
    const insert = this.db.prepare("INSERT INTO task_dependencies (task_id, blocker_id) VALUES (?,?)");
    for (const blocker of new Set(blockers)) insert.run(id, blocker);
  }

  private unblockDependents(blockerId: string, actor: string, prevBlockerStatus?: string) {
    const dependents = this.db.prepare(`SELECT t.id, t.status, t.type FROM task_dependencies d
      JOIN tasks t ON t.id=d.task_id WHERE d.blocker_id=?`).all(blockerId) as any[];
    if (!dependents.length) return;
    const blocker = this.db.prepare("SELECT title, spec_ref FROM tasks WHERE id=?").get(blockerId) as { title?: string; spec_ref?: string | null } | undefined;
    const latestEv = this.db.prepare(
      "SELECT kind, command, exit_code, output FROM evidence WHERE task_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1"
    ).get(blockerId) as { kind?: string; command?: string; exit_code?: number | null; output?: string } | undefined;
    const evFirst = (latestEv?.output ?? "").split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? "";
    const evidenceSummary = latestEv
      ? `${latestEv.kind}${latestEv.exit_code != null ? ` (exit ${latestEv.exit_code})` : ""}${evFirst || latestEv.command ? `: ${evFirst || latestEv.command}` : ""}`
      : null;
    const reopenBlocked = shouldReopenOnDepSatisfied(loadPolicy());
    for (const t of dependents) {
      if (t.status === "done") continue;
      // If a review task was already satisfied when its subject entered in_review,
      // completing the subject later should not emit a duplicate unblock event.
      if (prevBlockerStatus === "in_review" && t.type === "review") continue;
      const remaining = this.dependencies(t.id, t.status, t.type).unfinished_blockers;
      // Ignore transitions (e.g. in_review for a non-review dependent) where this
      // blocker is still unsatisfied for this dependent.
      if (remaining.includes(blockerId)) continue;
      let reopened = false;
      if (t.status === "blocked" && remaining.length === 0 && reopenBlocked) {
        this.db.prepare("UPDATE tasks SET status='open', updated_at=datetime('now') WHERE id=? AND status='blocked'").run(t.id);
        reopened = true;
      }
      const unblocked = (t.status === "open" || reopened) && remaining.length === 0;
      this.log("task", t.id, unblocked ? "unblocked" : "blocker_completed", actor, {
        blocker_id: blockerId,
        unfinished_blockers: remaining,
        ...(reopened ? { reopened: true } : {}),
      });
      this.notifyWatchers(t.id, unblocked
        ? `task ${t.id} unblocked${reopened ? " (reopened → open)" : ""}: all blockers done (completed ${blockerId})`
        : `task ${t.id}: blocker ${blockerId} completed; remaining blockers: ${remaining.join(", ") || "none"}`);
      if (unblocked) {
        const priorBlocked = this.db.prepare(
          "SELECT id FROM artifacts WHERE task_id=? AND kind='blocked' ORDER BY created_at DESC, rowid DESC LIMIT 1"
        ).get(t.id) as { id?: string } | undefined;
        const note = formatBlockerResolvedArtifact({
          blockerId,
          blockerTitle: blocker?.title,
          blockerSpecRef: blocker?.spec_ref,
          actor,
          reopened,
          evidenceSummary,
          priorBlockedArtifactId: priorBlocked?.id ?? null,
        });
        this.postArtifact({ task_id: t.id, agent_id: "underwright", kind: "note", title: note.title, content: note.content });
      }
    }
  }

  createTask(args: CreateTaskArgs) {
    const { args: seeded, error } = expandTemplate(args, loadPolicy());
    if (error) return { error };
    return this.db.transaction(() => this.createTaskAtomic(seeded)).immediate();
  }

  private createTaskAtomic(a: CreateTaskArgs) {
    const id = a.id ?? `task-${randomUUID().slice(0, 8)}`;
    const subject = a.review_of?.trim()
      ? this.db.prepare("SELECT id, type FROM tasks WHERE id=?").get(a.review_of.trim()) as { id: string; type: string } | undefined
      : undefined;
    const linked = linkedReviewArgs(a, subject ?? null);
    if (linked.error) return { error: linked.error };
    a = linked.args;
    const depRefs = this.resolveDependencyRefs(a.blocked_by ?? []);
    if (depRefs.error) return { error: depRefs.error };
    const invalid = this.validateDependencies(id, depRefs.blockers);
    if (invalid) return { error: invalid };
    this.db
      .prepare(
        `INSERT INTO tasks (id, title, description, spec_ref, ac_ids, priority, ownership, created_by, type, severity, estimate, review_of, review_kind, cluster)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id, a.title, a.description ?? "", a.spec_ref ?? null,
        JSON.stringify(a.ac_ids ?? []), a.priority ?? 2,
        JSON.stringify(a.ownership ?? {}), a.created_by ?? "human",
        a.type ?? "feature", a.severity ?? "normal", a.estimate ?? "",
        linked.reviewOf, a.review_kind ?? null, a.cluster ?? ""
      );
    this.replaceDependencies(id, depRefs.blockers);
    this.log("task", id, "created", a.created_by ?? "human", a);
    return this.getTask(id);
  }

  listTemplates() {
    return allTemplates(loadPolicy());
  }

  getTask(id: string) {
    const t = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as any;
    if (!t) return null;
    const claim = this.db.prepare("SELECT * FROM claims WHERE task_id = ?").get(id) ?? null;
    return {
      ...t, ...this.dependencies(id, t.status, t.type),
      ac_ids: JSON.parse(t.ac_ids), ownership: JSON.parse(t.ownership), claim,
      artifacts: this.listArtifacts(id),
      ledger: this.listLedger(id),
      reviews: this.reviewIds(id),
      usage: this.taskUsage(id),
    };
  }

  taskUsage(id: string) {
    const rows = this.db
      .prepare("SELECT result, result_metadata FROM jobs WHERE task_id=? AND status IN ('done','failed')")
      .all(id) as { result: string | null; result_metadata: string | null }[];
    return sumUsage(rows.map(r => {
      let meta: unknown;
      try { meta = r.result_metadata ? JSON.parse(r.result_metadata) : undefined; } catch { meta = undefined; }
      return extractUsage(meta) ?? extractUsage(parseResultJson(r.result));
    }));
  }

  private reviewIds(id: string): string[] {
    return (this.db.prepare("SELECT id FROM tasks WHERE review_of=? ORDER BY id").all(id) as { id: string }[])
      .map((row) => row.id);
  }

  setTaskStatus(id: string, status: TaskStatus, actor: string) {
    return this.db.transaction(() => this.setTaskStatusAtomic(id, status, actor)).immediate();
  }

  private setTaskStatusAtomic(id: string, status: TaskStatus, actor: string) {
    const t = this.getTask(id);
    if (!t) return { error: `task ${id} not found` };
    const raw = this.db.prepare("SELECT status FROM tasks WHERE id=?").get(id) as any;
    if (raw.status === status) return { id, status };
    const gateErr = this.decisionGateBlockAtomic(id, actor, `status:${status}`);
    if (gateErr) return { error: gateErr };
    if (status === "in_review" && (this.db.prepare(`SELECT ${undeliveredSql("sqlite")} AS u FROM tasks t WHERE t.id=?`).get(id) as any).u) {
      return { error: UNDELIVERED_IN_REVIEW_ERROR(id) };
    }
    this.db.prepare("UPDATE tasks SET status=?, updated_at=datetime('now') WHERE id=?").run(status, id);
    this.log("task", id, `status:${status}`, actor);
    this.notifyWatchers(id, `task ${id} → ${status}`);
    if ((status === "done" || status === "in_review") && raw.status !== status) {
      this.unblockDependents(id, actor, raw.status);
    }
    return { id, status };
  }

  /** gh-571: explicit blocked → open transition. Refuses unless the task is
   *  stored `blocked` and has zero unfinished dependency blockers. */
  reopenTask(id: string, actor: string, reason?: string) {
    return this.db.transaction(() => this.reopenTaskAtomic(id, actor, reason)).immediate();
  }

  private reopenTaskAtomic(id: string, actor: string, reason?: string) {
    const t = this.getTask(id);
    if (!t) return { error: `task ${id} not found` };
    const raw = this.db.prepare("SELECT status FROM tasks WHERE id=?").get(id) as { status: TaskStatus };
    const remaining = t.unfinished_blockers as string[];
    if (remaining.length) {
      return { error: `task ${id} still has unfinished blockers: ${remaining.join(", ")}`, unfinished_blockers: remaining };
    }
    if (raw.status !== "blocked") return { error: `task ${id} is ${raw.status}, not blocked — reopen only moves blocked → open` };
    this.db.prepare("UPDATE tasks SET status='open', updated_at=datetime('now') WHERE id=? AND status='blocked'").run(id);
    this.log("task", id, "status:open", actor, { from: "blocked", reopened: true, ...(reason ? { reason } : {}) });
    this.notifyWatchers(id, `task ${id} reopened (blocked → open) by ${actor}${reason ? `: ${reason}` : ""}`);
    const priorBlocked = this.db.prepare(
      "SELECT id FROM artifacts WHERE task_id=? AND kind='blocked' ORDER BY created_at DESC, rowid DESC LIMIT 1"
    ).get(id) as { id?: string } | undefined;
    const note = formatBlockerResolvedArtifact({
      blockerId: "manual reopen",
      actor,
      reopened: true,
      evidenceSummary: reason ?? null,
      priorBlockedArtifactId: priorBlocked?.id ?? null,
    });
    this.postArtifact({ task_id: id, agent_id: "underwright", kind: "note", title: note.title, content: note.content });
    return { ...this.getTask(id), reopened: true };
  }

  updateTask(id: string, patch: Partial<CreateTaskArgs>, actor: string) {
    return this.db.transaction(() => this.updateTaskAtomic(id, patch, actor)).immediate();
  }

  private updateTaskAtomic(id: string, patch: Partial<CreateTaskArgs>, actor: string) {
    const t = this.getTask(id);
    if (!t) return { error: `task ${id} not found` };
    const raw = this.db.prepare("SELECT status FROM tasks WHERE id=?").get(id) as { status: TaskStatus };
    const hadUnfinished = (t.unfinished_blockers as string[]).length > 0;
    const sets: string[] = [];
    const vals: any[] = [];
    for (const k of ["title", "description", "spec_ref", "type", "severity", "estimate", "priority", "cluster"] as const) {
      if (patch[k] !== undefined) { sets.push(`${k}=?`); vals.push(patch[k]); }
    }
    if (patch.ac_ids !== undefined) { sets.push("ac_ids=?"); vals.push(JSON.stringify(patch.ac_ids)); }
    if (patch.blocked_by !== undefined) {
      const resolved = this.resolveDependencyRefs(patch.blocked_by);
      if (resolved.error) return { error: resolved.error };
      const invalid = this.validateDependencies(id, resolved.blockers);
      if (invalid) return { error: invalid };
      this.replaceDependencies(id, resolved.blockers);
    }
    if (!sets.length && patch.blocked_by === undefined) return { id, unchanged: true };
    sets.push("updated_at=datetime('now')");
    this.db.prepare(`UPDATE tasks SET ${sets.join(",")} WHERE id=?`).run(...vals, id);
    this.log("task", id, "updated", actor, patch);
    // gh-571: a stored-blocked task re-evaluates on any blocked_by patch, even
    // when it had zero edges — otherwise a dep-free blocked task can never reopen.
    if (patch.blocked_by !== undefined && (hadUnfinished || raw.status === "blocked") && raw.status !== "done") {
      const updatedType = patch.type ?? t.type;
      const remaining = this.dependencies(id, raw.status, updatedType).unfinished_blockers;
      if (remaining.length === 0) {
        let reopened = false;
        if (raw.status === "blocked" && shouldReopenOnDepSatisfied(loadPolicy())) {
          this.db.prepare("UPDATE tasks SET status='open', updated_at=datetime('now') WHERE id=? AND status='blocked'").run(id);
          reopened = true;
        }
        if (raw.status === "open" || reopened) {
          this.log("task", id, "unblocked", actor, {
            cleared_blockers: true,
            unfinished_blockers: [],
            ...(reopened ? { reopened: true } : {}),
          });
          this.notifyWatchers(id, `task ${id} unblocked${reopened ? " (reopened → open)" : ""}: dependencies cleared by ${actor}`);
          const priorBlocked = this.db.prepare(
            "SELECT id FROM artifacts WHERE task_id=? AND kind='blocked' ORDER BY created_at DESC, rowid DESC LIMIT 1"
          ).get(id) as { id?: string } | undefined;
          const note = formatBlockerResolvedArtifact({
            blockerId: "dependencies cleared",
            actor,
            reopened,
            priorBlockedArtifactId: priorBlocked?.id ?? null,
          });
          this.postArtifact({ task_id: id, agent_id: "underwright", kind: "note", title: note.title, content: note.content });
        }
      }
    }
    return this.getTask(id);
  }

  linkTask(id: string, spec_ref: string) {
    const t = this.getTask(id);
    if (!t) return { error: `task ${id} not found` };
    this.db.prepare("UPDATE tasks SET spec_ref=?, updated_at=datetime('now') WHERE id=?").run(spec_ref, id);
    this.log("task", id, "linked", "sync", { spec_ref });
    return { id, spec_ref };
  }

  /** gh-321: re-key a task, preserving history — clone the row under the new
   *  id, reparent every task-scoped table, then drop the old key. Multi-repo
   *  sync uses this to free a collided gh-N back to the primary repo. */
  renameTask(oldId: string, newId: string, actor: string): any {
    if (oldId === newId) return { error: 'same task id' };
    return this.db.transaction(() => {
      if (!this.db.prepare('SELECT id FROM tasks WHERE id=?').get(oldId)) return { error: `task ${oldId} not found` };
      if (this.db.prepare('SELECT id FROM tasks WHERE id=?').get(newId)) return { error: `task ${newId} already exists` };
      this.db.prepare(`INSERT INTO tasks (id,title,description,spec_ref,ac_ids,type,severity,estimate,cluster,review_of,review_kind,status,priority,ownership,created_by,created_at,updated_at)
        SELECT ?,title,description,spec_ref,ac_ids,type,severity,estimate,cluster,review_of,review_kind,status,priority,ownership,created_by,created_at,updated_at FROM tasks WHERE id=?`).run(newId, oldId);
      for (const sql of [
        'UPDATE task_ledger SET task_id=? WHERE task_id=?',
        'UPDATE task_dependencies SET task_id=? WHERE task_id=?',
        'UPDATE task_dependencies SET blocker_id=? WHERE blocker_id=?',
        'UPDATE jobs SET task_id=? WHERE task_id=?',
        'UPDATE claims SET task_id=? WHERE task_id=?',
        'UPDATE artifacts SET task_id=? WHERE task_id=?',
        'UPDATE evidence SET task_id=? WHERE task_id=?',
        'UPDATE locks SET task_id=? WHERE task_id=?',
        'UPDATE locks SET resource=? WHERE resource=?',
        'UPDATE messages SET task_id=? WHERE task_id=?',
        'UPDATE watches SET task_id=? WHERE task_id=?',
        'UPDATE node_workers SET task_id=? WHERE task_id=?',
        'UPDATE outbox_events SET task_id=? WHERE task_id=?',
        'UPDATE tasks SET review_of=? WHERE review_of=?',
        "UPDATE events SET entity_id=? WHERE entity_type='task' AND entity_id=?",
      ]) this.db.prepare(sql).run(newId, oldId);
      this.db.prepare('DELETE FROM tasks WHERE id=?').run(oldId);
      this.log('task', newId, 'renamed', actor, { from: oldId });
      return { id: newId, from: oldId };
    }).immediate();
  }


  /** gh-286 reconciliation: in_review tasks without completion evidence (or
   *  blocked after it) are fossils — move them to 'blocked'. Unclaimed only:
   *  a live claim means someone is working it. Idempotent; runs each sweep. */
  reconcileInReview(actor = "sweeper") {
    return this.db.transaction(() => {
      const ids = (this.db.prepare(
        `UPDATE tasks AS t SET status='blocked', updated_at=datetime('now')
         WHERE t.status='in_review' AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.task_id=t.id) AND ${undeliveredSql("sqlite")}
         RETURNING id`,
      ).all() as { id: string }[]).map(r => r.id);
      for (const id of ids) {
        this.log("task", id, "reconciled", actor, { from: "in_review", to: "blocked", reason: "no completion evidence" });
        this.notifyWatchers(id, `task ${id} → blocked (in_review without completion evidence)`);
      }
      return { reconciled: ids };
    }).immediate();
  }

  listTaskIds(status: TaskStatus) {
    return (this.db.prepare("SELECT id FROM tasks WHERE status=?").all(status) as { id: string }[]).map(r => r.id);
  }

  listTasks(status?: TaskStatus) {
    const rows = this.db.prepare("SELECT id, title, status, type, priority, spec_ref FROM tasks ORDER BY priority, created_at").all() as any[];
    const batch = this.dependenciesBatch(rows);
    return rows.map(t => ({ ...t, ...batch.get(t.id) }))
      .filter(t => !status || t.status === status);
  }

  /** Atomic claim with lease. Returns the claim or an error string. */
  claimTask(taskId: string, agentId: string, ttlSeconds = 1800, scope: object = {}) {
    return this.db.transaction(() => this.claimTaskAtomic(taskId, agentId, ttlSeconds, scope)).immediate();
  }

  private claimTaskAtomic(taskId: string, agentId: string, ttlSeconds = 1800, scope: object = {}) {
    const task = this.getTask(taskId);
    if (!task) return { error: `task ${taskId} not found` };
    if (task.status === "done") return { error: `task ${taskId} is already done` };

    const existing = this.db.prepare("SELECT * FROM claims WHERE task_id = ?").get(taskId) as any;
    const now = new Date().toISOString();
    if (existing && existing.lease_expires > now && existing.agent_id !== agentId) {
      return { error: `task ${taskId} is claimed by ${existing.agent_id} until ${existing.lease_expires}` };
    }

    if (task.unfinished_blockers.length) {
      return { error: `task ${taskId} is blocked by unfinished tasks: ${task.unfinished_blockers.join(", ")}` };
    }

    const dor = evaluateDoR(task, loadPolicy());
    if (!dor.ready) {
      return { error: `task ${taskId} is not ready to claim: ${dor.missing.join("; ")}. Triage it first (update_task).` };
    }

    if (task.type === "review" && task.review_of && existing?.agent_id !== agentId) {
      const independence = reviewIndependenceError(agentId, this.implementerOf(task.review_of), task.review_of);
      if (independence) return { error: independence };
    }

    const expires = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    this.db
      .prepare(
        `INSERT INTO claims (task_id, agent_id, lease_expires, scope) VALUES (?,?,?,?)
         ON CONFLICT(task_id) DO UPDATE SET agent_id=excluded.agent_id, lease_expires=excluded.lease_expires, scope=excluded.scope`
      )
      .run(taskId, agentId, expires, JSON.stringify(scope));
    this.db.prepare("UPDATE tasks SET status='claimed', updated_at=datetime('now') WHERE id=?").run(taskId);
    this.log("task", taskId, "claimed", agentId, { ttlSeconds, scope });

    // Auto-lock the task's declared ownership paths — dedupe below task level.
    const paths = (task.ownership as any)?.paths ?? [];
    if (paths.length) {
      const lr = this.claimResources(paths, agentId, taskId, ttlSeconds);
      if ((lr as any).error) return { task_id: taskId, agent_id: agentId, lease_expires: expires, warning: `claimed task but resource locks conflict: ${JSON.stringify((lr as any).conflicts)}` };
    }
    return { task_id: taskId, agent_id: agentId, lease_expires: expires };
  }

  claimResources(resources: string[], agentId: string, taskId?: string, ttlSeconds = 1800) {
    const now = new Date().toISOString();
    const conflicts = (this.checkLocks(resources) as any[]).filter(
      (l: any) => l.agent_id !== agentId && l.lease_expires > now
    );
    if (conflicts.length) return { error: "locked", conflicts };
    const expires = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO locks (resource, agent_id, task_id, lease_expires) VALUES (?,?,?,?)
       ON CONFLICT(resource) DO UPDATE SET agent_id=excluded.agent_id, task_id=excluded.task_id, lease_expires=excluded.lease_expires`
    );
    for (const r of resources) stmt.run(r, agentId, taskId ?? null, expires);
    this.log("locks", resources.join(","), "claimed", agentId, { task_id: taskId, ttlSeconds });
    return { claimed: resources, lease_expires: expires };
  }

  releaseResources(resources: string[], agentId: string) {
    const stmt = this.db.prepare("DELETE FROM locks WHERE resource=? AND agent_id=?");
    for (const r of resources) stmt.run(r, agentId);
    this.log("locks", resources.join(","), "released", agentId);
    return { released: resources };
  }

  checkLocks(resources: string[]) {
    if (!resources.length) return [];
    const now = new Date().toISOString();
    const marks = resources.map(() => "?").join(",");
    return this.db
      .prepare(`SELECT * FROM locks WHERE resource IN (${marks}) AND lease_expires > ?`)
      .all(...resources, now);
  }

  sendMessage(to: string, from: string, body: string, taskId?: string) {
    this.db.prepare("INSERT INTO messages (to_agent, from_agent, task_id, body) VALUES (?,?,?,?)")
      .run(to, from, taskId ?? null, body);
    this.log("message", to, "sent", from, { task_id: taskId });
    return { sent: to };
  }

  inbox(agentId: string, unreadOnly = true) {
    const rows = unreadOnly
      ? this.db.prepare("SELECT * FROM messages WHERE to_agent=? AND read=0 ORDER BY id").all(agentId)
      : this.db.prepare("SELECT * FROM messages WHERE to_agent=? ORDER BY id").all(agentId);
    this.db.prepare("UPDATE messages SET read=1 WHERE to_agent=? AND read=0").run(agentId);
    return rows;
  }

  conversation(a: string, b: string, limit = 200) {
    const rows = this.db.prepare(
      `SELECT * FROM messages WHERE (to_agent=? AND from_agent=?) OR (to_agent=? AND from_agent=?)
       ORDER BY id DESC LIMIT ?`,
    ).all(a, b, b, a, Math.max(1, Math.min(1000, Math.floor(limit)))) as any[];
    return rows.reverse();
  }

  watchTask(agentId: string, taskId: string) {
    this.db.prepare("INSERT OR IGNORE INTO watches (agent_id, task_id) VALUES (?,?)").run(agentId, taskId);
    this.log("watch", taskId, "watching", agentId);
    return { watching: taskId };
  }

  releaseTask(taskId: string, agentId: string, scoped = false) {
    return this.db.transaction(() => {
      const claim = this.db.prepare("SELECT agent_id FROM claims WHERE task_id = ?").get(taskId) as any;
      if (!claim) return { error: `task ${taskId} is not claimed` };
      if (claim.agent_id !== agentId) return { error: `task ${taskId} is claimed by ${claim.agent_id}` };
      this.db.prepare("DELETE FROM claims WHERE task_id = ?").run(taskId);
      // Release the lease without undoing an explicit blocked/review transition.
      this.db.prepare("UPDATE tasks SET status='open', updated_at=datetime('now') WHERE id=? AND status='claimed'").run(taskId);
      this.log("task", taskId, "released", agentId);
      const dispatched = scoped ? undefined : this.dispatchNext(agentId, taskId, "release");
      return { released: taskId, ...(dispatched ? { dispatched } : {}) };
    }).immediate();
  }

  renewLease(taskId: string, agentId: string, ttlSeconds = 1800) {
    const claim = this.db.prepare("SELECT agent_id FROM claims WHERE task_id = ?").get(taskId) as any;
    if (!claim || claim.agent_id !== agentId) return { error: `task ${taskId} not claimed by ${agentId}` };
    const expires = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    this.db.prepare("UPDATE claims SET lease_expires=? WHERE task_id=?").run(expires, taskId);
    return { task_id: taskId, lease_expires: expires };
  }

  /** Reclaim leases and publish their effects atomically, even across servers. */
  sweepExpiredClaims() {
    const { reclaimed, notifications } = this.db.transaction(() => {
      const now = new Date().toISOString();
      const expired = this.db.prepare("SELECT * FROM claims WHERE lease_expires <= ?").all(now) as any[];
      const remove = this.db.prepare("DELETE FROM claims WHERE task_id=?");
      const reopen = this.db.prepare("UPDATE tasks SET status='open', updated_at=datetime('now') WHERE id=? AND status='claimed'");
      const taskTitle = this.db.prepare("SELECT title FROM tasks WHERE id=?");
      const notes: { task_id: string; title: string; agent_id: string; reopened: boolean; lease_expires: string }[] = [];
      for (const claim of expired) {
        remove.run(claim.task_id);
        const reopened = reopen.run(claim.task_id).changes > 0;
        const row = taskTitle.get(claim.task_id) as { title?: string } | undefined;
        this.log("task", claim.task_id, "lease_expired", "lease-sweeper", {
          agent_id: claim.agent_id, lease_expires: claim.lease_expires, reopened,
        });
        this.notifyWatchers(claim.task_id,
          `task ${claim.task_id} lease expired (${claim.agent_id})${reopened ? " → open" : ""}`);
        notes.push({
          task_id: claim.task_id as string,
          title: row?.title ?? "",
          agent_id: claim.agent_id as string,
          reopened,
          lease_expires: claim.lease_expires as string,
        });
      }
      return { reclaimed: expired.map(claim => claim.task_id as string), notifications: notes };
    }).immediate();
    if (notifications.length > 0) {
      const policy = loadPolicy();
      for (const n of notifications) {
        void sendHumanNotification({ event: "claim_reclaimed", ...n }, policy);
      }
    }
    return { reclaimed };
  }

  postArtifact(args: { task_id?: string; agent_id: string; kind: string; title?: string; content: string }) {
    if (!isArtifactKind(args.kind)) return { error: `unknown artifact kind: ${args.kind}` };
    return this.db.transaction(() => this.postArtifactAtomic(args)).immediate();
  }

  private postArtifactAtomic(args: { task_id?: string; agent_id: string; kind: string; title?: string; content: string }) {
    const id = `art-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare("INSERT INTO artifacts (id, task_id, agent_id, kind, title, content) VALUES (?,?,?,?,?,?)")
      .run(id, args.task_id ?? null, args.agent_id, args.kind, args.title ?? "", args.content);
    this.index("artifact", id, args.title ?? args.kind, args.content);
    const action = args.kind === "blocked" ? "blocked" : "posted";
    this.log("artifact", id, action, args.agent_id, { task_id: args.task_id, kind: args.kind });
    if (args.kind === "blocked" && args.task_id) {
      this.log("task", args.task_id, "blocked", args.agent_id, { artifact_id: id });
      this.notifyWatchers(args.task_id, `task ${args.task_id} escalation: blocked artifact ${id}`);
    }
    return { id };
  }

  importSpecKit(args: ImportSpecKitArgs) {
    return importSpecKit(this, args);
  }

  /** Append a progress event to the task ledger (gh-112). Idempotent by
   *  operation_id: a retried write with the same payload returns the prior
   *  row, a reused operation_id with a different payload is an error. */
  recordProgress(args: { task_id: string; agent_id: string; status: string; summary: string; details?: string; operation_id?: string; job_id?: string; attempt_id?: string }) {
    if (!args.summary?.trim()) return { error: "summary is required" };
    if (args.summary.length > 500) return { error: "summary exceeds 500 characters" };
    if (args.details && args.details.length > 20000) return { error: "details exceeds 20000 characters" };
    if (!(LEDGER_STATUSES as readonly string[]).includes(args.status)) return { error: `unknown ledger status: ${args.status}` };
    const op = args.operation_id ?? `op-${randomUUID().slice(0, 8)}`;
    return this.db.transaction(() => {
      const prior = this.db.prepare("SELECT * FROM task_ledger WHERE operation_id = ?").get(op) as any;
      if (prior) {
        const same = prior.task_id === args.task_id && prior.agent_id === args.agent_id && prior.status === args.status
          && prior.summary === args.summary && prior.details === (args.details ?? "")
          && prior.job_id === (args.job_id ?? null) && prior.attempt_id === (args.attempt_id ?? null);
        if (!same) return { error: "operation_id already used with different input" };
        return prior;
      }
      const task = this.db.prepare("SELECT status FROM tasks WHERE id = ?").get(args.task_id) as any;
      if (!task) return { error: `task ${args.task_id} not found` };
      if (task.status === "done") return { error: `task ${args.task_id} is completed; ledger is closed` };
      const claim = this.db.prepare("SELECT agent_id FROM claims WHERE task_id = ?").get(args.task_id) as any;
      if (claim && claim.agent_id !== args.agent_id) return { error: `task ${args.task_id} is claimed by ${claim.agent_id}` };
      this.db.prepare("INSERT INTO task_ledger (operation_id, task_id, agent_id, job_id, attempt_id, status, summary, details, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(op, args.task_id, args.agent_id, args.job_id ?? null, args.attempt_id ?? null, args.status, args.summary, args.details ?? "", new Date().toISOString());
      this.log("task", args.task_id, "ledger", args.agent_id, { operation_id: op, status: args.status, job_id: args.job_id ?? null });
      return this.db.prepare("SELECT * FROM task_ledger WHERE operation_id = ?").get(op);
    }).immediate();
  }

  listLedger(taskId: string, limit = 20) {
    return this.db.prepare("SELECT operation_id, task_id, agent_id, job_id, attempt_id, status, summary, details, created_at FROM task_ledger WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(taskId, Math.max(1, Math.min(limit, 500)));
  }

  reportEvidence(args: {
    task_id: string; agent_id: string; kind: string; command?: string;
    exit_code?: number; output?: string; ac_ids?: string[];
  }) {
    return this.db.transaction(() => this.reportEvidenceAtomic(args)).immediate();
  }

  private reportEvidenceAtomic(args: {
    task_id: string; agent_id: string; kind: string; command?: string;
    exit_code?: number; output?: string; ac_ids?: string[];
  }) {
    const id = `ev-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        "INSERT INTO evidence (id, task_id, agent_id, kind, command, exit_code, output, ac_ids, created_at) VALUES (?,?,?,?,?,?,?,?,?)"
      )
      .run(id, args.task_id, args.agent_id, args.kind, args.command ?? "",
        args.exit_code ?? null, args.output ?? "", JSON.stringify(args.ac_ids ?? []),
        new Date().toISOString());
    this.log("evidence", id, "reported", args.agent_id, { task_id: args.task_id, kind: args.kind });
    const note = formatEvidenceNotification(args);
    if (note) this.notifyWatchers(args.task_id, note);
    if (args.kind !== "coverage") return { id };
    const coverage = parseCoverage(args.output ?? "");
    return coverage
      ? { id, coverage }
      : { id, warning: "coverage output could not be parsed (expected vitest table, JSON summary, or a percentage)" };
  }

  /** Close a task. Requires evidence for every declared acceptance criterion. */
  completeTask(taskId: string, agentId: string, scoped = false) {
    const res = this.db.transaction(() => this.completeTaskAtomic(taskId, agentId, scoped)).immediate() as any;
    if (res && res._notify) {
      const { _notify, ...publicRes } = res;
      void sendHumanNotification(_notify, loadPolicy());
      return publicRes;
    }
    return res;
  }

  private completeTaskAtomic(taskId: string, agentId: string, scoped = false) {
    const task = this.getTask(taskId);
    if (!task) return { error: `task ${taskId} not found` };
    if (task.status === "done") return { completed: taskId };
    const claim = this.db.prepare("SELECT agent_id FROM claims WHERE task_id=?").get(taskId) as any;
    if (claim && claim.agent_id !== agentId) return { error: `task ${taskId} is claimed by ${claim.agent_id}` };
    const decisionGateErr = this.decisionGateBlockAtomic(taskId, agentId, "complete_task");
    if (decisionGateErr) return { error: decisionGateErr };

    const rows = this.getEvidence(taskId) as any[];
    const proven = new Set(rows.flatMap((r) => JSON.parse(r.ac_ids)));
    const missing = (task.ac_ids as string[]).filter((ac) => !proven.has(ac));
    if (missing.length > 0) {
      return { error: `unproven acceptance criteria: ${missing.join(", ")}. Attach evidence citing these ac_ids.` };
    }
    if ((task.ac_ids as string[]).length === 0 && rows.length === 0) {
      return { error: "no evidence attached. Done requires proof." };
    }
    if (agentId === SWEEPER_ACTOR) {
      const gate = sweeperCompletionGate(task, task.ac_ids as string[]);
      if (gate) return { error: gate };
    }

    const policy = loadPolicy();
    // gh-84 / gh-803: the DoR is the groom phase's exit gate — a groom task
    // cannot finish while a subject it blocks misses a form or executability clause.
    if (task.type === GROOM_TYPE) {
      const subjects = groomSubjects(task).map(id => this.getTask(id));
      const tasksById = indexBlockerChain(subjects, id => this.getTask(id));
      const groomGate = groomExitGate(task, subjects, policy, { nodes: dorNodesFromRows(this.nodeQuery(DOR_NODES_SQL)), tasksById });
      if (groomGate) return { error: groomGate };
    }
    const rubric = getRubric(repoFromSpecRef(task.spec_ref), policy);
    const dod = evaluateDoD({
      task, evidence: rows, artifacts: this.listArtifacts(taskId),
      claimAgent: claim?.agent_id ?? agentId, policy, rubric,
    });
    if (dod.blocked) {
      return { error: `definition of done not met (${task.type}): ${dod.missing.join("; ")}` };
    }

    this.db.prepare("UPDATE tasks SET status='done', updated_at=datetime('now') WHERE id=?").run(taskId);
    this.db.prepare("DELETE FROM claims WHERE task_id=?").run(taskId);
    this.log("task", taskId, "completed", agentId, { dod: dod.missing });
    this.notifyWatchers(taskId, `task ${taskId} → done`);
    this.unblockDependents(taskId, agentId, task.status);
    this.spawnRubricReview(task, rubric);
    const dispatched = scoped ? undefined : this.dispatchNext(agentId, taskId, "complete");
    return {
      completed: taskId,
      ...(dod.missing.length ? { warnings: dod.missing } : {}),
      ...(dispatched ? { dispatched } : {}),
      _notify: {
        event: "task_completed" as const,
        task_id: taskId,
        title: String(task.title ?? ""),
        agent_id: agentId,
      },
    };
  }

  /** gh-155: repo rubric review.auto — completing a task spawns a linked
   *  code-review task so a different-harness agent checks the PR against the
   *  repo's rubric. Guards: no review-of-review, no duplicate open review. */
  private spawnRubricReview(task: any, rubric: RubricRule | undefined) {
    const review = rubric?.review;
    if (!review?.auto || task.type === "review") return;
    if (review.types && !review.types.includes(task.type)) return;
    if (this.db.prepare("SELECT 1 FROM tasks WHERE review_of=? AND status<>'done' LIMIT 1").get(task.id)) return;
    const res = this.createTaskAtomic({
      title: `Rubric review: ${String(task.title ?? task.id)}`.slice(0, 200),
      description: review.checklist ?? `Review the work completed on ${task.id} against the repo's rubric. Post a review artifact with a per-criterion verdict and evidence.`,
      spec_ref: task.spec_ref,
      type: "review",
      review_of: task.id,
      estimate: "M",
      ac_ids: ["ac1"],
      created_by: "rubric",
    }) as any;
    if (res?.error) this.log("task", task.id, "review_spawn_failed", "rubric", { error: res.error });
    else this.log("task", task.id, "review_spawned", "rubric", { review_id: res?.id });
  }

  private taskRouteMeta(id: string) {
    const row = this.db.prepare(`SELECT t.type, t.review_of, t.review_kind, t.spec_ref, subj.spec_ref AS subject_spec_ref
      FROM tasks t LEFT JOIN tasks subj ON subj.id=t.review_of WHERE t.id=?`).get(id) as
      { type: string; review_of: string | null; review_kind: string | null; spec_ref: string | null; subject_spec_ref?: string | null } | undefined;
    return row ?? null;
  }

  private autonomyPauseForRoute(meta: { spec_ref?: string | null; subject_spec_ref?: string | null } | null): "fleet" | "repo" | null {
    if (autonomyPaused(this.getAutonomyState("fleet"))) return "fleet";
    const repo = repoFromSpecRef(meta?.spec_ref) ?? repoFromSpecRef(meta?.subject_spec_ref);
    return repo && autonomyPaused(this.getAutonomyState(repo)) ? "repo" : null;
  }

  private implementerOf(subjectId: string): string | null {
    const completed = this.db.prepare(
      "SELECT actor FROM events WHERE entity_type='task' AND entity_id=? AND action='completed' ORDER BY id DESC LIMIT 1"
    ).get(subjectId) as { actor?: string } | undefined;
    const claim = this.db.prepare("SELECT agent_id FROM claims WHERE task_id=?").get(subjectId) as { agent_id?: string } | undefined;
    const claimed = this.db.prepare(
      "SELECT actor FROM events WHERE entity_type='task' AND entity_id=? AND action='claimed' ORDER BY id DESC LIMIT 1"
    ).get(subjectId) as { actor?: string } | undefined;
    const artifact = this.db.prepare(
      "SELECT agent_id FROM artifacts WHERE task_id=? AND kind IN ('design','spec') ORDER BY created_at DESC LIMIT 1"
    ).get(subjectId) as { agent_id?: string } | undefined;
    const created = this.db.prepare("SELECT created_by FROM tasks WHERE id=?").get(subjectId) as { created_by?: string } | undefined;
    return implementerFromRecords({
      completedBy: completed?.actor,
      claimAgent: claim?.agent_id,
      lastClaimedBy: claimed?.actor,
      artifactAuthor: artifact?.agent_id,
      createdBy: created?.created_by,
    });
  }

  /** Assign the next open task. Review tasks go to a different harness than the implementer. */
  private dispatchNext(agentId: string, excludeTaskId: string, trigger: "complete" | "release") {
    const policy = getDispatcherPolicy(loadPolicy());
    if (!policy.enabled) return null;
    const workload = this.agentWorkload(agentId);
    const capped = overCap(workload, policy.max_tasks_per_agent);
    if (capped) {
      this.log("task", excludeTaskId, "dispatch_capped", DISPATCHER_AGENT, {
        agent_id: agentId, workload, max: policy.max_tasks_per_agent, trigger,
      });
    }
    const candidates = this.dispatchCandidates(excludeTaskId);
    const normals: string[] = [];
    let self: { task_id: string; agent_id: string } | null = null;
    for (const taskId of candidates) {
      const meta = this.taskRouteMeta(taskId);
      if (this.autonomyPauseForRoute(meta)) continue;
      if (meta?.type !== "review") {
        normals.push(taskId);
        continue;
      }
      const reviewer = chooseReviewer({
        implementer: meta.review_of ? this.implementerOf(meta.review_of) : null,
        agents: this.knownAgentWorkloads().filter((a) => !(capped && a.id === agentId)),
        max: policy.max_tasks_per_agent,
        requireDifferentHarness: policy.review.require_different_harness,
        preferStronger: policy.review.prefer_stronger,
        requireTierFloor: policy.review.require_tier_floor,
        designReview: meta.review_kind === "design",
      });
      if (!reviewer || (self && reviewer === agentId)) continue;
      const claimed = this.claimTaskAtomic(taskId, reviewer) as { error?: string };
      if (claimed.error) continue;
      this.sendMessage(reviewer, DISPATCHER_AGENT, nextTaskMessage(taskId), taskId);
      this.log("task", taskId, "dispatched", DISPATCHER_AGENT, {
        agent_id: reviewer, trigger, from_task: excludeTaskId, review: true,
      });
      if (reviewer === agentId) self = { task_id: taskId, agent_id: agentId };
    }
    if (self || capped) return self;
    // gh-755: an agent on a paused/draining node finishes what it holds and is
    // not handed a next task.
    if ((this.agentsOutOfRotation())(agentId)) {
      this.log("task", excludeTaskId, "dispatch_node_parked", DISPATCHER_AGENT, { agent_id: agentId, trigger });
      return null;
    }
    for (const taskId of normals) {
      const claimed = this.claimTaskAtomic(taskId, agentId) as { error?: string };
      if (claimed.error) continue;
      this.sendMessage(agentId, DISPATCHER_AGENT, nextTaskMessage(taskId), taskId);
      this.log("task", taskId, "dispatched", DISPATCHER_AGENT, { agent_id: agentId, trigger, from_task: excludeTaskId });
      return { task_id: taskId, agent_id: agentId };
    }
    return null;
  }

  private agentWorkload(agentId: string) {
    const claims = (this.db.prepare("SELECT COUNT(*) AS n FROM claims WHERE agent_id=?").get(agentId) as any).n as number;
    const done = (this.db.prepare(
      "SELECT COUNT(DISTINCT entity_id) AS n FROM events WHERE entity_type='task' AND action='completed' AND actor=?"
    ).get(agentId) as any).n as number;
    return Number(claims) + Number(done);
  }

  private dispatchCandidates(excludeTaskId: string) {
    const now = new Date().toISOString();
    const rows = this.db.prepare(`
      SELECT t.id FROM tasks t
      WHERE t.status = 'open' AND t.id <> ?
        AND (t.spec_ref IS NULL OR substr(t.spec_ref, 1, 10) <> 'uw-mirror:')
        AND NOT EXISTS (
          SELECT 1 FROM task_dependencies d
          JOIN tasks b ON b.id = d.blocker_id
          WHERE d.task_id = t.id AND b.status <> 'done'
        )
        AND NOT EXISTS (
          SELECT 1 FROM claims c WHERE c.task_id = t.id AND c.lease_expires > ?
        )
      ORDER BY t.priority ASC, t.created_at ASC, t.id ASC
    `).all(excludeTaskId, now) as { id: string }[];
    return rows.map((row) => row.id);
  }

  private staleNextTasks(idleMinutes: number) {
    const rows = this.db.prepare(`
      SELECT id, to_agent, task_id, body FROM messages
      WHERE from_agent = ?
        AND body LIKE 'your next task: %'
        AND created_at <= datetime('now', ?)
        AND NOT EXISTS (
          SELECT 1 FROM events e
          WHERE e.entity_type = 'message'
            AND e.entity_id = CAST(messages.id AS TEXT)
            AND e.action IN ('dispatch_idle', 'reassigned')
        )
      ORDER BY id
    `).all(DISPATCHER_AGENT, `-${idleMinutes} minutes`) as any[];
    return rows.flatMap((row) => {
      const taskId = (row.task_id as string | null) || taskIdFromNextTaskMessage(row.body);
      if (!taskId) return [];
      return [{ messageId: String(row.id), assignee: row.to_agent as string, taskId }];
    });
  }

  private rawClaim(taskId: string) {
    const row = this.db.prepare(`
      SELECT t.status AS status, c.agent_id AS claim_agent, c.lease_expires AS lease_expires
      FROM tasks t LEFT JOIN claims c ON c.task_id = t.id WHERE t.id = ?
    `).get(taskId) as any;
    if (!row) return null;
    return {
      status: row.status as string,
      claimAgent: (row.claim_agent ?? null) as string | null,
      leaseExpires: row.lease_expires ?? null,
    };
  }

  /** Agents the fleet can execute as right now: harness@node for approved
   *  nodes that polled recently and attest the harness ready. */
  private liveNodeAgentIds(now = Date.now(), windowMs = 10 * 60_000): Set<string> {
    const ids = new Set<string>();
    const rows = this.db.prepare(
      "SELECT name, capabilities_json, last_poll_at, last_seen_at FROM nodes WHERE state IN ('approved','draining')",
    ).all() as any[];
    for (const n of rows) {
      const seen = Date.parse(n.last_poll_at ?? n.last_seen_at ?? "");
      if (!Number.isFinite(seen) || seen < now - windowMs) continue;
      try {
        for (const h of (JSON.parse(n.capabilities_json || "{}").harnesses ?? []) as any[])
          if (h.installed && h.auth_status === "ready" && !smokeBlocks(h)) ids.add(`${h.id}@${n.name}`);
      } catch { continue; }
    }
    return ids;
  }

  /** Interactive agents with recent board activity — they actually read inbox. */
  private recentActorIds(minutes = 60): Set<string> {
    const rows = this.db.prepare(
      `SELECT DISTINCT actor FROM events
       WHERE datetime(created_at) > datetime('now', ?)
         AND action IN ('claimed','released','completed','progress','evidence','artifact')`,
    ).all(`-${minutes} minutes`) as { actor: string }[];
    return new Set(rows.map(r => r.actor).filter(a => a && !isSystemActor(a)));
  }

  /** Reassignment/reviewer candidates: live node agents plus warm interactive
   *  agents. Event-history alone is wrong — dead interactive ids sit at
   *  workload 0 and win every sweep, parking tasks under claims nothing reads. */
  private knownAgentWorkloads() {
    const ids = new Set<string>([...this.liveNodeAgentIds(), ...this.recentActorIds(60)]);
    const parked = this.agentsOutOfRotation();
    return [...ids].filter(id => !parked(id)).map(id => ({ id, workload: this.agentWorkload(id) }));
  }

  /** Mailbox "your next task" older than idle_minutes, task no longer held → reassign or log once. */
  sweepIdleDispatches() {
    const policy = getDispatcherPolicy(loadPolicy());
    if (!policy.enabled) return { reassigned: [], logged: [] };
    return this.db.transaction(() => this.sweepIdleAtomic(policy)).immediate();
  }

  private sweepIdleAtomic(policy: DispatcherPolicy) {
    const reassigned: string[] = [];
    const logged: string[] = [];
    for (const row of this.staleNextTasks(policy.idle_minutes)) {
      const task = this.rawClaim(row.taskId);
      const mark = (reason: string, extra: object = {}) => {
        this.log("message", row.messageId, "dispatch_idle", DISPATCHER_AGENT, {
          task_id: row.taskId, agent_id: row.assignee, reason, ...extra,
        });
        logged.push(row.taskId);
      };
      if (!task) { mark("missing_task"); continue; }
      if (leaseActive(task.leaseExpires) && task.claimAgent) continue;
      if (task.status !== "open" && task.status !== "claimed") {
        mark("not_open", { status: task.status });
        continue;
      }
      const meta = this.taskRouteMeta(row.taskId);
      if (meta?.spec_ref?.startsWith("uw-mirror:")) { mark("mirror_task"); continue; }
      if (this.autonomyPauseForRoute(meta)) continue;
      const next = meta?.type === "review"
        ? chooseReviewer({
          implementer: meta.review_of ? this.implementerOf(meta.review_of) : null,
          agents: this.knownAgentWorkloads().filter((a) => a.id !== row.assignee),
          max: policy.max_tasks_per_agent,
          requireDifferentHarness: policy.review.require_different_harness,
          preferStronger: policy.review.prefer_stronger,
          requireTierFloor: policy.review.require_tier_floor,
          designReview: meta.review_kind === "design",
        })
        : chooseReassignAgent({
          assignee: row.assignee,
          agents: this.knownAgentWorkloads(),
          max: policy.max_tasks_per_agent,
        });
      if (!next) { mark("no_alternate_agent"); continue; }
      const claimed = this.claimTaskAtomic(row.taskId, next) as { error?: string };
      if (claimed.error) { mark("claim_failed", { error: claimed.error }); continue; }
      this.sendMessage(next, DISPATCHER_AGENT, nextTaskMessage(row.taskId), row.taskId);
      this.log("message", row.messageId, "reassigned", DISPATCHER_AGENT, {
        task_id: row.taskId, from: row.assignee, to: next,
      });
      this.log("task", row.taskId, "dispatched", DISPATCHER_AGENT, {
        agent_id: next, trigger: "idle_sweep", from_agent: row.assignee,
      });
      reassigned.push(row.taskId);
    }
    return { reassigned, logged };
  }

  listArtifacts(taskId: string) {
    return this.db.prepare("SELECT * FROM artifacts WHERE task_id=? ORDER BY created_at").all(taskId);
  }

  getEvidence(taskId: string) {
    const rows = this.db
      .prepare("SELECT * FROM evidence WHERE task_id=? ORDER BY created_at")
      .all(taskId) as any[];
    return rows.map((r) => (r.kind === "coverage" ? { ...r, coverage: parseCoverage(r.output ?? "") } : r));
  }

  /** gh-558: register (or update) a helper. Content-hash dedupe: the same
   *  body can never be registered again as a new helper, and a deprecated
   *  helper cannot be resurrected by re-registering it. */
  registerHelper(args: RegisterHelperArgs, opts: { harvest?: boolean } = {}): any {
    const bad = checkRegisterHelper(args);
    if (bad) return { error: bad };
    const symbol = args.symbol ?? "";
    const content = args.content ?? "";
    const hash = content ? helperContentHash(content) : "";
    const language = args.language ?? (content ? helperLanguage(args.path) : "");
    return this.db.transaction(() => {
      if (hash) {
        const dup = this.db.prepare("SELECT id, status FROM helpers WHERE content_hash=?").get(hash) as any;
        if (dup) {
          this.log("helper", dup.id, "duplicate_rejected", args.agent_id, { path: args.path, symbol, content_hash: hash, source_job_id: args.source_job_id ?? null });
          return { error: `duplicate content: already registered as ${dup.id} (${dup.status})`, duplicate_of: dup.id, status: dup.status, content_hash: hash };
        }
      }
      const now = new Date().toISOString();
      const prior = this.db.prepare("SELECT * FROM helpers WHERE path=? AND symbol=?").get(args.path, symbol) as any;
      if (prior) {
        if (prior.status === "deprecated")
          return { error: `helper ${prior.id} at ${args.path}${symbol ? `#${symbol}` : ""} is deprecated; curate_helper it back before updating`, id: prior.id, status: prior.status };
        if (opts.harvest && prior.status !== "candidate")
          return { error: `path held by ${prior.status} helper ${prior.id}`, id: prior.id, status: prior.status, held: true };
        const changed = !!hash && hash !== prior.content_hash;
        const status = args.status ?? (changed ? "candidate" : prior.status || "candidate");
        this.db.prepare(`UPDATE helpers SET agent_id=?, kind=?, summary=?, content=?, content_hash=?, status=?, usage=?, language=?,
            source_job_id=COALESCE(?, source_job_id), source_task_id=COALESCE(?, source_task_id), updated_at=? WHERE id=?`)
          .run(args.agent_id, args.kind, args.summary, hash ? content : prior.content, hash || prior.content_hash, status,
            args.usage ?? prior.usage ?? "", language || prior.language || "", args.source_job_id ?? null, args.source_task_id ?? null, now, prior.id);
        this.reindexHelper(prior.id);
        this.log("helper", prior.id, "updated", args.agent_id, { path: args.path, symbol, status, content_hash: hash || prior.content_hash, content_changed: changed });
        return { id: prior.id, status, content_hash: (hash || prior.content_hash) || null, updated: true, module: helperModuleSpecifier(prior.id) };
      }
      const id = `hlp-${randomUUID().slice(0, 8)}`;
      const status = args.status ?? "candidate";
      this.db.prepare(`INSERT INTO helpers (id, agent_id, path, symbol, kind, summary, content, content_hash, status, usage, language, source_job_id, source_task_id, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, args.agent_id, args.path, symbol, args.kind, args.summary, content, hash, status, args.usage ?? "", language,
          args.source_job_id ?? null, args.source_task_id ?? null, now);
      this.reindexHelper(id);
      this.log("helper", id, "registered", args.agent_id, { path: args.path, symbol, kind: args.kind, status, content_hash: hash || null, source_job_id: args.source_job_id ?? null });
      return { id, status, content_hash: hash || null, module: helperModuleSpecifier(id) };
    })();
  }

  /** Search index mirrors the helper row; deprecated helpers are dropped so
   *  search_context never serves them as fresh. */
  private reindexHelper(id: string) {
    this.db.prepare("DELETE FROM search_idx WHERE entity_type='helper' AND entity_id=?").run(id);
    const r = this.db.prepare("SELECT * FROM helpers WHERE id=?").get(id) as any;
    if (!r || r.status === "deprecated") return;
    this.index("helper", id, r.symbol || r.path, [r.summary, r.path, r.usage, r.content].filter(Boolean).join("\n"));
  }

  getHelper(a: GetHelperArgs): any {
    const r = (a.id
      ? this.db.prepare("SELECT * FROM helpers WHERE id=?").get(a.id)
      : a.path ? this.db.prepare("SELECT * FROM helpers WHERE path=? AND symbol=?").get(a.path, a.symbol ?? "") : undefined) as any;
    if (!r) return { error: a.id || a.path ? "helper not found" : "id or path required" };
    if (r.status === "deprecated" && !a.include_deprecated)
      return { error: `helper ${r.id} is deprecated`, id: r.id, status: "deprecated" };
    return projectHelper(r);
  }

  listHelpers(a: { status?: string; limit?: number } = {}): any[] {
    const limit = Math.max(1, Math.min(a.limit ?? 100, 500));
    const rows = (a.status
      ? this.db.prepare("SELECT * FROM helpers WHERE status=? ORDER BY created_at DESC LIMIT ?").all(a.status, limit)
      : this.db.prepare("SELECT * FROM helpers WHERE status<>'deprecated' ORDER BY created_at DESC LIMIT ?").all(limit)) as any[];
    return rows.map((r) => projectHelper(r, false));
  }

  curateHelper(a: CurateHelperArgs): any {
    if (!isHelperStatus(a.status)) return { error: `status must be one of ${HELPER_STATUSES.join(", ")}` };
    return this.db.transaction(() => {
      const r = this.db.prepare("SELECT id, status FROM helpers WHERE id=?").get(a.id) as any;
      if (!r) return { error: "helper not found" };
      if (r.status === a.status) return { id: r.id, status: r.status, unchanged: true };
      this.db.prepare("UPDATE helpers SET status=?, updated_at=? WHERE id=?").run(a.status, new Date().toISOString(), a.id);
      this.reindexHelper(a.id);
      this.log("helper", a.id, `status_${a.status}`, a.agent_id, { from: r.status, to: a.status, reason: a.reason ?? "" });
      return { id: a.id, status: a.status, from: r.status };
    })();
  }

  /** Propose candidate helpers from a job's changed files (gh-558 harvest). */
  harvestHelpers(a: HarvestHelpersArgs): any {
    const { candidates, skipped } = buildHelperCandidates(a.files ?? []);
    const proposed: any[] = []; const duplicates: any[] = [];
    for (const c of candidates) {
      const r = this.registerHelper({ ...c, agent_id: a.agent_id, status: "candidate", source_job_id: a.job_id, source_task_id: a.task_id }, { harvest: true });
      if (r.duplicate_of) duplicates.push({ path: c.path, duplicate_of: r.duplicate_of, status: r.status });
      else if (r.error) skipped.push({ path: c.path, reason: r.error });
      else proposed.push({ id: r.id, path: c.path, symbol: c.symbol, updated: !!r.updated });
    }
    if (proposed.length)
      this.log("helper", a.job_id ?? "harvest", "harvested", a.agent_id, { job_id: a.job_id ?? null, task_id: a.task_id ?? null, proposed: proposed.map((p) => p.id), duplicates: duplicates.length });
    return { job_id: a.job_id ?? null, proposed, duplicates, skipped };
  }

  /** Done agent/node jobs finished at or after sinceIso — harvest sweep input. */
  recentFinishedJobs(sinceIso: string, limit = 50): any[] {
    return this.db.prepare(`SELECT id, task_id, agent_id, type, result, finished_at FROM jobs
      WHERE status='done' AND type IN ('agent','node') AND finished_at IS NOT NULL AND datetime(finished_at) >= datetime(?)
      ORDER BY datetime(finished_at) LIMIT ?`).all(sinceIso, Math.max(1, Math.min(limit, 500))) as any[];
  }

  /** Pre-flight: what already exists? Search helpers + artifacts + indexed code symbols. */
  searchContext(query: string, kinds?: string[]) {
    const wantsSymbols = !kinds?.length || kinds.includes("symbol");
    const ftsKinds = kinds?.filter((k) => k !== "symbol");
    let rows: any[] = [];
    if (!kinds?.length || ftsKinds!.length) {
      rows = this.db
        .prepare(
          `SELECT entity_type, entity_id, title, snippet(search_idx, 3, '>>>', '<<<', '…', 20) AS snippet
           FROM search_idx WHERE search_idx MATCH ? ORDER BY rank LIMIT 20`
        )
        .all(query) as any[];
      if (ftsKinds?.length) rows = rows.filter((r) => ftsKinds.includes(r.entity_type));
      // gh-558: helpers carry lifecycle; deprecated ones never surface.
      const st = this.db.prepare("SELECT status FROM helpers WHERE id=?");
      rows = rows.flatMap((r) => {
        if (r.entity_type !== "helper") return [r];
        const h = st.get(r.entity_id) as any;
        if (h?.status === "deprecated") return [];
        return [h ? { ...r, status: h.status, module: helperModuleSpecifier(r.entity_id) } : r];
      });
    }
    if (wantsSymbols) {
      for (const s of this.searchSymbols(query, undefined, 10)) {
        rows.push({
          entity_type: "symbol", entity_id: `${s.path}:${s.line}`, title: s.name,
          snippet: `${s.kind}${s.exported ? " (exported)" : ""} ${s.path}:${s.line}-${s.end_line}`,
        });
      }
    }
    return rows;
  }

  // ---- code index (tree-sitter; see codeindex.ts) ----

  codeFileHashes(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.db.prepare("SELECT path, hash FROM code_files").all() as any[]) out[r.path] = r.hash;
    return out;
  }

  /** Replace everything known about one file atomically (incremental update unit). */
  upsertCodeFile(path: string, hash: string, symbols: SymbolRec[], refs: RefRec[], actor: string) {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM code_files WHERE path=?").run(path); // cascades symbols/refs
      this.db.prepare("INSERT INTO code_files (path, hash) VALUES (?,?)").run(path, hash);
      const si = this.db.prepare("INSERT INTO code_symbols (path,name,kind,line,end_line,exported) VALUES (?,?,?,?,?,?)");
      for (const s of symbols) si.run(path, s.name, s.kind, s.line, s.end_line, s.exported ? 1 : 0);
      const ri = this.db.prepare("INSERT INTO code_refs (path,name,line,container) VALUES (?,?,?,?)");
      for (const r of refs) ri.run(path, r.name, r.line, r.container);
      this.log("code_file", path, "indexed", actor, { symbols: symbols.length, refs: refs.length });
    })();
  }

  removeCodeFile(path: string, actor: string) {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM code_files WHERE path=?").run(path);
      this.log("code_file", path, "removed", actor);
    })();
  }

  /** Symbol definitions by name: exact matches first, then prefix, then substring. */
  searchSymbols(query: string, kind?: string, limit = 20) {
    const q = query.trim();
    if (!q) return [];
    const esc = q.replace(/[\\%_]/g, "\\$&");
    return this.db
      .prepare(
        `SELECT name, kind, path, line, end_line, exported FROM code_symbols
         WHERE name LIKE ? ESCAPE '\\' ${kind ? "AND kind = ?" : ""}
         ORDER BY (name = ?) DESC, (name LIKE ? ESCAPE '\\') DESC, exported DESC, length(name), path, line
         LIMIT ?`
      )
      .all(...[`%${esc}%`, ...(kind ? [kind] : []), q, `${esc}%`, limit])
      .map((r: any) => ({ ...r, exported: !!r.exported }));
  }

  /** Every place an identifier is referenced (calls, `new`, type uses, imports). */
  findReferences(name: string) {
    return this.db
      .prepare("SELECT path, line, container FROM code_refs WHERE name=? ORDER BY path, line")
      .all(name) as any[];
  }

  /**
   * Blast radius: transitive callers/users of `name`, breadth-first to `depth`.
   * Name-based, so same-named symbols are conflated — an over-approximation by design.
   */
  blastRadius(name: string, depth = 3) {
    const defs = this.db.prepare("SELECT path, line, kind FROM code_symbols WHERE name=?").all(name) as any[];
    const levels: { depth: number; symbol: string; path: string }[] = [];
    const visited = new Set<string>([name]);
    const files = new Set<string>(defs.map((d) => d.path));
    let frontier = [name];
    for (let d = 1; d <= depth && frontier.length; d++) {
      const next: string[] = [];
      for (const n of frontier) {
        const rows = this.db
          .prepare("SELECT DISTINCT path, container FROM code_refs WHERE name=?")
          .all(n) as any[];
        for (const r of rows) {
          files.add(r.path);
          const key = r.container || `<top-level>@${r.path}`;
          if (visited.has(key)) continue;
          visited.add(key);
          levels.push({ depth: d, symbol: r.container || "<top-level>", path: r.path });
          if (r.container) next.push(r.container);
        }
      }
      frontier = next;
    }
    return { symbol: name, definitions: defs, impacted: levels, files: [...files].sort() };
  }

  submitJob(args: SubmitJobArgs) {
    if (args.type === "node") return { error: "use submit_node_task for node jobs" };
    if (args.type === "agent" ? !args.agent?.executable || !args.agent.prompt : !args.command)
      return { error: "command required, or executable and prompt for agent jobs" };
    return this.db.transaction(() => {
      // Check at job creation so external producers such as uw-watch use the same gate.
      if (args.type === "agent" && args.task_id) {
        const row = this.db.prepare("SELECT spec_ref FROM tasks WHERE id=?").get(args.task_id) as
          { spec_ref: string | null } | undefined;
        if (row?.spec_ref?.startsWith("uw-mirror:")) {
          this.log("task", args.task_id, "mirror_route_skip", DISPATCHER_AGENT, {
            reason: "uw-mirror tasks are never materialized as agent jobs; work happens on the source board",
            spec_ref: row.spec_ref, submitter: args.agent_id,
          });
          return { error: `task ${args.task_id} is a mirror (${row.spec_ref}); agent jobs are refused — work happens on the source board` };
        }
      }
      const id = `job-${randomUUID().slice(0, 8)}`;
      this.db.prepare(`INSERT INTO jobs (id,task_id,agent_id,type,command,host,target_agent_id,agent_spec)
        VALUES (?,?,?,?,?,?,?,?)`).run(id, args.task_id ?? null, args.agent_id, args.type,
          args.command ?? "", args.host ?? null, args.target_agent_id ?? null, args.agent ? JSON.stringify(args.agent) : null);
      this.log("job", id, "submitted", args.agent_id, args);
      return { id, status: "queued" };
    }).immediate();
  }

  nextJob(agentId: string, host?: string, ttlSeconds = 60) {
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + Math.max(1, ttlSeconds) * 1000).toISOString();
    return this.db.transaction(() => {
      const job = this.db.prepare(`UPDATE jobs SET status='running', started_at=?, finished_at=NULL,
        result='', runner_id=?, lease_token=?, lease_expires=? WHERE id=(
        SELECT id FROM jobs WHERE (status='queued' OR (status='running' AND lease_expires<=?))
        AND type<>'node' AND target_node_id IS NULL
        AND (host IS NULL OR host=?) AND (target_agent_id IS NULL OR target_agent_id=?)
        ORDER BY created_at,id LIMIT 1) RETURNING *`)
        .get(now, agentId, randomUUID(), expires, now, host ?? null, agentId) as any;
      if (!job) return null;
      this.log("job", job.id, "started", agentId, { host, lease_expires: expires });
      return job;
    })();
  }

  renewJob(jobId: string, agentId: string, token: string, ttlSeconds = 60, result?: string) {
    const expires = new Date(Date.now() + Math.max(1, ttlSeconds) * 1000).toISOString();
    const updated = this.db.prepare(`UPDATE jobs SET lease_expires=?, result=COALESCE(?,result)
      WHERE id=? AND status='running' AND runner_id=? AND lease_token=? AND lease_expires>?`)
      .run(expires, result?.slice(-64000) ?? null, jobId, agentId, token, new Date().toISOString());
    if (!updated.changes) return { error: "job lease not owned or expired" };
    this.log("job", jobId, "renewed", agentId);
    return { id: jobId, lease_expires: expires };
  }

  finishJob(jobId: string, status: "done" | "failed", result: string, agentId: string, token: string) {
    return this.db.transaction(() => {
      const updated = this.db.prepare(`UPDATE jobs SET status=?, result=?, finished_at=datetime('now'), lease_expires=NULL
        WHERE id=? AND status='running' AND runner_id=? AND lease_token=? AND lease_expires>?`)
        .run(status, result.slice(-64000), jobId, agentId, token, new Date().toISOString());
      if (!updated.changes) return { error: "job lease not owned or expired" };
      this.log("job", jobId, status, agentId, { result: result.slice(0, 500) });
      const job = this.getJob(jobId) as any;
      this.observeProviderOutcome(jobId, job?.agent_id ?? agentId, status, result.slice(-64000));
      if (job?.task_id) this.notifyWatchers(job.task_id, `job ${jobId} (${job.type}) → ${status}`);
      return { id: jobId, status };
    })();
  }

  getJob(id: string) {
    return this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) ?? null;
  }

  board() {
    const tasks = this.db
      .prepare(
        `SELECT t.id, t.title, t.status, t.type, t.priority, t.cluster, c.agent_id AS claimed_by, c.lease_expires,
                (SELECT COUNT(*) FROM artifacts a WHERE a.task_id = t.id AND a.kind = 'blocked') AS blocked_artifacts,
                CASE WHEN t.status='in_review' AND ${undeliveredSql("sqlite")} THEN 1 ELSE 0 END AS undelivered
         FROM tasks t LEFT JOIN claims c ON c.task_id = t.id ORDER BY t.priority, t.created_at`
      )
      .all();
    const jobs = this.db.prepare("SELECT status, COUNT(*) n FROM jobs GROUP BY status").all();
    const helpers = (this.db.prepare("SELECT COUNT(*) n FROM helpers").get() as any).n;
    const unread = this.db.prepare("SELECT to_agent, COUNT(*) n FROM messages WHERE read=0 GROUP BY to_agent").all() as any[];
    // gh-797: skip liveness samples so the board aggregate does not scan them.
    const activity = this.db.prepare(`SELECT actor, MAX(created_at) last_at FROM events WHERE NOT (${AUDIT_NOISE_SQL}) GROUP BY actor ORDER BY last_at DESC LIMIT 50`).all() as any[];
    const nodes = this.listNodes();
    const providers = aggregateProviders(
      nodes,
      this.db.prepare("SELECT agent_id,substr(result,-800) result,finished_at FROM jobs WHERE type='node' AND status='failed' AND substr(COALESCE(outcome_reason,''),1,5) <> 'hook_' AND substr(COALESCE(outcome_reason,''),1,10) <> 'lease_lost' AND datetime(finished_at) > datetime('now','-6 hours')").all() as any[],
      this.db.prepare("SELECT agent_id,status,COUNT(*) n FROM jobs WHERE type='node' AND datetime(created_at) > datetime('now','-6 hours') GROUP BY agent_id,status").all() as any[],
    );
    // gh-566: seat roster with return-to-rotation ETAs — "kimi@host out,
    // returns ~17:40" instead of a flat dead marker.
    const seats = this.nodeQuery(
      `SELECT s.provider, s.account_key AS account, s.seat, s.node, s.state, s.observed_at, s.detail,
              e.returns_at, e.confidence
       FROM seat_states s
       LEFT JOIN seat_return_estimates e
         ON e.provider=s.provider AND e.account_key=s.account_key AND e.seat=s.seat AND e.node=s.node
       ORDER BY s.provider, s.account_key, s.seat, s.node`, []);
    const dependenciesBatch = this.dependenciesBatch(tasks as any[]);
    // gh-669: per-lane epic progress line.
    const laneLive = (this.nodeQuery(LANE_INFLIGHT_TASKS_SQL, []) as Array<{ task_id: string }>).map(r => r.task_id);
    const lanes = laneRollup(tasks as any[], laneLive, getDispatchPolicy().lanes);
    return {
      tasks: (tasks as any[]).map(t => ({ ...t, ...dependenciesBatch.get(t.id) })),
      lanes,
      job_counts: jobs,
      helpers_registered: helpers,
      nodes,
      providers,
      seats,
      unread_messages: Object.fromEntries(unread.map(r => [r.to_agent, r.n])),
      agent_activity: Object.fromEntries(activity.map(r => [r.actor, r.last_at])),
    };
  }

  /** Standup-style summary of board delta since a timestamp, optionally sent to an agent's mailbox. */
  digest(sinceOrArgs?: string | DigestArgs): DigestResult {
    const args = normalizeDigestArgs(sinceOrArgs);
    const board = this.board();
    // gh-797: bound in SQL. Date prefix keeps legacy 'YYYY-MM-DD HH:MM:SS'
    // rows in the superset; buildDigest applies the exact cutoff. Noise
    // actions are excluded so a window never materializes the heartbeat firehose.
    const sinceBound = resolveSinceTimestamp(args.since).slice(0, 10);
    const events = this.db.prepare(
      `SELECT id, entity_type, entity_id, action, actor, data, created_at FROM events
       WHERE created_at >= ? AND NOT (${AUDIT_NOISE_SQL}) ORDER BY id ASC`,
    ).all(sinceBound);
    const blocked_artifacts = this.nodeQuery(BLOCKED_ARTIFACTS_SQL, []);
    const built = buildDigest({
      since: args.since,
      tasks: board.tasks,
      events,
      blocked_artifacts,
    });
    const recipient = (args.to_agent ?? args.to)?.trim() || null;
    if (recipient) {
      this.sendMessage(recipient, args.from_agent ?? "underwright", built.summary);
    }
    return { ...built, sent_to: recipient };
  }

  intakeTasks(): IntakeTaskRow[] {
    return this.db.prepare(
      `SELECT t.id, t.title, t.status, t.type, t.estimate, t.ac_ids, t.spec_ref, t.updated_at,
              c.agent_id AS claimed_by, c.lease_expires,
              (SELECT COUNT(*) FROM evidence e WHERE e.task_id = t.id) AS evidence_count,
              (SELECT json_group_array(d.blocker_id) FROM task_dependencies d WHERE d.task_id = t.id) AS blockers_json
       FROM tasks t LEFT JOIN claims c ON c.task_id = t.id ORDER BY t.priority, t.created_at`
    ).all() as IntakeTaskRow[];
  }

  /** Everything the read-only web dashboard needs in one round trip. */
  dashboard(eventsLimit = 25) {
    const now = new Date().toISOString();
    const locks = this.db.prepare("SELECT * FROM locks WHERE lease_expires > ? ORDER BY resource").all(now);
    // gh-253: bounded — a stuffed queue must not materialize thousands of rows
    // synchronously on the request thread.
    const jobs = this.db
      .prepare("SELECT * FROM jobs WHERE status IN ('queued','running') ORDER BY created_at DESC LIMIT 200")
      .all();
    return { ...this.board(), locks, jobs, events: this.auditLog(eventsLimit) };
  }

  auditLog(limit = 50) {
    return this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit);
  }

  /** gh-797: drop heartbeat/capabilities rows. Each batch is its own
   *  statement so a million-row backlog does not hold one transaction.
   *  Decision-grade events (task, job, claim, quota, pin) are not matched. */
  pruneAuditNoise(actor: string, opts?: { batch?: number; maxBatches?: number }) {
    const batch = Math.max(1, Math.min(20_000, Math.floor(opts?.batch ?? 5_000)));
    const maxBatches = Math.max(1, Math.min(10_000, Math.floor(opts?.maxBatches ?? 1)));
    const del = this.db.prepare(
      `DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ${AUDIT_NOISE_SQL} LIMIT ?)`,
    );
    let deleted = 0;
    let batches = 0;
    let last = 0;
    do {
      last = del.run(batch).changes;
      deleted += last;
      batches++;
    } while (last === batch && batches < maxBatches);
    if (deleted > 0)
      this.log("audit", "events", "pruned", actor, { actions: [...AUDIT_NOISE_ACTIONS], deleted, batches });
    return { deleted, batches, done: last < batch };
  }

  claimScheduleSlot(name: string, slot: string, actor: string, data: unknown = {}): boolean {
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      const r = this.db.prepare("INSERT OR IGNORE INTO schedule_firings (name, slot, fired_at) VALUES (?,?,?)").run(name, slot, now);
      if (r.changes === 0) return false;
      this.log("schedule", name, "fired", actor, { slot, ...(data && typeof data === "object" ? data : { data }) });
      return true;
    })();
  }

  finishScheduleSlot(name: string, slot: string, status: "done" | "failed", detail: unknown, actor: string) {
    const json = JSON.stringify(detail ?? null);
    this.db.transaction(() => {
      this.db.prepare("UPDATE schedule_firings SET status=?, detail=?, finished_at=? WHERE name=? AND slot=?")
        .run(status, json, new Date().toISOString(), name, slot);
      this.log("schedule", name, status === "done" ? "completed" : "failed", actor, { slot, detail });
    })();
  }

  lastScheduleFiring(name: string) {
    return (this.db.prepare("SELECT name, slot, fired_at, status, detail FROM schedule_firings WHERE name=? ORDER BY fired_at DESC LIMIT 1")
      .get(name) as any) ?? null;
  }

  velocityInputs(sinceIso: string): VelocityInputs {
    // gh-797: time + action predicate in SQL (index events_type_action_created).
    // Date-prefix bound tolerates legacy 'YYYY-MM-DD HH:MM:SS' rows; computeVelocity re-filters exactly.
    const transitions = this.db.prepare(`SELECT entity_id AS id, action, actor, created_at FROM events
      WHERE entity_type='task' AND action LIKE 'status:%' AND created_at >= ? ORDER BY id`).all(sinceIso.slice(0, 10)) as any[];
    const tasks = this.db.prepare("SELECT id, estimate, type, status, created_at, updated_at FROM tasks").all() as any[];
    return { transitions, tasks };
  }

  fleetActivity(sinceIso: string): FleetActivity {
    const counts = this.db.prepare(`SELECT action, COUNT(*) AS n FROM events
      WHERE entity_type='job' AND action IN ('done','failed') AND created_at >= ? GROUP BY action`).all(sinceIso) as any[];
    const last = this.db.prepare(`SELECT action, created_at FROM events
      WHERE entity_type=? AND entity_id=? AND action IN ('starvation_alert','starvation_recovered')
      ORDER BY id DESC LIMIT 1`).get(STARVATION_ENTITY, STARVATION_ENTITY_ID) as any;
    return {
      jobs_done: Number(counts.find(c => c.action === "done")?.n ?? 0),
      jobs_failed: Number(counts.find(c => c.action === "failed")?.n ?? 0),
      last_action: last?.action ?? null,
      last_at: last ? normalizeTimestamp(last.created_at) : null,
    };
  }

  // --- gh-761: autonomy pause/freeze controls ---

  getAutonomyState(scope: string) {
    const row = this.db.prepare("SELECT scope, value_json, updated_by, updated_at FROM autonomy_state WHERE scope=?").get(scope) as any;
    if (!row) return null;
    let v: any = {};
    try { v = JSON.parse(row.value_json ?? "{}"); } catch { v = {}; }
    return { scope: String(row.scope), paused: !!v.paused, reason: typeof v.reason === "string" ? v.reason : null, updated_by: String(row.updated_by ?? ""), updated_at: normalizeTimestamp(row.updated_at) ?? String(row.updated_at) };
  }

  setAutonomyState(scope: string, paused: boolean, actor: string, reason?: string) {
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      const value = { paused: !!paused, ...(reason ? { reason } : {}) };
      this.db.prepare(`INSERT INTO autonomy_state(scope,value_json,updated_by,updated_at) VALUES (?,?,?,?)
        ON CONFLICT(scope) DO UPDATE SET value_json=excluded.value_json, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
        .run(scope, JSON.stringify(value), actor, now);
      this.log("autonomy", scope, paused ? "paused" : "resumed", actor, { scope, paused: !!paused, reason: reason ?? null });
      return { scope, paused: !!paused, reason: reason ?? null, updated_by: actor, updated_at: normalizeTimestamp(now) ?? now };
    })();
  }

  listAutonomyStates() {
    const rows = this.db.prepare("SELECT scope, value_json, updated_by, updated_at FROM autonomy_state ORDER BY scope ASC").all() as any[];
    return rows.map((row) => {
      let v: any = {};
      try { v = JSON.parse(row.value_json ?? "{}"); } catch { v = {}; }
      return { scope: String(row.scope), paused: !!v.paused, reason: typeof v.reason === "string" ? v.reason : null, updated_by: String(row.updated_by ?? ""), updated_at: normalizeTimestamp(row.updated_at) ?? String(row.updated_at) };
    });
  }

  // --- ADR-0017: decisions ---

  private rowToDecision(row: any): any {
    if (!row) return null;
    let options: any[] = [];
    try { options = JSON.parse(row.options ?? '[]'); } catch { options = []; }
    return {
      id: row.id,
      task_id: row.task_id,
      question: row.question,
      options,
      status: row.status,
      chosen_option: row.chosen_option ?? null,
      decider: row.decider ?? null,
      expected_decider: row.expected_decider ?? null,
      decided_at: row.decided_at ?? null,
      recorded_by: row.recorded_by ?? 'human',
      recorded_by_agent: (row.recorded_by ?? 'human') === 'agent',
      recorded_source: row.recorded_source ?? '',
      expires_at: row.expires_at ?? null,
      default_option: row.default_option ?? null,
      supersedes: row.supersedes ?? null,
      gate: row.gate ?? '',
      github_comment_url: row.github_comment_url ?? null,
      github_target: row.github_target ?? null,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private isDecisionExpired(row: any, nowIso: string): boolean {
    if (!row?.expires_at) return false;
    const exp = Date.parse(row.expires_at);
    if (Number.isNaN(exp)) return false;
    return exp <= Date.parse(nowIso);
  }

  private normalizeDecisionOptions(input: any): { options?: any[]; error?: string } {
    const options = Array.isArray(input) ? input : [];
    if (options.length < 2) return { error: 'options must contain at least 2 entries' };
    const seen = new Set<string>();
    const norm: any[] = [];
    for (const opt of options) {
      const id = String(opt?.id ?? '').trim();
      const label = String(opt?.label ?? '').trim();
      if (!id || !label) return { error: 'each option requires id and label' };
      if (seen.has(id)) return { error: `duplicate option id: ${id}` };
      seen.add(id);
      norm.push({ id, label, ...(opt?.recommended ? { recommended: true } : {}), ...(opt?.details ? { details: String(opt.details) } : {}) });
    }
    return { options: norm };
  }

  private decisionMirrorPayload(row: any, options: any[], chosen: string, decider: string, decidedAt: string, recordedBy: string, recordedSource: string, recordingActor: string | null) {
    return {
      decision_id: row.id,
      task_id: row.task_id,
      question: row.question,
      chosen_option: chosen,
      chosen_label: options.find((o: any) => String(o.id) === chosen)?.label ?? chosen,
      decider,
      decided_at: decidedAt,
      recorded_by: recordedBy,
      recorded_source: recordedSource,
      recording_actor: recordingActor,
    };
  }

  /** Evaluate decision gates for a task. Expired gated decisions with a
   *  default are auto-resolved to the default (never silent proceed). Expired
   *  gated decisions without a default, or pending unexpired gated decisions,
   *  block the transition until decided or superseded. */
  private decisionGateBlockAtomic(taskId: string, actor: string, transition: string): string | null {
    const now = new Date().toISOString();
    const rows = this.db.prepare(
      `SELECT d.* FROM decisions d
       WHERE d.task_id=? AND d.status IN ('pending','expired') AND d.gate='decision_gate'
         AND NOT EXISTS (SELECT 1 FROM decisions newer WHERE newer.supersedes=d.id)
       ORDER BY d.created_at, d.id`
    ).all(taskId) as any[];
    for (const row of rows) {
      if (row.status === 'expired') {
        return `decision gate blocks ${transition}: ${row.id} expired without default (${row.question}); supersede it to revise the decision`;
      }
      if (this.isDecisionExpired(row, now)) {
        if (row.default_option) {
          const applied = this.db.prepare(
            "UPDATE decisions SET status='decided', chosen_option=?, decider='system:expiry', decided_at=?, recorded_by='agent', recorded_source=?, updated_at=? WHERE id=? AND status='pending'"
          ).run(row.default_option, now, 'expired:default_applied', now, row.id);
          if (applied.changes) {
            this.log('decision', row.id, 'expired_default_applied', actor, {
              task_id: taskId, chosen_option: row.default_option, transition, expires_at: row.expires_at,
            });
          }
          continue;
        }
        const expiredUpdate = this.db.prepare("UPDATE decisions SET status='expired', updated_at=? WHERE id=? AND status='pending'").run(now, row.id);
        if (expiredUpdate.changes) this.log('decision', row.id, 'expired', actor, { task_id: taskId, transition, expires_at: row.expires_at });
        return `decision gate blocks ${transition}: ${row.id} expired without default (${row.question}); supersede it to revise the decision`;
      }
      return `decision gate blocks ${transition}: pending decision ${row.id} (${row.question})`;
    }
    return null;
  }

  askDecision(a: any) {
    return this.db.transaction(() => this.askDecisionAtomic(a)).immediate();
  }

  private askDecisionAtomic(a: any) {
    const task = this.db.prepare('SELECT id FROM tasks WHERE id=?').get(a.task_id) as any;
    if (!task) return { error: `task ${a.task_id} not found` };
    const question = String(a.question ?? '').trim();
    if (!question) return { error: 'question is required' };
    const normalized = this.normalizeDecisionOptions(a.options);
    if (normalized.error) return { error: normalized.error };
    const norm = normalized.options!;
    const seen = new Set(norm.map((o: any) => o.id));
    const recommended = a.recommended != null ? String(a.recommended) : undefined;
    if (recommended && !seen.has(recommended)) return { error: `recommended option not found: ${recommended}` };
    if (recommended) {
      for (const o of norm) { if (o.id === recommended) o.recommended = true; }
    }
    const defaultOption = a.default_option != null ? String(a.default_option) : null;
    if (defaultOption && !seen.has(defaultOption)) return { error: `default_option not found: ${defaultOption}` };
    const expiresAt = a.expires_at != null ? String(a.expires_at) : null;
    if (expiresAt) {
      const t = Date.parse(expiresAt);
      if (Number.isNaN(t)) return { error: `invalid expires_at: ${expiresAt}` };
    }
    const supersedes = a.supersedes != null ? String(a.supersedes) : null;
    let gate = String(a.gate ?? '');
    let expectedDecider = a.decider != null && String(a.decider).trim() ? String(a.decider).trim() : null;
    if (supersedes) {
      const prior = this.db.prepare('SELECT id, task_id, gate, expected_decider FROM decisions WHERE id=?').get(supersedes) as any;
      if (!prior) return { error: `supersedes decision not found: ${supersedes}` };
      if (prior.task_id !== a.task_id) return { error: `superseded decision ${supersedes} belongs to task ${prior.task_id}, not ${a.task_id}` };
      const priorExpected = prior.expected_decider != null && String(prior.expected_decider).trim() ? String(prior.expected_decider).trim() : null;
      if (priorExpected) {
        if (expectedDecider && expectedDecider !== priorExpected) return { error: `superseding decision must retain expected decider ${priorExpected}` };
        expectedDecider = priorExpected;
      }
      const priorGate = String(prior.gate ?? '');
      if (priorGate) {
        if (gate && gate !== priorGate) return { error: `superseding decision must retain gate ${priorGate}` };
        gate = priorGate;
        // A superseding question may revise the human decision, but it may not
        // convert that live gate into an automatic answer. Defaults are therefore
        // refused on gated successors outright; expiry, when present, must be real.
        if (defaultOption) return { error: 'superseding gated decision cannot carry a default option' };
        if (expiresAt && Date.parse(expiresAt) <= Date.now()) return { error: 'superseding gated decision must expire in the future' };
      }
    }
    const now = new Date().toISOString();
    const id = `dec-${randomUUID().slice(0, 12)}`;
    this.db.prepare(
      `INSERT INTO decisions (id, task_id, question, options, status, chosen_option, decider, expected_decider, decided_at, recorded_by, recorded_source, expires_at, default_option, supersedes, gate, github_comment_url, github_target, created_by, created_at, updated_at)
       VALUES (@id,@task_id,@question,@options,'pending',NULL,NULL,@expected_decider,NULL,'human','',@expires_at,@default_option,@supersedes,@gate,NULL,NULL,@created_by,@created_at,@updated_at)`
    ).run({
      id, task_id: a.task_id, question, options: JSON.stringify(norm), expected_decider: expectedDecider,
      expires_at: expiresAt, default_option: defaultOption, supersedes,
      gate, created_by: String(a.created_by ?? 'unknown'),
      created_at: now, updated_at: now,
    });
    this.log('decision', id, 'asked', String(a.created_by ?? 'unknown'), {
      task_id: a.task_id, question, option_ids: norm.map((o: any) => o.id), recommended: recommended ?? null,
      default_option: defaultOption, expires_at: expiresAt, supersedes, gate, expected_decider: expectedDecider,
    });
    return this.getDecision(id);
  }

  getDecision(id: string) {
    const row = this.db.prepare('SELECT * FROM decisions WHERE id=?').get(id) as any;
    return this.rowToDecision(row);
  }

  listDecisions(taskId?: string) {
    const rows = (taskId
      ? this.db.prepare('SELECT * FROM decisions WHERE task_id=? ORDER BY created_at, id').all(taskId)
      : this.db.prepare('SELECT * FROM decisions ORDER BY created_at, id').all()) as any[];
    return rows.map((r: any) => this.rowToDecision(r));
  }

  listPendingDecisions(taskId?: string) {
    const now = new Date().toISOString();
    const rows = (taskId
      ? this.db.prepare("SELECT * FROM decisions WHERE task_id=? AND status='pending' ORDER BY created_at, id").all(taskId)
      : this.db.prepare("SELECT * FROM decisions WHERE status='pending' ORDER BY created_at, id").all()) as any[];
    return rows.map((r: any) => {
      const d = this.rowToDecision(r);
      if (d && this.isDecisionExpired(r, now)) d.status = 'expired';
      return d;
    });
  }

  recordDecision(a: any) {
    return this.db.transaction(() => this.recordDecisionAtomic(a)).immediate();
  }

  private recordDecisionAtomic(a: any) {
    const row = this.db.prepare('SELECT * FROM decisions WHERE id=?').get(String(a.decision_id ?? '')) as any;
    if (!row) return { error: `decision ${a.decision_id} not found` };
    if (row.status === 'decided') {
      return { error: `decision ${row.id} is already decided`, decision: this.rowToDecision(row) };
    }
    const options: any[] = (() => { try { return JSON.parse(row.options ?? '[]'); } catch { return []; } })();
    const known = new Set(options.map((o: any) => String(o.id)));
    const chosen = String(a.chosen_option ?? '').trim();
    if (!chosen) return { error: 'chosen_option is required' };
    if (!known.has(chosen)) {
      return { error: `unknown option: ${chosen}`, known_options: Array.from(known) };
    }
    const now = new Date().toISOString();
    const expired = this.isDecisionExpired(row, now);
    if (row.status === 'expired' || expired) {
      if (!row.default_option || chosen !== row.default_option) {
        return { error: `decision ${row.id} is expired; only default option ${row.default_option ?? '(none)'} may be recorded`, expired: true, default_option: row.default_option ?? null };
      }
    }
    const decider = String(a.decider ?? '').trim();
    if (!decider) return { error: 'decider is required' };
    if (row.expected_decider && decider !== row.expected_decider) {
      return { error: `decision ${row.id} is assigned to decider ${row.expected_decider}; got ${decider}`, expected_decider: row.expected_decider };
    }
    if (a.recorded_by !== 'human' && a.recorded_by !== 'agent') {
      return { error: "recorded_by is required and must be 'human' or 'agent'" };
    }
    const recordedBy = a.recorded_by;
    const recordedSource = String(a.source ?? a.recorded_source ?? '');
    if (recordedBy === 'agent' && !recordedSource) {
      return { error: 'source is required when recorded_by is agent' };
    }
    const actor = String(a.actor ?? decider);
    const recordingActor = a.actor != null && String(a.actor).trim() ? String(a.actor).trim() : null;
    const decidedAt = now;
    const update = this.db.prepare(
      `UPDATE decisions SET status='decided', chosen_option=?, decider=?, decided_at=?, recorded_by=?, recorded_source=?, updated_at=?
       WHERE id=? AND status IN ('pending','expired')`
    ).run(chosen, decider, decidedAt, recordedBy, recordedSource, now, row.id);
    if (update.changes === 0) {
      return { error: `decision ${row.id} is already decided`, decision: this.getDecision(row.id) };
    }
    this.log('decision', row.id, 'decided', actor, {
      task_id: row.task_id,
      chosen_option: chosen,
      decider,
      recorded_by: recordedBy,
      recorded_source: recordedSource,
      expired,
      applied_default: expired && chosen === row.default_option,
      supersedes: row.supersedes ?? null,
      gate: row.gate ?? '',
    });
    const updated = this.getDecision(row.id) as any;
    return {
      ...updated,
      mirror: this.decisionMirrorPayload(row, options, chosen, decider, decidedAt, recordedBy, recordedSource, recordingActor),
    };
  }

  backfillDecision(a: any) {
    return this.db.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM decisions WHERE id=?').get(String(a.id ?? '')) as any;
      if (existing) return { skipped: true, reason: 'exists', decision: this.rowToDecision(existing) };
      const task = this.db.prepare('SELECT id FROM tasks WHERE id=?').get(a.task_id) as any;
      if (!task) return { error: `task ${a.task_id} not found` };
      const question = String(a.question ?? '').trim();
      if (!question) return { error: 'question is required' };
      const normalized = this.normalizeDecisionOptions(a.options);
      if (normalized.error) return { error: normalized.error };
      const norm = normalized.options!;
      const chosen = String(a.chosen_option ?? '').trim();
      if (!norm.some((o: any) => o.id === chosen)) return { error: `unknown option: ${chosen}` };
      const decider = String(a.decider ?? '').trim();
      if (!decider) return { error: 'decider is required' };
      const decidedAt = String(a.decided_at ?? '');
      if (Number.isNaN(Date.parse(decidedAt))) return { error: `invalid decided_at: ${decidedAt}` };
      const source = String(a.recorded_source ?? a.source ?? '').trim();
      if (!source) return { error: 'recorded_source is required for agent backfill' };
      const id = String(a.id ?? '').trim();
      if (!id) return { error: 'id is required' };
      const now = new Date().toISOString();
      this.db.prepare(
        `INSERT INTO decisions (id, task_id, question, options, status, chosen_option, decider, expected_decider, decided_at, recorded_by, recorded_source, expires_at, default_option, supersedes, gate, github_comment_url, github_target, created_by, created_at, updated_at)
         VALUES (@id,@task_id,@question,@options,'decided',@chosen_option,@decider,NULL,@decided_at,'agent',@recorded_source,NULL,NULL,NULL,'',@github_comment_url,@github_target,@created_by,@created_at,@updated_at)`
      ).run({
        id, task_id: a.task_id, question, options: JSON.stringify(norm), chosen_option: chosen, decider,
        decided_at: decidedAt, recorded_source: source,
        github_comment_url: a.github_comment_url ?? null, github_target: a.github_target ?? null,
        created_by: String(a.created_by ?? 'backfill'), created_at: now, updated_at: now,
      });
      this.log('decision', id, 'backfilled', String(a.created_by ?? 'backfill'), {
        task_id: a.task_id, chosen_option: chosen, decider, recorded_by: 'agent', recorded_source: source,
        github_comment_url: a.github_comment_url ?? null, github_target: a.github_target ?? null,
      });
      return { seeded: id, decision: this.getDecision(id) };
    }).immediate();
  }

  markDecisionMirrored(decisionId: string, url: string | null, target: string | null) {
    const now = new Date().toISOString();
    const update = this.db.prepare('UPDATE decisions SET github_comment_url=?, github_target=?, updated_at=? WHERE id=?')
      .run(url, target, now, decisionId);
    if (update.changes === 0) return { error: `decision ${decisionId} not found` };
    this.log('decision', decisionId, 'mirror_recorded', 'github-sync', { url, target });
    return this.getDecision(decisionId);
  }

  close() {
    this.db.close();
  }
}

/** Open the configured backend. UNDERWRIGHT_STORE declares it explicitly
 *  (gh-274); unset falls back to DATABASE_URL → Postgres/Lakebase, else a
 *  local SQLite file. A contradictory declaration refuses to start rather
 *  than silently opening the other store (the gh-272 split-brain). */
export async function openStore(dbPath: string): Promise<IStore> {
  const sel = resolveStoreSelection(process.env, dbPath);
  if (!sel.ok) throw new Error(`store selection: ${sel.error}`);
  if (sel.backend === "postgres") return PgStore.connect(process.env.DATABASE_URL!.trim());
  return new SqliteStore(dbPath);
}
