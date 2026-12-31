import { LANE_INFLIGHT_SQL, LANE_INFLIGHT_TASKS_SQL, inflightMap, laneAtCap, laneRollup } from "./lanes.js";
import { nodeEnrollmentSchema, enrollTokenMintSchema, projectEnrollToken, ENROLL_TOKEN_LIST_SQL, ENROLL_TOKEN_PREFIX, ENROLL_TOKEN_APPROVAL_SECONDS, type EnrollTokenMintInput, pinnedBuildSchema, NODE_PIN_ALL, type PinnedBuild, nodePolicySchema, nodeHash, nodeSecret, nodeExpiry, nodeError, NODE_SCOPES, NODE_SESSION_SECONDS, NODE_LEASE_SECONDS, NODE_CREDENTIAL_TTL_SECONDS, NODE_POLL_MAX_WAIT, NODE_POLL_RETRY_MS, NODE_POLL_RETRY_MAX_MS, NODE_DISPATCH_THROTTLE_MS, NODE_STALE_MS, NODE_JOB_GRACE_MAX_MS, nodeJobGraceMs, nodeSpecSchema, nodeInventorySchema, boundNodeResult, nodeReceiptDigest, publicNodeJob, projectNode, sleepSignal, nodeSpecAllowed, nodeOutcomeReason, isHookOutcome, isoTimestamp, nodeAcceptsWork, nodeOperationalState, nodeOperationSchema, NODE_OPERATIONAL_AUDIT, resolveNodeRef, outOfRotationAgent, type NodeOperationInput, quotaAllows, selectNode, type NodeCandidate, type NodeEnrollmentInput, type NodePolicy, type NodePrincipal, type NodeError, nodeCredentialFingerprint, nodeAuthRetryAfterSeconds, NODE_AUTH_FAILURE_RESET_MS, smokeBlocks, type NodeAuthContext } from "./node-protocol.js";
import { buildFleetStatus, dorNodesFromRows, DOR_NODES_SQL, FLEET_JOBS_SQL, FLEET_LEASE_LOSS_SQL, FLEET_NODES_SQL, FLEET_RECENT_FAILURES_SQL, FLEET_TASKS_SQL, type FleetStatus } from "./fleet-status.js";
import { buildLeaseLostReport, isLeaseLostOutcome, shouldRequeueLeaseLost, withLeaseLostResumeSpec } from "./lease-lost.js";
import { checkConfigurePush, checkUpdatePush } from "./node-executors.js";
import { NODES_SCHEMA, NODE_OPERATIONAL_COLUMNS, SCHEDULE_FIRINGS_SCHEMA, TASK_DEPENDENCIES_SCHEMA, HELPER_LIBRARY_COLUMNS, HELPERS_INDEXES, PG_JOBS_MIGRATION, PG_ARTIFACTS_MIGRATION, PG_HARNESS_HEALTH_MIGRATION, ARTIFACT_KIND_SQL, isArtifactKind, LEDGER_STATUSES, LEDGER_SCHEMA, OUTBOX_SCHEMA_PG, DECISIONS_SCHEMA, AUDIT_NOISE_ACTIONS, AUDIT_NOISE_SQL, EVENTS_READ_INDEXES } from "./schema.js";
import { outboxRecordFor, rowToOutboxEvent, normalizeOutboxQuery, type OutboxQuery, type OutboxPage, type OutboxDeliveryState, type OutboxLease } from "./outbox.js";

import postgres from "postgres";
import { buildHelperCandidates, checkRegisterHelper, helperContentHash, helperLanguage, helperModuleSpecifier, isHelperStatus, projectHelper, HELPER_STATUSES, type CurateHelperArgs, type GetHelperArgs, type HarvestHelpersArgs, type RegisterHelperArgs } from "./helper-library.js";
import { randomUUID } from "node:crypto";
import { loadPolicy, evaluateDoD, evaluateDoR, expandTemplate, listTemplates as allTemplates, getDispatcherPolicy, getDispatchPolicy, getModelRouting, getRubric, launchTimeoutSeconds, shouldReopenOnDepSatisfied, dorRequiresMappedWorkspace, type DispatcherPolicy, type RubricRule } from "./policy.js";
import { reportJobFailure, isoTimestampOrUndefined, resolveCapacityProvider, capacityRoster, type CapacitySnapshot } from "./capacity.js";
import { matchTaskToNode, rankDispatchCandidates, fillDispatchPool, DISPATCH_CANDIDATE_POOL, DISPATCH_CANDIDATE_WINDOW, DISPATCH_DEPS_SATISFIED_SQL, type DependencyEdge, buildLaunchSpec, launchableHarnesses, matchAttrs, pollOutcome, mergeObservedQuota, nodeInventoryBillingClass, pickResetDeferral, reopenSeatGates, repoFromSpecRef, formatEvidenceNotification, formatBlockerResolvedArtifact, BLOCKER_RESOLVED_TITLE_PREFIX, type DispatchTask, type DispatchMeta, type DispatchMatch, type SkipReason } from "./node-dispatch.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { failoverEnv, nextUntriedSeat, quotaRowKey, seatKeyOfEnv, seatNameOf, seatRosterFor, seatRowsLike, triedSeatsOfEnv } from "./seats.js";
import { isLiveSeatState, isSeatState, seatRemediationHint, seatTransitionAction, type SeatStateInput, type SeatStateResult } from "./seat-states.js";
import { aggregateProviders, classifyFailure, classifyJobOutcome, isStrikeExemptOutcome, parseResetAt } from "./provider-health.js";
import { anotherNodeCanRun, isTripped, laterIso, nextFailureCount, normalizeErrorSignature, normalizeSignatureRow, openHarnessesByNode, planSignatureDispatch, priorFromJob, signatureBreaks, signatureDeferUntil, signatureReason, smokeClearsSignature, SIGNATURE_TRIP, type SignatureBoard, type SignaturePlan } from "./error-signature.js";
import { telemetry } from "./telemetry.js";
import { currentPgOperation, lockTablesSql, pgOperationLabel, retryTransient } from "./pg-ops.js";
import { crossTaskAllowed, groomPatch, selfPatch, groomSubjects, workerScope } from "./worker-scope.js";
import { groomExitGate, indexBlockerChainAsync, GROOM_TYPE } from "./groom.js";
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
import type { FleetActivity, IStore, TaskStatus, CreateTaskArgs, SubmitJobArgs, SubmitNodeTaskArgs, DigestArgs, DigestResult, IntakeTaskRow, TransientReprobeResult } from "./istore.js";
import type { VelocityInputs } from "./istore.js";

/** jsonb columns may hold a string-wrapped JSON value (migration residue);
 *  unwrap to a real string array, else []. */
function jsonbArray(v: unknown): string[] {
  if (Array.isArray(v)) return v as string[];
  if (typeof v === "string") {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { /* fall through */ }
  }
  return [];
}

/** Credential bridge (Lakebase OAuth): UW_PG_TOKEN_CMD is a shell command
 *  whose stdout becomes the Postgres password for each new connection —
 *  e.g. `uw-pg-token <project> <profile>` minting via the databricks CLI.
 *  Cached 45 min so pool churn doesn't exec per connection. */
let pgTokenCache: { v: string; at: number } | null = null;
let pgTokenMint: Promise<string> | null = null;
const execFileAsync = promisify(execFile);

/** gh-682: every PG call is timed and logged at the client choke point.
 *  A PostgresError anywhere in the store used to surface only as a request
 *  500 — no line carried the failing SQL. Wrap the postgres.Sql handle so
 *  tagged-template, unsafe, begin and transaction calls all report:
 *  errors → `pg query failed: <code> <msg> — <sql>` + pg.query_error
 *  telemetry; slow → the same `slow query` line the SQLite timedRead emits.
 *  Errors always propagate to the caller unchanged; logging never throws.
 *  Result thenables are proxied so .execute()/.values()/.stream() keep
 *  working — only then/catch/finally are wrapped. */
const PG_SLOW_QUERY_MS = Number(process.env.UNDERWRIGHT_SLOW_QUERY_MS ?? 500);
const describeSql = (tpl: unknown, values: unknown[]): string => {
  try {
    if (typeof tpl === 'string') return tpl.slice(0, 500);
    if (tpl && Array.isArray(tpl) && 'raw' in tpl) {
      const s = tpl as TemplateStringsArray;
      let out = '';
      for (let i = 0; i < s.length; i++) out += s[i] + (i < values.length ? `$${i + 1}` : '');
      return out.slice(0, 500);
    }
  } catch { /* fall through */ }
  return '<sql>';
};
const reportQuery = (sqlText: () => string, ms: number, err?: unknown, op?: string) => {
  try {
    const e = err as any;
    if (e) {
      // gh-737: name the owning operation (syncIssues/renameTask, sweep/…)
      // and stamp it on the error so a late handler can still report it.
      const label = op ?? 'unknown';
      if (e && typeof e === 'object' && !e.uwOp) e.uwOp = label;
      console.error(`[underwright] pg query failed in ${ms}ms: ${e?.code ?? ''} ${e?.message ?? e} [op=${label}] — ${sqlText()}`);
      telemetry().event('pg.query_error', { code: e?.code ?? 'unknown', ms, op: label });
    } else if (ms >= PG_SLOW_QUERY_MS) {
      console.error(`[underwright] slow query: ${ms}ms — ${sqlText()}`);
      telemetry().metric('pg.slow_query_ms', ms);
    }
  } catch { /* logging must never break the query path */ }
};
const wrapThenable = <T>(q: T, sqlText: () => string, op = currentPgOperation()): T => {
  if (!q || typeof (q as any).then !== 'function') return q;
  const started = Date.now();
  let reported = false;
  const done = (err?: unknown) => { if (!reported) { reported = true; reportQuery(sqlText, Date.now() - started, err, op); } };
  return new Proxy(q as any, {
    get(t, prop, recv) {
      const v = Reflect.get(t, prop, recv);
      if (typeof v !== 'function') return v;
      if (prop === 'then') {
        return (onF?: any, onR?: any) => t.then(
          (x: any) => { done(); return onF ? onF(x) : x; },
          (e: any) => { done(e); return onR ? onR(e) : Promise.reject(e); });
      }
      if (prop === 'catch') {
        return (onR?: any) => t.catch((e: any) => { done(e); return onR ? onR(e) : Promise.reject(e); });
      }
      if (prop === 'finally') {
        return (onF?: any) => t.finally(() => { done(); return onF?.(); });
      }
      return (...args: any[]) => {
        const r = v.apply(t, args);
        return r && typeof r.then === 'function' ? wrapThenable(r, sqlText, op) : r;
      };
    },
  }) as T;
};
export function pgInstrumented(sql: postgres.Sql): postgres.Sql {
  return new Proxy(sql, {
    apply(t, thisArg, args) {
      return wrapThenable(Reflect.apply(t, thisArg, args), () => describeSql(args[0], args.slice(1)));
    },
    get(t, prop, recv) {
      const v = Reflect.get(t, prop, recv);
      if (typeof v !== 'function') return v;
      if (prop === 'begin' || prop === 'transaction') {
        // gh-737: label the transaction with its caller and re-run it on
        // 40P01/40001 — the server already rolled the failed attempt back.
        return (...args: any[]) => {
          const op = pgOperationLabel();
          return wrapThenable(retryTransient(() => v.apply(t, args), op), () => `${String(prop).toUpperCase()} [${op}]`, op);
        };
      }
      if (prop === 'unsafe') {
        return (str: string, params?: unknown[], opts?: unknown) =>
          wrapThenable(v.call(t, str, params, opts), () => String(str).slice(0, 500));
      }
      // end/reserve/listen/options plumbing passes through uninstrumented.
      if (prop === 'end' || prop === 'reserve' || prop === 'close' || prop === 'flush') return v.bind(t);
      // Everything else (sql.json, sql.types, query-building helpers): call
      // through; wrap a returned query-builder function or thenable.
      return (...args: any[]) => {
        const r = v.apply(t, args);
        if (typeof r === 'function') {
          return new Proxy(r as any, {
            apply(tt, ta, aa) { return wrapThenable(Reflect.apply(tt, ta, aa), () => describeSql(aa[0], aa.slice(1))); },
            get(tt, p2, r2) { return Reflect.get(tt, p2, r2); },
          });
        }
        return r && typeof r.then === 'function' ? wrapThenable(r, () => `sql.${String(prop)}`) : r;
      };
    },
  }) as postgres.Sql;
}
function pgPasswordProvider(): (() => Promise<string>) | undefined {
  const cmd = process.env.UW_PG_TOKEN_CMD;
  if (!cmd) return undefined;
  return () => {
    if (pgTokenCache && Date.now() - pgTokenCache.at < 45 * 60 * 1000) return Promise.resolve(pgTokenCache.v);
    // Async mint — execFileSync here froze the whole event loop for up to
    // 30s on every mint (databricks OAuth refreshes can take seconds), which
    // showed up as fleet-wide slow-request clusters. In-flight dedup keeps
    // concurrent pool connections on one mint; duration + failures logged so
    // mint stalls are visible in the journal, not just inferred.
    if (!pgTokenMint) {
      const t = Date.now();
      pgTokenMint = execFileAsync("/bin/sh", ["-c", cmd], { encoding: "utf8", timeout: 30000 })
        .then(({ stdout }) => {
          const v = stdout.trim();
          if (!v) throw new Error("UW_PG_TOKEN_CMD produced no token");
          pgTokenCache = { v, at: Date.now() };
          const ms = Date.now() - t;
          console.error(`[underwright] pg token minted in ${ms}ms`);
          telemetry().metric("pg.token_mint_ms", ms);
          return v;
        })
        .catch(err => {
          const ms = Date.now() - t;
          console.error(`[underwright] pg token mint FAILED after ${ms}ms: ${err?.message ?? err}`);
          telemetry().event("pg.token_mint_failed", { duration_ms: ms, error: err?.message ?? String(err) });
          throw err;
        })
        .finally(() => { pgTokenMint = null; });
    }
    return pgTokenMint;
  };
}

type PgClientOptions = NonNullable<Parameters<typeof postgres>[1]>;

/** Shared Postgres client factory — every pool (store, election, migration)
 *  must ride the Lakebase OAuth bridge or it dies when the 45-min token does.
 *  A URL that already carries a password means role auth: postgres.js prefers
 *  the explicit `password` option over URL userinfo, so attaching the bridge
 *  would silently shadow `uw_cp_<instance>` with the admin token.
 *  (Converged from deploy/2026-12-15 — gh-785.) */
export function pgClient(url: string, opts: PgClientOptions = {}) {
  let needsToken = true;
  try { needsToken = !new URL(url).password; } catch { /* let postgres.js report it */ }
  const pw = needsToken ? pgPasswordProvider() : undefined;
  return postgres(url, { ...(pw ? { password: pw } : {}), ...opts });
}

const DDL = `
CREATE TABLE IF NOT EXISTS tasks (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  spec_ref    TEXT,
  ac_ids      JSONB NOT NULL DEFAULT '[]',
  type        TEXT NOT NULL DEFAULT 'feature',
  severity    TEXT NOT NULL DEFAULT 'normal',
  estimate    TEXT NOT NULL DEFAULT '',
  cluster     TEXT NOT NULL DEFAULT '',
  review_of   TEXT,
  review_kind TEXT,
  status      TEXT NOT NULL DEFAULT 'open'
              CHECK (status IN ('open','claimed','in_review','done','blocked')),
  priority    INT NOT NULL DEFAULT 2,
  ownership   JSONB NOT NULL DEFAULT '{}',
  created_by  TEXT NOT NULL DEFAULT 'human',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
${TASK_DEPENDENCIES_SCHEMA}
CREATE TABLE IF NOT EXISTS claims (
  task_id       TEXT PRIMARY KEY REFERENCES tasks(id),
  agent_id      TEXT NOT NULL,
  lease_expires TIMESTAMPTZ NOT NULL,
  scope         JSONB NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS artifacts (
  id         TEXT PRIMARY KEY,
  task_id    TEXT REFERENCES tasks(id),
  agent_id   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN (${ARTIFACT_KIND_SQL})),
  title      TEXT NOT NULL DEFAULT '',
  content    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS evidence (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  agent_id   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('test_run','ci_check','review','coverage','deploy','contract_test','security_scan','smoke_test','mutation')),
  command    TEXT NOT NULL DEFAULT '',
  exit_code  INT,
  output     TEXT NOT NULL DEFAULT '',
  ac_ids     JSONB NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS helpers (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL,
  path       TEXT NOT NULL,
  symbol     TEXT NOT NULL DEFAULT '',
  kind       TEXT NOT NULL CHECK (kind IN ('util','pattern','config','fixture')),
  summary    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (path, symbol)
);
CREATE TABLE IF NOT EXISTS jobs (
  id          TEXT PRIMARY KEY,
  task_id     TEXT REFERENCES tasks(id),
  agent_id    TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('test','build','deploy','review')),
  status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  command     TEXT NOT NULL,
  result      TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at  TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS messages (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  to_agent   TEXT NOT NULL,
  from_agent TEXT NOT NULL,
  task_id    TEXT,
  body       TEXT NOT NULL,
  read       BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS watches (
  agent_id   TEXT NOT NULL,
  task_id    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, task_id)
);
CREATE TABLE IF NOT EXISTS locks (
  resource      TEXT PRIMARY KEY,
  agent_id      TEXT NOT NULL,
  task_id       TEXT,
  lease_expires TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
/** gh-761: runtime autonomy pause/freeze state. */
CREATE TABLE IF NOT EXISTS autonomy_state (
  scope      TEXT PRIMARY KEY,
  value_json JSONB NOT NULL DEFAULT '{}',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  action      TEXT NOT NULL,
  actor       TEXT NOT NULL,
  data        JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS helpers_search ON helpers USING gin(to_tsvector('english', path || ' ' || symbol || ' ' || summary));
CREATE INDEX IF NOT EXISTS artifacts_search ON artifacts USING gin(to_tsvector('english', title || ' ' || content));
`;

const EVIDENCE_KINDS = ["test_run","ci_check","review","coverage","deploy","contract_test","security_scan","smoke_test","mutation"];

type PullThroughSelection = {
  id: string;
  task: DispatchTask;
  match: DispatchMatch;
  spec: unknown;
};

type PullThroughMatch = DispatchMeta & {
  formed: boolean;
  selection?: PullThroughSelection;
};

/** Postgres control-plane store — also works against Databricks Lakebase
 *  (managed Postgres) unchanged: point DATABASE_URL at the instance. */
export class PgStore implements IStore {
  private sql: postgres.Sql;
  private lastDispatchAttempt = new Map<string, number>();
  private lastDispatchPreflight = new Map<string, number>();
  private dispatchInFlight = new Set<string>();
  private lastPollWrite = new Map<string, number>();
  private lastJobSweep = 0;

  private async nodeTransaction(work: (s: PgStore) => Promise<any>): Promise<any> {
    return this.sql.begin(async sql => {
      // Serialize enrollment quotas and auth transitions across control-plane replicas.
      await sql.unsafe(lockTablesSql(['node_enrollments', 'nodes', 'node_tokens', 'node_workers', 'node_rate_limits', 'task_dependencies']));
      return work(new PgStore(sql as unknown as postgres.Sql));
    });
  }

  private async nodeQuery(query: string, params: any[] = []): Promise<any[]> {
    let i = 0;
    return this.sql.unsafe(query.replace(/\?/g, () => `$${++i}`), params) as any;
  }

  /** gh-651: resolve the current HA leader's advertise_url so a fenced
   *  standby can hand it to clients (error.not-leader + leader_url). The
   *  uw_cp_leader/uw_cp_members tables are created by the HA deployment layer,
   *  not schema.ts — missing tables or a missing row just yield undefined. */
  async leaderHint(domain = process.env.UNDERWRIGHT_HA_DOMAIN ?? 'underwright'): Promise<string | undefined> {
    try {
      const rows = await this.sql`SELECT m.advertise_url FROM uw_cp_leader l
        JOIN uw_cp_members m ON m.domain_id = l.domain_id AND m.instance_id = l.holder_id
        WHERE l.domain_id = ${domain} AND (l.lease_expires_at IS NULL OR l.lease_expires_at > now()) LIMIT 1`;
      return rows[0]?.advertise_url ?? undefined;
    } catch { return undefined; }
  }

  private async nodeAudit(id: string, action: string, actor = 'node-protocol', data: unknown = {}) {
    await this.log('node', id, action, actor, data);
  }

  private async nodeRate(bucket: string, limit: number): Promise<boolean> {
    const now = new Date().toISOString();
    const cutoff = new Date(Date.now() - 60000).toISOString();
    await this.nodeQuery('DELETE FROM node_rate_limits WHERE window_start < ?', [cutoff]);
    const rows = await this.nodeQuery(`INSERT INTO node_rate_limits(bucket,window_start,attempts) VALUES (?,?,1)
      ON CONFLICT(bucket) DO UPDATE SET attempts=node_rate_limits.attempts+1 RETURNING attempts`, [bucket, now]);
    return rows[0].attempts <= limit;
  }

  async createNodeEnrollment(input: NodeEnrollmentInput): Promise<any> {
    const parsed = nodeEnrollmentSchema.safeParse(input);
    if (!parsed.success) return nodeError('invalid enrollment', 400);
    return this.nodeTransaction(async s => {
      const now = new Date().toISOString();
      await s.nodeQuery('DELETE FROM node_enrollments WHERE expires_at < ?', [new Date(Date.now() - 86400000).toISOString()]);
      await s.nodeQuery('DELETE FROM node_tokens WHERE expires_at < ?', [new Date(Date.now() - 86400000).toISOString()]);
      const { device_secret_hash, enroll_token, ...metadata } = parsed.data;
      const id = 'enroll-' + randomUUID();
      const code = nodeSecret().slice(0, 16).toUpperCase();
      if (enroll_token) {
        // gh-657: a minted token proves admin intent, so it gets its own rate
        // bucket (open-enrollment spam cannot starve it) and a longer approval
        // window. Single node: once approved/redeemed the token is spent; a
        // still-pending enrollment is replaced so a restarted container that
        // lost its device secret can re-enroll without a new token.
        if (!await s.nodeRate('enrollment-token', 60)) return nodeError('enrollment limit reached', 429);
        const t = (await s.nodeQuery('SELECT * FROM node_enroll_tokens WHERE secret_hash=?', [nodeHash(enroll_token)]))[0];
        const prior = t?.enrollment_id ? (await s.nodeQuery('SELECT status FROM node_enrollments WHERE id=?', [t.enrollment_id]))[0] : undefined;
        if (!t || t.revoked_at || t.expires_at <= now || (prior && prior.status !== 'pending')) {
          await s.nodeAudit(t?.id ?? 'enroll-token', 'enroll_token_refused');
          return nodeError('enrollment token refused', 401);
        }
        if (t.enrollment_id) await s.nodeQuery("UPDATE node_enrollments SET status='rejected' WHERE id=? AND status='pending'", [t.enrollment_id]);
        const approvalBy = nodeExpiry(ENROLL_TOKEN_APPROVAL_SECONDS);
        const expires = approvalBy < t.expires_at ? approvalBy : t.expires_at;
        await s.nodeQuery(`INSERT INTO node_enrollments(id,code_hash,device_secret_hash,metadata_json,status,expires_at)
          VALUES (?,?,?,?,'pending',?)`, [id, nodeHash(code), device_secret_hash, JSON.stringify({ ...metadata, enroll_token_id: t.id }), expires]);
        await s.nodeQuery('UPDATE node_enroll_tokens SET enrollment_id=?, used_at=? WHERE id=?', [id, now, t.id]);
        await s.nodeAudit(id, 'enrollment_created', 'node-protocol', { enroll_token_id: t.id });
        return { id, code, expires_at: expires, retry_after: 3, label: t.label };
      }
      const count = await s.nodeQuery('SELECT COUNT(*) AS n FROM node_enrollments WHERE expires_at > ?', [now]);
      if (!await s.nodeRate('enrollment-create', 30) || Number(count[0].n) >= 100) return nodeError('enrollment limit reached', 429);
      const expires = nodeExpiry(600);
      await s.nodeQuery(`INSERT INTO node_enrollments(id,code_hash,device_secret_hash,metadata_json,status,expires_at)
        VALUES (?,?,?,?,'pending',?)`, [id, nodeHash(code), device_secret_hash, JSON.stringify(metadata), expires]);
      await s.nodeAudit(id, 'enrollment_created');
      return { id, code, expires_at: expires, retry_after: 3 };
    });
  }

  async listNodeEnrollments(): Promise<any[]> {
    return this.nodeQuery(`SELECT id,metadata_json,status,expires_at,approved_by,approved_at,node_id,redeemed_at
      FROM node_enrollments ORDER BY expires_at DESC LIMIT 100`);
  }

  async approveNodeEnrollment(id: string, code: string, policy: NodePolicy, actor: string): Promise<any> {
    const parsed = nodePolicySchema.safeParse(policy);
    if (!parsed.success) return nodeError('invalid node policy', 400);
    return this.nodeTransaction(async s => {
      if (!await s.nodeRate('enrollment-approve', 60)) return nodeError('approval limit reached', 429);
      const e = (await s.nodeQuery('SELECT * FROM node_enrollments WHERE id=?', [id]))[0];
      // gh-657: a live minted token stands in for the device code — the admin
      // approves the labeled token they issued, not a code read off a screen.
      const t = e ? (await s.nodeQuery('SELECT id,label FROM node_enroll_tokens WHERE enrollment_id=? AND revoked_at IS NULL', [id]))[0] : undefined;
      if (!e || e.status !== 'pending' || e.expires_at <= new Date().toISOString() || (!t && nodeHash(code) !== e.code_hash)) {
        await s.nodeAudit('enrollment', 'approval_denied', actor);
        return nodeError('enrollment unavailable', 409);
      }
      const node_id = 'node-' + randomUUID();
      const now = new Date().toISOString();
      await s.nodeQuery(`INSERT INTO nodes(id,name,state,policy_json,created_at) VALUES (?,?,'approved',?,?)`,
        [node_id, t?.label ?? JSON.parse(e.metadata_json).name, JSON.stringify(parsed.data), now]);
      await s.nodeQuery(`UPDATE node_enrollments SET status='approved',approved_by=?,approved_at=?,node_id=? WHERE id=?`, [actor, now, node_id, id]);
      await s.nodeAudit(node_id, 'enrollment_approved', actor);
      return { node_id, status: 'approved' };
    });
  }

  async rejectNodeEnrollment(id: string, actor: string): Promise<any> {
    return this.nodeTransaction(async s => {
      const rows = await s.nodeQuery(`UPDATE node_enrollments SET status='rejected' WHERE id=? AND status='pending' RETURNING id`, [id]);
      await s.nodeAudit(rows.length ? id : 'enrollment', rows.length ? 'enrollment_rejected' : 'rejection_denied', actor);
      return rows.length ? { id, status: 'rejected' } : nodeError('enrollment unavailable', 409);
    });
  }

  async exchangeNodeEnrollment(id: string, secret: string): Promise<any> {
    return this.nodeTransaction(async s => {
      if (!await s.nodeRate('enrollment-exchange', 240)) return nodeError('exchange limit reached', 429);
      const e = (await s.nodeQuery('SELECT * FROM node_enrollments WHERE id=?', [id]))[0];
      if (!e || e.expires_at <= new Date().toISOString() || nodeHash(secret) !== e.device_secret_hash || !['pending','approved'].includes(e.status)) {
        await s.nodeAudit('enrollment', 'exchange_denied');
        return nodeError('enrollment unavailable; revoke and reenroll if response was lost', 409);
      }
      if (e.status === 'pending') return { status: 'pending', retry_after: 3 };
      const node = (await s.nodeQuery("SELECT id FROM nodes WHERE id=? AND state='approved'", [e.node_id]))[0];
      if (!node) return nodeError();
      const token = 'uw_node_' + nodeSecret();
      const expires_at = nodeExpiry(NODE_CREDENTIAL_TTL_SECONDS);
      const token_id = 'nt-' + randomUUID();
      await s.nodeQuery('INSERT INTO node_tokens(id,node_id,secret_hash,scopes_json,expires_at) VALUES (?,?,?,?,?)',
        [token_id, e.node_id, nodeHash(token), JSON.stringify(NODE_SCOPES), expires_at]);
      await s.nodeQuery("UPDATE node_enrollments SET status='redeemed',redeemed_at=? WHERE id=?", [new Date().toISOString(), id]);
      await s.nodeAudit(e.node_id, 'credential_issued');
      return { node_id: e.node_id, token, token_id, expires_at };
    });
  }

  /** gh-470: swap a live credential for a fresh 30-day token. Approved nodes
   *  only — draining/rejected cannot extend their fleet access; the old token
   *  is revoked in the same transaction so there is no dual-credential window. */
  async rotateNodeCredential(token: string, context?: NodeAuthContext): Promise<any> {
    return this.nodeTransaction(async s => {
      if (!await s.nodeRate('credential-rotate', 60)) return nodeError('rotate limit reached', 429);
      const principal = await s.authenticateNode(token, undefined, context);
      if ('error' in principal) return principal;
      const node = (await s.nodeQuery('SELECT id,state FROM nodes WHERE id=?', [principal.node_id]))[0];
      if (!node || node.state !== 'approved') {
        await s.nodeAudit(principal.node_id, 'credential_rotation_denied');
        return nodeError();
      }
      const next = 'uw_node_' + nodeSecret();
      const expires_at = nodeExpiry(NODE_CREDENTIAL_TTL_SECONDS);
      const token_id = 'nt-' + randomUUID();
      await s.nodeQuery('INSERT INTO node_tokens(id,node_id,secret_hash,scopes_json,expires_at) VALUES (?,?,?,?,?)',
        [token_id, principal.node_id, nodeHash(next), JSON.stringify(NODE_SCOPES), expires_at]);
      await s.nodeQuery('UPDATE node_tokens SET revoked_at=? WHERE id=?', [new Date().toISOString(), principal.token_id]);
      await s.nodeAudit(principal.node_id, 'credential_rotated');
      return { node_id: principal.node_id, token: next, token_id, expires_at };
    });
  }

  async listNodes(): Promise<any[]> {
    const now = Date.now();
    const rows = await this.nodeQuery(`SELECT n.id,n.name,n.state,n.operational_state,n.operational_reason,n.operational_actor,n.operational_at,n.policy_json,n.created_at,n.last_seen_at,n.last_poll_at,n.session_expires_at,
      n.capabilities_json,n.capabilities_version,n.capabilities_observed_at,
      (SELECT MIN(t.expires_at) FROM node_tokens t WHERE t.node_id=n.id AND t.revoked_at IS NULL) AS credential_expires_at,
      (SELECT id FROM jobs j WHERE j.type='node' AND j.target_node_id=n.id AND j.status='running' LIMIT 1) AS current_job_id
      FROM nodes n ORDER BY n.created_at DESC LIMIT 1000`);
    return rows.map(row => projectNode(row, now));
  }

  /** gh-755: pause, drain or resume a node by id or unique name. Durable and
   *  audited; leaseNodeJob re-reads the state before every new lease. */
  async setNodeOperationalState(ref: string, input: NodeOperationInput): Promise<any> {
    const parsed = nodeOperationSchema.safeParse(input);
    if (!parsed.success) return nodeError(parsed.error.issues[0]?.message ?? 'invalid node operation', 400);
    const { state, actor, reason } = parsed.data;
    return this.nodeTransaction(async s => {
      const node: any = resolveNodeRef((await s.nodeQuery("SELECT * FROM nodes WHERE state<>'revoked' AND (id=? OR name=?)", [ref, ref])) as any[], ref);
      if (node.error) return node;
      const from = nodeOperationalState(node);
      const running = (await s.nodeQuery("SELECT id FROM jobs WHERE type='node' AND target_node_id=? AND status='running'", [node.id])) as any[];
      const result = { node_id: node.id, name: node.name, operational_state: state, from, active_jobs: running.length };
      if (from === state) return { ...result, unchanged: true, reason: node.operational_reason ?? null };
      const at = new Date().toISOString();
      await s.nodeQuery(
        "UPDATE nodes SET operational_state=?,operational_reason=?,operational_actor=?,operational_at=?,state=CASE WHEN ?='running' THEN 'approved' ELSE state END WHERE id=?",
        [state, reason || null, actor, at, state, node.id]);
      await s.nodeAudit(node.id, NODE_OPERATIONAL_AUDIT[state], actor, { from, to: state, reason: reason || null, active_jobs: running.map(j => j.id) });
      return { ...result, reason: reason || null };
    });
  }

  /** gh-755: the operator's one-call view of the fleet and what each node can work on. */
  async fleetStatus(): Promise<FleetStatus> {
    const now = Date.now();
    const provider = resolveCapacityProvider(loadPolicy());
    const snapshot = await this.capacitySnapshot(now);
    const nodes = (await this.nodeQuery(FLEET_NODES_SQL)) as any[];
    const rows: any[] = [];
    for (const n of nodes) rows.push({
      ...n,
      capabilities_json: provider.applyToCapabilities(typeof n.capabilities_json === 'string' ? n.capabilities_json : JSON.stringify(n.capabilities_json ?? {}), snapshot),
      broken: await this.observedBrokenHarnesses(n.id, now),
    });
    return buildFleetStatus({
      now, nodes: rows, dispatch: getDispatchPolicy(), refuseUnmapped: dorRequiresMappedWorkspace(),
      jobs: await this.nodeQuery(FLEET_JOBS_SQL),
      tasks: await this.nodeQuery(FLEET_TASKS_SQL),
      recentFailures: await this.nodeQuery(FLEET_RECENT_FAILURES_SQL),
      recentJobs: await this.nodeQuery(FLEET_LEASE_LOSS_SQL),
    });
  }

  private async agentsOutOfRotation(): Promise<(agentId: string) => boolean> {
    return outOfRotationAgent(await this.nodeQuery("SELECT name,state,operational_state FROM nodes WHERE state<>'revoked'"));
  }

  /** gh-151: replace an approved node's policy (e.g. flip allow_remote_config).
   *  Takes effect for submit + lease immediately; audit records the before/after flags. */
  async setNodePolicy(id: string, policy: NodePolicy, actor: string): Promise<any> {
    const parsed = nodePolicySchema.safeParse(policy);
    if (!parsed.success) return nodeError('invalid node policy', 400);
    return this.nodeTransaction(async (s: any) => {
      const node = (await s.nodeQuery("SELECT policy_json FROM nodes WHERE id=? AND state='approved'", [id]))[0];
      if (!node) return nodeError('node unavailable', 404);
      let before: any = {};
      try { before = typeof node.policy_json === 'string' ? JSON.parse(node.policy_json) : node.policy_json ?? {}; } catch { before = {}; }
      await s.nodeQuery('UPDATE nodes SET policy_json=? WHERE id=?', [JSON.stringify(parsed.data), id]);
      await s.nodeAudit(id, 'policy_updated', actor, { allow_remote_config: { from: before.allow_remote_config === true, to: parsed.data.allow_remote_config }, allow_remote_update: { from: before.allow_remote_update === true, to: parsed.data.allow_remote_update }, allowed_task_types: parsed.data.allowed_task_types });
      return { node_id: id, policy: parsed.data };
    });
  }

  /** gh-279: set (or replace) the fleet desired-build pin. Nodes consume it
   *  on heartbeat; the pin_set audit row is the evidence of who pinned what. */
  async setPinnedBuild(input: { version: string; actor: string; artifact_url?: string; artifact_sha256?: string; artifact_signature?: string }): Promise<any> {
    if (!input?.actor) return nodeError('actor required', 400);
    const { actor, ...pin } = input;
    const parsed = pinnedBuildSchema.safeParse(pin);
    if (!parsed.success) return nodeError('invalid pinned build', 400);
    const set_at = new Date().toISOString();
    return this.nodeTransaction(async (s: any) => {
      const before = (await s.nodeQuery('SELECT version FROM node_build_pin WHERE id=?', [NODE_PIN_ALL]))[0];
      await s.nodeQuery(
        `INSERT INTO node_build_pin(id,version,artifact_url,artifact_sha256,artifact_signature,set_by,set_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET version=excluded.version,artifact_url=excluded.artifact_url,
           artifact_sha256=excluded.artifact_sha256,artifact_signature=excluded.artifact_signature,
           set_by=excluded.set_by,set_at=excluded.set_at`,
        [NODE_PIN_ALL, parsed.data.version, parsed.data.artifact_url ?? null, parsed.data.artifact_sha256 ?? null, parsed.data.artifact_signature ?? null, actor, set_at],
      );
      await s.nodeAudit(NODE_PIN_ALL, 'pin_set', actor, { from_version: before?.version ?? null, ...parsed.data });
      return { ...parsed.data, set_by: actor, set_at };
    });
  }

  /** gh-279: the pin plus per-node convergence. state derives from the
   *  attested daemon_version vs the pin; pin_status is the node's own report. */
  async getPinnedBuild(): Promise<any> {
    const row = (await this.nodeQuery('SELECT * FROM node_build_pin WHERE id=?', [NODE_PIN_ALL]))[0];
    const pin: PinnedBuild | null = row ? {
      version: row.version,
      ...(row.artifact_url ? { artifact_url: row.artifact_url } : {}),
      ...(row.artifact_sha256 ? { artifact_sha256: row.artifact_sha256 } : {}),
      ...(row.artifact_signature ? { artifact_signature: row.artifact_signature } : {}),
      set_by: row.set_by, set_at: row.set_at,
    } : null;
    const nodes = [];
    for (const n of await this.listNodes()) {
      let pin_status: any;
      const raw = (await this.nodeQuery('SELECT capabilities_json FROM nodes WHERE id=?', [n.id]))[0];
      try { pin_status = (typeof raw?.capabilities_json === 'string' ? JSON.parse(raw.capabilities_json) : raw?.capabilities_json ?? {}).pin_status; } catch { pin_status = undefined; }
      const state = !pin ? 'unpinned'
        : !n.daemon_version || n.daemon_version === 'unknown' ? 'unknown'
        : n.daemon_version === pin.version ? 'pinned' : 'off-pin';
      nodes.push({ node_id: n.id, name: n.name, daemon_version: n.daemon_version, build_time: n.build_time, state, ...(pin_status ? { pin_status } : {}) });
    }
    return { pin, nodes };
  }


  /** gh-657: mint a single-node enrollment token. The secret is returned
   *  once and only its hash is stored; the policy is what approval grants. */
  async mintNodeEnrollToken(input: EnrollTokenMintInput, actor: string): Promise<any> {
    const parsed = enrollTokenMintSchema.safeParse(input);
    if (!parsed.success) return nodeError('invalid enrollment token request', 400);
    return this.nodeTransaction(async s => {
      if (!await s.nodeRate('enroll-token-mint', 30)) return nodeError('mint limit reached', 429);
      const live = await s.nodeQuery('SELECT COUNT(*) AS n FROM node_enroll_tokens WHERE revoked_at IS NULL AND enrollment_id IS NULL AND expires_at > ?', [new Date().toISOString()]);
      if (Number(live[0].n) >= 100) return nodeError('too many unused enrollment tokens; revoke some first', 429);
      const id = 'et-' + randomUUID();
      const token = ENROLL_TOKEN_PREFIX + nodeSecret();
      const created_at = new Date().toISOString();
      const expires_at = nodeExpiry(parsed.data.ttl_seconds);
      await s.nodeQuery(`INSERT INTO node_enroll_tokens(id,label,secret_hash,policy_json,created_by,created_at,expires_at)
        VALUES (?,?,?,?,?,?,?)`, [id, parsed.data.label, nodeHash(token), JSON.stringify(parsed.data.policy), actor, created_at, expires_at]);
      await s.nodeAudit(id, 'enroll_token_minted', actor, { label: parsed.data.label, allowed_task_types: parsed.data.policy.allowed_task_types });
      return { id, token, label: parsed.data.label, policy: parsed.data.policy, expires_at };
    });
  }

  async listNodeEnrollTokens(): Promise<any[]> {
    const now = Date.now();
    return (await this.nodeQuery(ENROLL_TOKEN_LIST_SQL)).map((row: any) => projectEnrollToken(row, now));
  }

  /** gh-657: per-node revocation. Spends the token, rejects a pending
   *  enrollment it opened, and revokes the node (all credentials + session)
   *  if it was already approved — one transaction, one audit trail. */
  async revokeNodeEnrollToken(id: string, actor: string): Promise<any> {
    return this.nodeTransaction(async s => {
      const t = (await s.nodeQuery('SELECT * FROM node_enroll_tokens WHERE id=?', [id]))[0];
      if (!t) return nodeError('enrollment token unavailable', 404);
      const now = new Date().toISOString();
      if (!t.revoked_at) await s.nodeQuery('UPDATE node_enroll_tokens SET revoked_at=? WHERE id=?', [now, id]);
      let node_id: string | null = null;
      if (t.enrollment_id) {
        await s.nodeQuery("UPDATE node_enrollments SET status='rejected' WHERE id=? AND status='pending'", [t.enrollment_id]);
        node_id = (await s.nodeQuery('SELECT node_id FROM node_enrollments WHERE id=?', [t.enrollment_id]))[0]?.node_id ?? null;
        if (node_id) {
          await s.nodeQuery("UPDATE nodes SET state='revoked',session_epoch=NULL,session_expires_at=NULL WHERE id=?", [node_id]);
          await s.nodeQuery('UPDATE node_tokens SET revoked_at=? WHERE node_id=? AND revoked_at IS NULL', [now, node_id]);
          await s.nodeAudit(node_id, 'revoked', actor, { enroll_token_id: id });
        }
      }
      await s.nodeAudit(id, 'enroll_token_revoked', actor, { node_id });
      return { id, state: 'revoked', node_id };
    });
  }

  async revokeNode(id: string, actor: string): Promise<any> {
    return this.nodeTransaction(async s => {
      const rows = await s.nodeQuery("UPDATE nodes SET state='revoked',session_epoch=NULL,session_expires_at=NULL WHERE id=? RETURNING id", [id]);
      if (!rows.length) return nodeError('node unavailable', 404);
      await s.nodeQuery('UPDATE node_tokens SET revoked_at=? WHERE node_id=? AND revoked_at IS NULL', [new Date().toISOString(), id]);
      await s.nodeAudit(id, 'revoked', actor);
      return { node_id: id, state: 'revoked' };
    });
  }

  private async activeNodeAuthBackoff(token: string) {
    const row = (await this.nodeQuery('SELECT * FROM node_auth_failures WHERE fingerprint=?', [nodeCredentialFingerprint(token)]))[0];
    const nextRetryAt = row ? Date.parse(row.next_retry_at) : NaN;
    if (!Number.isFinite(nextRetryAt) || nextRetryAt <= Date.now()) return null;
    return { retry_after: Math.max(1, Math.ceil((nextRetryAt - Date.now()) / 1000)) };
  }

  private async recordNodeAuthFailure(token: string) {
    const fingerprint = nodeCredentialFingerprint(token);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const row = (await this.nodeQuery('SELECT * FROM node_auth_failures WHERE fingerprint=?', [fingerprint]))[0];
    const nextRetryAt = row ? Date.parse(row.next_retry_at) : NaN;
    if (Number.isFinite(nextRetryAt) && nextRetryAt > nowMs) {
      return { failures: Number(row.failures), retry_after: Math.max(1, Math.ceil((nextRetryAt - nowMs) / 1000)), suppressed: true };
    }
    const lastSeenAt = row ? Date.parse(row.last_seen_at) : NaN;
    const failures = Number.isFinite(lastSeenAt) && nowMs - lastSeenAt < NODE_AUTH_FAILURE_RESET_MS ? Number(row.failures) + 1 : 1;
    const retryAfter = nodeAuthRetryAfterSeconds(failures);
    const next = new Date(nowMs + retryAfter * 1000).toISOString();
    await this.nodeQuery(`INSERT INTO node_auth_failures(fingerprint,failures,first_seen_at,last_seen_at,next_retry_at) VALUES (?,?,?,?,?)
      ON CONFLICT(fingerprint) DO UPDATE SET failures=excluded.failures,last_seen_at=excluded.last_seen_at,next_retry_at=excluded.next_retry_at`,
      [fingerprint, failures, now, now, next]);
    return { failures, retry_after: retryAfter, suppressed: false };
  }

  private async denyNodeAuth(token: string, sessionId: string | undefined, context: NodeAuthContext | undefined, row: any, reason: string): Promise<NodeError> {
    const backoff = await this.recordNodeAuthFailure(token);
    if (!backoff.suppressed) {
      const fingerprint = nodeCredentialFingerprint(token);
      await this.nodeAudit(row?.node_id ?? `credential:${fingerprint}`, 'authorization_denied', 'node-protocol', {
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
        store_backend: 'postgres',
        remote_addr: context?.remote_addr ?? null,
        user_agent: context?.user_agent ? boundNodeResult(context.user_agent).slice(0, 160) : null,
        presented_node_id: context?.presented_node_id ?? null,
        presented_build_time: context?.presented_build_time ?? null,
      });
    }
    return { ...nodeError(), retry_after: backoff.retry_after };
  }

  async authenticateNode(token: string, sessionId?: string, context?: NodeAuthContext): Promise<NodePrincipal | NodeError> {
    if (!/^uw_node_[a-f0-9]{64}$/.test(token)) {
      await this.nodeAudit('credential', 'authorization_denied', 'node-protocol', {
        reason: 'malformed_credential',
        store_backend: 'postgres',
        remote_addr: context?.remote_addr ?? null,
        user_agent: context?.user_agent ? boundNodeResult(context.user_agent).slice(0, 160) : null,
        presented_node_id: context?.presented_node_id ?? null,
        presented_build_time: context?.presented_build_time ?? null,
      });
      return nodeError();
    }
    const rows = await this.nodeQuery(`SELECT t.id AS token_id,t.node_id,t.expires_at,t.revoked_at,n.name,n.state,n.session_epoch,n.session_expires_at,n.policy_json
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

  async startNodeSession(token: string, context?: NodeAuthContext): Promise<any> {
    const throttled = await this.activeNodeAuthBackoff(token);
    if (throttled) return { ...nodeError(), retry_after: throttled.retry_after };
    return this.nodeTransaction(async s => {
      const principal = await s.authenticateNode(token, undefined, context);
      if ('error' in principal) return principal;
      const session_id = randomUUID();
      const expires_at = nodeExpiry(NODE_SESSION_SECONDS);
      await s.nodeQuery('UPDATE nodes SET session_epoch=?,session_expires_at=? WHERE id=?', [session_id, expires_at, principal.node_id]);
      await s.nodeAudit(principal.node_id, 'session_started');
      return { policy: principal.policy, node_id: principal.node_id, session_id, expires_at, server_time: new Date().toISOString(), heartbeat_seconds: 15, lease_seconds: NODE_LEASE_SECONDS };
    });
  }

  private nodePolicyAllows(policy: NodePolicy, spec: { kind: string; workspace_id?: string; payload?: Record<string, unknown> }, capabilitiesJson?: string, observedAt?: unknown) {
    return nodeSpecAllowed(policy, spec, capabilitiesJson, observedAt);
  }

  async submitNodeTask(args: SubmitNodeTaskArgs) {
    const parsed = nodeSpecSchema.safeParse(args.node_spec);
    if (!parsed.success) return nodeError("invalid node_spec", 400);
    const spec = parsed.data;
    return this.sql.begin(async sql => {
      const s = new PgStore(sql as unknown as postgres.Sql);
      await sql.unsafe(lockTablesSql(['jobs']));
      const targetId = args.target_node_id ?? selectNode(
        (await s.nodeQuery("SELECT id,policy_json,capabilities_json,capabilities_observed_at,last_seen_at FROM nodes WHERE state='approved' AND operational_state='running'"))
          .map((n: any) => ({ ...n, policy_json: typeof n.policy_json === "string" ? n.policy_json : JSON.stringify(n.policy_json), capabilities_json: typeof n.capabilities_json === "string" ? n.capabilities_json : JSON.stringify(n.capabilities_json ?? {}) })) as NodeCandidate[],
        spec,
      );
      let configPush: { config_hash: string; sections: string[] } | undefined;
      if (spec.kind === "configure-node") {
        const checked = checkConfigurePush(spec, args.target_node_id, args.agent_id);
        if ("error" in checked) { await s.nodeAudit(args.target_node_id ?? "node", "config_push_denied", args.agent_id ?? "admin", { reason: checked.error }); return checked; }
        configPush = checked;
      }
      let updatePush: { target: string } | undefined;
      if (spec.kind === "update") {
        const checked = checkUpdatePush(spec, args.target_node_id, args.agent_id);
        if ("error" in checked) { await s.nodeAudit(args.target_node_id ?? "node", "update_denied", args.agent_id ?? "admin", { reason: checked.error }); return checked; }
        updatePush = checked;
      }
      if (!targetId) return nodeError(args.target_node_id ? "node unavailable" : "no capable node", 404);
      const node = (await s.nodeQuery("SELECT * FROM nodes WHERE id=? AND state='approved'", [targetId]))[0];
      if (!node) return nodeError("node unavailable", 404);
      if (!nodeAcceptsWork(node)) return nodeError(`node is ${nodeOperationalState(node)}; resume_node before submitting work`, 409);
      const policy = typeof node.policy_json === "string" ? JSON.parse(node.policy_json) : node.policy_json;
      const capabilities = typeof node.capabilities_json === "string" ? node.capabilities_json : JSON.stringify(node.capabilities_json ?? {});
      if (!s.nodePolicyAllows(policy, spec, capabilities, node.capabilities_observed_at)) return nodeError(spec.kind === "launch-agent" ? "launch requires fresh ready capability and approved policy" : "operation not permitted", 403);
      if (spec.kind === 'launch-agent') {
        // gh-489: observed exhaustion (provider_quota + billing_daily_caps)
        // overlays attested caps for direct submits the same as dispatch.
        const rawCaps = typeof node.capabilities_json === "string" ? node.capabilities_json : JSON.stringify(node.capabilities_json ?? {});
        const inventory = JSON.parse(await s.capacityCapabilities(rawCaps || '{}'));
        const harness = inventory.harnesses?.find((h: any) => h.id === spec.payload.harness);
        if (!args.task_id || !args.agent_id || !spec.workspace_id || spec.payload.workspace_id !== spec.workspace_id ||
            !node.capabilities_observed_at || Date.now() - Date.parse(String(node.capabilities_observed_at)) > 120000 ||
            !harness?.installed || harness.auth_status !== 'ready' || smokeBlocks(harness) || !quotaAllows(harness.quota)) return nodeError('launch requires task, agent and fresh ready harness capability', 403);
        const reserved = (await s.nodeQuery("SELECT * FROM jobs WHERE type='node' AND task_id=? AND agent_id=? AND status IN ('queued','running') AND (dedupe_key LIKE 'launch:%' OR dedupe_key LIKE 'failover:%')", [args.task_id, args.agent_id]))[0];
        if (reserved) return { ...publicNodeJob(reserved), deduped: true };
      }
      if (args.retry_of) {
        const prior = (await s.nodeQuery("SELECT id FROM jobs WHERE id=? AND type='node'", [args.retry_of]))[0];
        if (!prior) return nodeError("retry_of not found", 404);
        if (spec.kind === 'launch-agent' && args.task_id) {
          const priorEvents = (await s.nodeQuery("SELECT status,summary FROM task_ledger WHERE task_id=? ORDER BY created_at DESC LIMIT 20", [args.task_id]) as any[]).reverse();
          if (priorEvents.length) spec.payload.prompt =
            `Prior ledger for ${args.task_id} (continue from it, do not restart): ` +
            priorEvents.map(e => `[${e.status}] ${e.summary}`).join(' | ') +
            '\n\n' + spec.payload.prompt;
        }
      }
      const dedupe = spec.kind === 'launch-agent' ? 'launch:' + nodeHash(args.task_id + ':' + args.agent_id) : args.dedupe_key ?? spec.idempotency_key ?? null;
      if (dedupe) {
        const existing = (await s.nodeQuery(
          "SELECT * FROM jobs WHERE target_node_id=? AND dedupe_key=? AND status IN ('queued','running')",
          [targetId, dedupe],
        ))[0];
        if (existing) return { ...publicNodeJob(existing), deduped: true };
      }
      const id = `job-${randomUUID().slice(0, 8)}`;
      try {
        await s.nodeQuery(
          `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,dedupe_key,retry_of)
           VALUES (?,?,?,'node','',?,?,?,?)`,
          [id, args.task_id ?? null, args.agent_id ?? "admin", targetId, JSON.stringify(spec), dedupe, args.retry_of ?? null],
        );
      } catch (error: any) {
        if (error?.code === "23505") {
          const existing = (await s.nodeQuery(
            "SELECT * FROM jobs WHERE target_node_id=? AND dedupe_key=? AND status IN ('queued','running')",
            [targetId, dedupe],
          ))[0];
          if (existing) return { ...publicNodeJob(existing), deduped: true };
        }
        throw error;
      }
      await s.log("job", id, "submitted", args.agent_id ?? "admin", { type: "node", target_node_id: targetId, kind: spec.kind, retry_of: args.retry_of ?? null });
      if (spec.kind === 'launch-agent') {
        const hId = spec.payload?.harness as string | undefined;
        const caps = getDispatcherPolicy().billing_daily_caps;
        if (hId && (caps[hId] !== undefined || nodeInventoryBillingClass(capabilities, hId) === 'per_request')) await s.billingCharge(hId);
      }
      // gh-151: every config push is audit-logged on the node with the pushed
      // content hash (the version ref); finish records what was applied.
      if (configPush) await s.nodeAudit(targetId, "config_push_submitted", args.agent_id ?? "admin", { job_id: id, pushed_hash: configPush.config_hash, sections: configPush.sections });
      // gh-279: every update request is audit-logged with its resolved target
      // (exact version or 'latest'); finish records what the daemon applied.
      if (updatePush) await s.nodeAudit(targetId, "update_submitted", args.agent_id ?? "admin", { job_id: id, target: updatePush.target });
      return { id, status: "queued", target_node_id: targetId };
    });
  }

  async issueNodeWorker(token: string, sessionId: string, jobId: string, leaseToken: string) {
    return this.nodeTransaction(async s => {
      const principal = await s.authenticateNode(token, sessionId);
      if ('error' in principal) return principal;
      const job = (await s.nodeQuery("SELECT * FROM jobs WHERE id=? AND target_node_id=? AND status='running' AND session_id=? AND lease_token=? AND lease_expires>?", [jobId, principal.node_id, sessionId, leaseToken, new Date().toISOString()]))[0];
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
      await s.nodeQuery('DELETE FROM node_workers WHERE job_id=?', [jobId]);
      await s.nodeQuery('INSERT INTO node_workers(secret_hash,node_id,token_id,session_id,task_id,agent_id,job_id,attempt_id) VALUES (?,?,?,?,?,?,?,?)', [nodeHash(worker), principal.node_id, principal.token_id, sessionId, job.task_id, job.agent_id, jobId, job.attempt_id]);
      await s.log('job', jobId, 'worker_issued', principal.node_id, { attempt_id: job.attempt_id });
      // gh-327: the governing spec ref (issue URL) for node pre_exec/post_exec hooks.
      const specRef = (await s.getTask(job.task_id))?.spec_ref;
      return { token: worker, task_id: job.task_id, agent_id: job.agent_id, job_id: jobId, attempt_id: job.attempt_id, ...(specRef ? { spec_ref: specRef } : {}), ...(env ? { env } : {}) };
    });
  }

  async workerTool(token: string, name: string, args: Record<string, unknown>) {
    if (!/^uw_worker_[a-f0-9]{64}$/.test(token)) return nodeError();
    return this.nodeTransaction(async s => {
      const now = new Date().toISOString();
      const w = (await s.nodeQuery(`SELECT w.* FROM node_workers w
        JOIN jobs j ON j.id=w.job_id AND j.attempt_id=w.attempt_id AND j.session_id=w.session_id
        AND j.task_id=w.task_id AND j.agent_id=w.agent_id AND j.target_node_id=w.node_id AND j.type='node'
        JOIN nodes n ON n.id=w.node_id AND n.session_epoch=w.session_id
        JOIN node_tokens t ON t.id=w.token_id
        WHERE w.secret_hash=? AND j.status='running' AND j.lease_expires>?
        AND n.state IN ('approved','draining') AND n.session_expires_at>?
        AND t.revoked_at IS NULL AND t.expires_at>?`, [nodeHash(token), now, now, now]))[0];
      if (!w) return nodeError();
      const task = await s.getTask(w.task_id);
      // gh-154: scope by task type — groom/triage tasks read board-wide and
      // may update DoR fields on their named subjects; others stay task-scoped.
      const scope = workerScope(task);
      const target = typeof args.task_id === 'string' ? args.task_id : undefined;
      const reviewSubject = task?.type === 'review' && typeof task.review_of === 'string' ? task.review_of : undefined;
      const reviewRead = reviewSubject === target && (name === 'get_task' || name === 'get_evidence' || name === 'list_artifacts');
      if ((args.task_id !== undefined && args.task_id !== w.task_id && !crossTaskAllowed(scope, name) && !reviewRead) || (args.agent_id !== undefined && args.agent_id !== w.agent_id)) return nodeError('worker scope mismatch', 403);
      switch (name) {
        case 'get_task': return target && target !== w.task_id ? (await s.getTask(target) ?? { error: `task ${target} not found` }) : task;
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
            const updated = await s.updateTaskAtomic(w.task_id, patch as Partial<CreateTaskArgs>, w.agent_id);
            if (!updated?.error) await s.log('task', w.task_id, 'worker_self_updated', w.agent_id, { job_id: w.job_id, attempt_id: w.attempt_id, fields: Object.keys(patch), ...(patch.blocked_by ? { blocked_by: patch.blocked_by } : {}) });
            return updated;
          }
          if (scope !== 'groom') return nodeError('worker scope mismatch', 403);
          if (!groomSubjects(task).includes(target)) return nodeError(`task ${target} is not a subject of ${w.task_id}`, 403);
          const { patch, error } = groomPatch(args);
          if (error) return nodeError(error, 403);
          const updated = await s.updateTaskAtomic(target, patch as Partial<CreateTaskArgs>, w.agent_id);
          if (!updated?.error) await s.log('task', target, 'subject_updated', w.agent_id, { groom_task_id: w.task_id, subject_task_id: target, job_id: w.job_id, attempt_id: w.attempt_id, fields: Object.keys(patch) });
          return updated;
        }
        case 'get_evidence': return s.getEvidence(target ?? w.task_id);
        case 'list_artifacts': return s.listArtifacts(target ?? w.task_id);
        case 'claim_task': return s.claimTaskAtomic(w.task_id, w.agent_id, 1800);
        case 'renew_lease': return s.renewLease(w.task_id, w.agent_id);
        case 'release_task': return s.releaseTaskAtomic(w.task_id, w.agent_id, true);
        case 'complete_task': { const { _notify, ...result } = await s.completeTaskAtomic(w.task_id, w.agent_id, true) as any; return result; }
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

  private async nodeRetryDepth(jobId: string, s: PgStore = this): Promise<number> {
    let depth = 0, cur = jobId;
    while (depth < 100) {
      const parent = (await s.nodeQuery("SELECT retry_of FROM jobs WHERE id=?", [cur]))[0]?.retry_of;
      if (!parent) return depth;
      cur = parent; depth++;
    }
    return depth;
  }

  /** gh-192: is this expired job's runner demonstrably alive and still claiming
   *  it? See SqliteStore.nodeJobLiveClaimed — a fresh heartbeat naming this job
   *  means renew was blocked (server stall), not that the runner died. */
  private async nodeJobLiveClaimed(s: PgStore, job: any): Promise<boolean> {
    if (!job.target_node_id || !job.started_at) return false;
    const started = job.started_at instanceof Date ? job.started_at.getTime() : Date.parse(job.started_at);
    if (Date.now() - started > nodeJobGraceMs(job.node_spec)) return false;
    const [node] = await s.nodeQuery("SELECT last_seen_at, active_job_ids FROM nodes WHERE id=?", [job.target_node_id]) as any[];
    if (!node || !node.last_seen_at) return false;
    const seen = node.last_seen_at instanceof Date ? node.last_seen_at.getTime() : Date.parse(node.last_seen_at);
    if (Date.now() - seen > NODE_STALE_MS) return false;
    try { return (JSON.parse(node.active_job_ids || "[]") as string[]).includes(job.id); } catch { return false; }
  }

  /** Lease-extend a live-claimed job instead of failing it. Returns the new
   *  expiry (ISO) when the grace applied. */
  private async graceExtendNodeJob(s: PgStore, job: any, actor: string): Promise<string | undefined> {
    const leaseExpires = new Date(Date.now() + NODE_LEASE_SECONDS * 1000);
    const updated = await s.nodeQuery(
      "UPDATE jobs SET lease_expires=? WHERE id=? AND status='running' RETURNING id",
      [leaseExpires, job.id],
    );
    if (!updated.length) return undefined;
    await s.log("job", job.id, "lease_graced", actor, { attempt_id: job.attempt_id, lease_expires: leaseExpires.toISOString() });
    return leaseExpires.toISOString();
  }

  async sweepExpiredNodeJobs() {
    return this.sql.begin(async sql => {
      const s = new PgStore(sql as unknown as postgres.Sql);
      await sql.unsafe(lockTablesSql(['jobs']));
      const expired = await s.nodeQuery(
        "SELECT * FROM jobs WHERE type='node' AND status='running' AND lease_expires<=now()", []) as any[];
      const retry = getDispatcherPolicy().node_retry;
      const retried: string[] = [];
      const graced: string[] = [];
      for (const job of expired) {
        // A runner still heartbeating this job as active is alive — its renew
        // was blocked, not lost. Extend and let it recover (gh-192).
        if (await s.nodeJobLiveClaimed(s, job)) {
          if (await s.graceExtendNodeJob(s, job, "lease-sweeper")) { graced.push(job.id); continue; }
        }
        let spec: any = {};
        try { spec = typeof job.node_spec === "string" ? JSON.parse(job.node_spec || "{}") : (job.node_spec ?? {}); } catch {}
        const node = job.target_node_id
          ? (await s.nodeQuery("SELECT name, last_seen_at FROM nodes WHERE id=?", [job.target_node_id]))[0]
          : undefined;
        let taskClosed = false;
        let evidenceCount: number | undefined;
        let ledgerLast: { status: string; summary: string; created_at?: string } | null = null;
        if (job.task_id) {
          const taskRow = (await s.nodeQuery("SELECT status FROM tasks WHERE id=?", [job.task_id]))[0];
          taskClosed = taskRow?.status === "done" || taskRow?.status === "cancelled";
          const evRow = (await s.nodeQuery("SELECT COUNT(*) AS c FROM evidence WHERE task_id=?", [job.task_id]))[0];
          evidenceCount = Number(evRow?.c ?? 0);
          const led = (await s.nodeQuery("SELECT status, summary, created_at FROM task_ledger WHERE task_id=? ORDER BY created_at DESC LIMIT 1", [job.task_id]))[0];
          if (led) ledgerLast = { status: String(led.status), summary: String(led.summary ?? ""), created_at: isoTimestamp(led.created_at) ?? undefined };
        }
        let successor: string | undefined;
        if (!taskClosed && shouldRequeueLeaseLost(spec.kind, await s.nodeRetryDepth(job.id), retry)) {
          successor = `job-${randomUUID().slice(0, 8)}`;
        }
        // gh-802: build non-empty lease_lost result naming last heartbeat time
        // and branch state, then close the expired row BEFORE inserting the
        // successor so partial unique indexes release inside this transaction.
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
        await s.nodeQuery(
          `UPDATE jobs SET status='failed', finished_at=now(), outcome_reason=?, result=?, result_metadata=?, lease_expires=NULL WHERE id=?`,
          [reason, boundNodeResult(report.result), JSON.stringify(report.metadata), job.id],
        );
        if (successor) {
          const successorSpec = withLeaseLostResumeSpec(job.node_spec, {
            priorJobId: job.id,
            lastHeartbeatAt: (report.metadata.last_heartbeat_at as string | null) ?? null,
            branch: (report.metadata.branch as any) ?? null,
            pr: (report.metadata.pr as string | null) ?? null,
          });
          await s.nodeQuery(
            `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,dedupe_key,retry_of)
             VALUES (?,?,?,'node','',?,?,?,?)`,
            [successor, job.task_id ?? null, job.agent_id, job.target_node_id, successorSpec, job.dedupe_key ?? null, job.id],
          );
          retried.push(successor);
        }
        await s.log("job", job.id, "failed", "lease-sweeper", {
          reason,
          last_heartbeat_at: report.metadata.last_heartbeat_at ?? null,
          branch: report.metadata.branch ?? null,
          ...(successor ? { successor } : {}),
        });
        await s.dispatchFailStreakCeiling(job, "lease-sweeper", job.id, reason);
      }
      return { expired: expired.map((row: any) => row.id as string), retried, graced };
    });
  }


  /** gh-642: dispatch failure ceiling. Three consecutive failed dispatch jobs
   *  for the same task is a deterministic failure mode, not noise — park the
   *  task blocked with the streak cited instead of burning jobs forever. The
   *  streak is inferred from jobs (no stored counter); environmental outcomes
   *  (quota, hook, lease_lost, closed-parent) don't count toward it. */
  private async dispatchFailStreakCeiling(job: { task_id?: string | null; agent_id?: string | null; dedupe_key?: string | null }, actor: string, lastJobId: string, lastOutcome: string | null) {
    if (!job.task_id || !job.dedupe_key?.startsWith("dispatch:")) return;
    if (isStrikeExemptOutcome(lastOutcome)) return;
    const LIMIT = 3;
    const recent = await this.nodeQuery(
      `SELECT status, outcome_reason FROM jobs WHERE task_id=? AND type='node' AND dedupe_key=? AND status IN ('done','failed')
       ORDER BY finished_at DESC LIMIT ?`, [job.task_id, job.dedupe_key, LIMIT]);
    const streak = recent.length >= LIMIT && (recent as any[]).every(j =>
      j.status === 'failed' && !isStrikeExemptOutcome(j.outcome_reason));
    if (!streak) return;
    const moved = await this.nodeQuery(
      "UPDATE tasks SET status='blocked', updated_at=now() WHERE id=? AND status IN ('open','claimed') RETURNING id",
      [job.task_id]);
    if (!moved.length) return;
    await this.nodeQuery("DELETE FROM claims WHERE task_id=? AND agent_id=?", [job.task_id, job.agent_id]);
    await this.postArtifactAtomic({ task_id: job.task_id, agent_id: actor, kind: "blocked", title: "dispatch-fail-ceiling",
      content: autoBlockContent(LIMIT, lastOutcome, lastJobId) });
    telemetry().event("dispatch.fail_streak", { task_id: job.task_id, job_id: lastJobId, streak: LIMIT, last_outcome: lastOutcome, agent_id: job.agent_id ?? null, actor });
  }

  async sweepClosedTaskJobs() {
    return this.sql.begin(async sql => {
      const s = new PgStore(sql as unknown as postgres.Sql);
      const stale = await s.nodeQuery(
        `SELECT j.id,j.task_id FROM jobs j JOIN tasks t ON t.id=j.task_id
         WHERE j.status='queued' AND t.status IN ('done','cancelled') LIMIT 100`, []) as any[];
      const reaped: string[] = [];
      for (const job of stale) {
        const updated = await s.nodeQuery(
          `UPDATE jobs SET status='failed', finished_at=now(), result=?, outcome_reason='task_closed', lease_expires=NULL
           WHERE id=? AND status='queued' RETURNING id`,
          [`reaped: parent task ${job.task_id} is closed`, job.id],
        ) as any[];
        if (!updated.length) continue;
        reaped.push(job.id);
        await s.log("job", job.id, "failed", "job-sweeper", { reason: "task_closed", task_id: job.task_id });
      }
      return { reaped };
    });
  }

  /** gh-796: re-probe auto-blocks. Transient causes reopen once cleared;
   *  needs-human, spec-gap, and work failures stay parked. */
  async sweepTransientBlocks(nowMs = Date.now()): Promise<TransientReprobeResult> {
    const result = await runTransientReprobe(
      (sql, params = []) => this.nodeQuery(sql, params),
      {
        reopen: (id, reason) => this.reopenTask(id, TRANSIENT_REPROBE_ACTOR, reason),
        logHold: (id, data) => this.log("task", id, "transient_reprobe", TRANSIENT_REPROBE_ACTOR, data),
      },
      nowMs,
    );
    for (const row of result.reopened) {
      telemetry().event("dispatch.transient_reopened", { task_id: row.task_id, cause: row.cause });
    }
    return result;
  }

  private async leaseNodeJob(token: string, sessionId: string, exclude: string[] = [], seededDispatchMeta?: PullThroughMatch): Promise<any> {
    const lastSweep = this.lastJobSweep ?? 0;
    if (Date.now() - lastSweep >= 1000) { this.lastJobSweep = Date.now(); await this.sweepExpiredNodeJobs(); }
    const principal = await this.authenticateNode(token, sessionId);
    if ("error" in principal) return principal;

    const maxConcurrencyOf = (node: any) => {
      // gh-755: paused/draining nodes have no capacity for new leases or
      // matches. Held jobs are redelivered, renewed and finished as usual.
      if (!nodeAcceptsWork(node)) return 0;
      let maxConcurrency = 1;
      try {
        const capsJson = typeof node.capabilities_json === "string" ? JSON.parse(node.capabilities_json) : (node.capabilities_json ?? {});
        const advertised = Number(capsJson.max_concurrency);
        if (Number.isFinite(advertised)) maxConcurrency = Math.max(1, Math.min(8, Math.floor(advertised)));
      } catch { /* default 1 */ }
      return maxConcurrency;
    };

    // gh-417: pull-through matching is read-heavy on network Postgres. Run it
    // outside the lease transaction/node row lock so it cannot block heartbeats
    // or capability writes; the transaction below rechecks everything before leasing.
    let dispatchMeta: PullThroughMatch | undefined = seededDispatchMeta;
    const throttleMs = Number(process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS ?? NODE_DISPATCH_THROTTLE_MS);
    const lastMatch = this.lastDispatchAttempt.get(principal.node_id) ?? 0;
    const lastPreflight = this.lastDispatchPreflight.get(principal.node_id) ?? 0;
    if (!dispatchMeta?.selection && Date.now() - lastMatch >= throttleMs && Date.now() - lastPreflight >= throttleMs && !this.dispatchInFlight.has(principal.node_id)) {
      this.lastDispatchPreflight.set(principal.node_id, Date.now());
      const preNode = (await this.nodeQuery("SELECT name, policy_json, capabilities_json, capabilities_observed_at, state, operational_state FROM nodes WHERE id=?", [principal.node_id]))[0];
      if (preNode && (preNode.state === "approved" || preNode.state === "draining")) {
        const preRunning = (await this.nodeQuery(
          "SELECT id, session_id FROM jobs WHERE type='node' AND target_node_id=? AND status='running' AND lease_expires>now()",
          [principal.node_id],
        )) as any[];
        const preHeld = preRunning.find((j: any) => j.session_id === sessionId && !exclude.includes(j.id));
        const preQueued = preRunning.length < maxConcurrencyOf(preNode)
          ? (await this.nodeQuery("SELECT id FROM jobs WHERE type='node' AND target_node_id=? AND status='queued' ORDER BY created_at,id LIMIT 1", [principal.node_id]))[0]
          : undefined;
        // Recheck after the awaits: overlapping poll slots must not both enter
        // a full match because both read the pre-cooldown timestamp.
        const currentLastMatch = this.lastDispatchAttempt.get(principal.node_id) ?? 0;
        if (!preHeld && !preQueued && preRunning.length < maxConcurrencyOf(preNode) && Date.now() - currentLastMatch >= throttleMs && !this.dispatchInFlight.has(principal.node_id)) {
          this.dispatchInFlight.add(principal.node_id);
          try {
            this.lastDispatchAttempt.set(principal.node_id, Date.now());
            dispatchMeta = await this.matchForNode(principal.node_id, preNode);
          } finally {
            this.dispatchInFlight.delete(principal.node_id);
          }
        }
      }
    }

    const lastPollWrite = this.lastPollWrite.get(principal.node_id) ?? 0;
    let pollTimestampSkipped = false;
    if (Date.now() - lastPollWrite >= 1000) {
      const refreshed: any = await this.nodeQuery(
        `WITH locked_node AS (
           SELECT id FROM nodes WHERE id=? FOR NO KEY UPDATE SKIP LOCKED
         )
         UPDATE nodes n SET last_seen_at=now(), last_poll_at=now()
         FROM locked_node l WHERE n.id=l.id`,
        [principal.node_id],
      );
      if (Number(refreshed?.count ?? 0) > 0) this.lastPollWrite.set(principal.node_id, Date.now());
      else pollTimestampSkipped = true;
    }

    let lockedFreeCapacity = false;
    let lockedNode: any;
    const leaseResult: any = await this.sql.begin(async sql => {
      const s = new PgStore(sql as unknown as postgres.Sql);
      const nodeFields = "SELECT name, policy_json, capabilities_json, capabilities_observed_at, state, operational_state, session_epoch, session_expires_at FROM nodes WHERE id=?";
      const validNode = (node: any) => {
        if (!node || (node.state !== "approved" && node.state !== "draining")) return false;
        const sessionExpires = node.session_expires_at ? Date.parse(String(node.session_expires_at)) : NaN;
        return node.session_epoch === sessionId && Number.isFinite(sessionExpires) && sessionExpires > Date.now();
      };

      // gh-417: empty polls are the common case. Probe without the node row
      // lock first; take the gh-251 authoritative lock only when this poll may
      // actually redeliver, lease, or form work. The locked recheck below is
      // still the only path that mutates/leases a job.
      let node = (await s.nodeQuery(nodeFields, [principal.node_id]))[0];
      let nodeLocked = false;
      if (!validNode(node)) {
        const sameSessionExpired = node && (node.state === "approved" || node.state === "draining") && node.session_epoch === sessionId;
        if (!sameSessionExpired) return nodeError();
        // A heartbeat may be extending this sliding session concurrently. Do
        // not turn a stale unlocked expiry read into a session-ending 401;
        // confirm expiry against the authoritative locked row first.
        node = (await s.nodeQuery(nodeFields + " FOR UPDATE", [principal.node_id]))[0];
        if (!validNode(node)) return nodeError();
        nodeLocked = true;
      }
      let running: any[] = [];
      let maxConcurrency = maxConcurrencyOf(node);
      if (!nodeLocked) {
        // Probe running capacity and queued availability in one statement so a
        // concurrent lease cannot move a job between two separate probe reads.
        const probeRows = (await s.nodeQuery(
          `WITH active AS (
             SELECT id, session_id, status FROM jobs WHERE type='node' AND target_node_id=?
               AND status='running' AND lease_expires>now()
           ), next_queued AS (
             SELECT id, session_id, status FROM jobs WHERE type='node' AND target_node_id=?
               AND status='queued' ORDER BY created_at,id LIMIT 1
           )
           SELECT id, session_id, status FROM active
           UNION ALL SELECT id, session_id, status FROM next_queued`,
          [principal.node_id, principal.node_id],
        )) as any[];
        running = probeRows.filter((j: any) => j.status === "running");
        const probeHeld = running.find((j: any) => j.session_id === sessionId && !exclude.includes(j.id));
        const probeQueued = !probeHeld && running.length < maxConcurrency
          ? probeRows.find((j: any) => j.status === "queued")
          : undefined;
        if (!probeHeld && !probeQueued && !(running.length < maxConcurrency && dispatchMeta?.selection)) {
          lockedFreeCapacity = running.length < maxConcurrency;
          lockedNode = node;
          if (dispatchMeta) {
            telemetry().event("node.poll", { node_id: principal.node_id, outcome: pollOutcome(dispatchMeta), ...matchAttrs(dispatchMeta) });
            return { empty: true, status_code: 204, match: dispatchMeta };
          }
          return { empty: true, status_code: 204 };
        }

        // gh-251: capacity mutation is serialized by the node row lock. Re-read
        // node/session/capacity and candidate rows after taking it; the unlocked
        // probe above only decides whether this transaction has potential work.
        node = (await s.nodeQuery(nodeFields + " FOR UPDATE", [principal.node_id]))[0];
        if (!validNode(node)) return nodeError();
      }
      if (pollTimestampSkipped) {
        await s.nodeQuery("UPDATE nodes SET last_seen_at=now(), last_poll_at=now() WHERE id=?", [principal.node_id]);
        this.lastPollWrite.set(principal.node_id, Date.now());
      }
      running = (await s.nodeQuery(
        "SELECT * FROM jobs WHERE type='node' AND target_node_id=? AND status='running' AND lease_expires>now() FOR UPDATE",
        [principal.node_id],
      )) as any[];
      maxConcurrency = maxConcurrencyOf(node);
      const held = running.find((j: any) => j.session_id === sessionId && !exclude.includes(j.id));
      // gh-250: re-deliver the held job before leasing new work (see SqliteStore).
      if (held) return publicNodeJob(held);
      const queuedSql =
        "SELECT * FROM jobs WHERE type='node' AND target_node_id=? AND status='queued' ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED";
      let queued = running.length < maxConcurrency ? (await s.nodeQuery(queuedSql, [principal.node_id]))[0] : undefined;
      if (!queued && running.length < maxConcurrency && dispatchMeta?.selection) {
        const inserted = await s.insertMatchedDispatch(principal.node_id, node, dispatchMeta.selection);
        if (inserted) {
          dispatchMeta.formed = true;
          queued = (await s.nodeQuery(queuedSql, [principal.node_id]))[0];
        } else dispatchMeta.formed = false;
      }
      if (!queued) {
        lockedFreeCapacity = running.length < maxConcurrency;
        lockedNode = node;
        if (dispatchMeta) {
          telemetry().event("node.poll", { node_id: principal.node_id, outcome: pollOutcome(dispatchMeta), ...matchAttrs(dispatchMeta) });
          return { empty: true, status_code: 204, match: dispatchMeta };
        }
        return { empty: true, status_code: 204 };
      }
      let spec: any = queued.node_spec;
      if (typeof spec === "string") { try { spec = JSON.parse(spec); } catch { spec = {}; } }
      const policy = typeof node.policy_json === "string" ? JSON.parse(node.policy_json) : node.policy_json;
      const capabilities = typeof node.capabilities_json === "string" ? node.capabilities_json : JSON.stringify(node.capabilities_json ?? {});
      if (!s.nodePolicyAllows(policy, spec, capabilities, node.capabilities_observed_at)) {
        await s.nodeQuery(
          "UPDATE jobs SET status='failed', finished_at=now(), outcome_reason='policy_denied', lease_expires=NULL WHERE id=? AND status='queued'",
          [queued.id],
        );
        await s.log("job", queued.id, "failed", principal.node_id, { reason: "policy_denied" });
        await s.dispatchFailStreakCeiling(queued, principal.node_id, queued.id, "policy_denied");
        return { empty: true, status_code: 204 };
      }
      const attempt_id = randomUUID();
      const lease_token = randomUUID();
      const lease_expires = nodeExpiry(NODE_LEASE_SECONDS);
      const updated = await s.nodeQuery(
        `UPDATE jobs SET status='running', started_at=now(), finished_at=NULL, result='',
         runner_id=?, lease_token=?, lease_expires=?, attempt_id=?, session_id=?
         WHERE id=? AND status='queued' RETURNING *`,
        [principal.node_id, lease_token, lease_expires, attempt_id, sessionId, queued.id],
      );
      if (!updated[0]) return { empty: true, status_code: 204 };
      await s.log("job", queued.id, "started", principal.node_id, { attempt_id, lease_expires });
      return publicNodeJob(updated[0]);
    });
    if (dispatchMeta?.formed && dispatchMeta.selection) {
      telemetry().event("dispatch.formed", {
        node_id: principal.node_id, job_id: dispatchMeta.selection.id, task_id: dispatchMeta.selection.task.id,
        harness: dispatchMeta.selection.match.harness, tier: dispatchMeta.selection.match.tier,
        model: dispatchMeta.selection.match.model ?? null, workspace: dispatchMeta.selection.match.workspace,
      });
    }
    // A preflight can legitimately see the node busy, then the short locked
    // transaction can observe a just-finished job. Do not wait a full dispatch
    // cooldown in that case: match once here, outside the released lock, then
    // re-enter the authoritative lease path with the selection.
    const currentLastMatch = this.lastDispatchAttempt.get(principal.node_id) ?? 0;
    if (!seededDispatchMeta && leaseResult?.empty && lockedFreeCapacity && lockedNode && !dispatchMeta &&
        Date.now() - currentLastMatch >= throttleMs && !this.dispatchInFlight.has(principal.node_id)) {
      this.dispatchInFlight.add(principal.node_id);
      let retryMeta: PullThroughMatch | undefined;
      try {
        this.lastDispatchAttempt.set(principal.node_id, Date.now());
        retryMeta = await this.matchForNode(principal.node_id, lockedNode);
      } finally {
        this.dispatchInFlight.delete(principal.node_id);
      }
      if (retryMeta?.selection) return this.leaseNodeJob(token, sessionId, exclude, retryMeta);
      if (leaseResult && typeof leaseResult === "object") return { ...leaseResult, match: retryMeta };
    }
    return leaseResult;
  }

  /** gh-126 pull-through dispatch — pg twin of SqliteStore.dispatchToNode.
   *  Postgres `?` placeholders translate to $n in nodeQuery. */
  private async matchForNode(nodeId: string, node: any): Promise<PullThroughMatch> {
    const span = telemetry().span("dispatch.match", { node_id: nodeId, node: node.name ?? nodeId });
    const meta: DispatchMeta & { formed: boolean } = { formed: false, eligible: 0, considered: 0, skipped: {} };
    const dispatch = getDispatchPolicy();
    if (!dispatch.enabled) { meta.disabled = true; span.end(); return meta; }
    const routing = getModelRouting();
    // Agent ids this node can execute as: harness@node for every attested
    // ready harness. Tasks claimed to one of these stay dispatchable to this
    // node — mailbox assignment to a fleet agent otherwise parks work forever.
    const myAgents = new Set<string>();
    const capsForAgents = typeof node.capabilities_json === "string" ? node.capabilities_json : JSON.stringify(node.capabilities_json ?? {});
    try {
      for (const h of (JSON.parse(capsForAgents).harnesses ?? []) as any[])
        if (h.installed && h.auth_status === "ready" && !smokeBlocks(h)) myAgents.add(`${h.id}@${node.name ?? nodeId}`);
    } catch { /* capabilities unreadable — matcher decides harness anyway */ }
    // gh-256 WIP gate: above review_wip_limit in_review tasks, only review
    // work may dispatch — feature dispatch pauses until the lane drains.
    const inReview = dispatch.review_wip_limit > 0
      ? Number(((await this.nodeQuery("SELECT COUNT(*) c FROM tasks WHERE status='in_review'")) as any[])[0]?.c ?? 0)
      : 0;
    const wipGate = dispatch.review_wip_limit > 0 && inReview > dispatch.review_wip_limit;
    const eligibleSql = `tasks.estimate<>'' AND tasks.ac_ids<>'[]' AND (
         tasks.status='open'${myAgents.size
           ? ` OR (tasks.status='claimed' AND tasks.id IN (SELECT task_id FROM claims WHERE agent_id IN (${[...myAgents].map(() => "?").join(",")})))`
           : ""})`;
    // gh-717: dep-blocked tasks are excluded in SQL; count them so the match
    // metadata still explains starvation (skipped.blocked_deps).
    const depBlocked = Number(((await this.nodeQuery(
      `SELECT COUNT(*) c FROM tasks WHERE ${eligibleSql} AND NOT ${DISPATCH_DEPS_SATISFIED_SQL}`, [...myAgents],
    )) as any[])[0]?.c ?? 0);
    const pausedRepos = new Set((await this.listAutonomyStates()).filter((state) => state.paused && state.scope !== "fleet").map((state) => state.scope));
    // Paused-repo and unmapped-repo tasks are excluded while filling the
    // candidate pool, not after it: otherwise enough of either can occupy
    // every ranked slot and starve runnable tasks. When either filter is on,
    // scan the ordered eligible set before applying the pool bound in memory.
    const refuseUnmapped = dorRequiresMappedWorkspace();
    const scanAll = pausedRepos.size > 0 || refuseUnmapped;
    const rows = (await this.nodeQuery(
      `SELECT tasks.id,tasks.title,tasks.type,tasks.estimate,tasks.ac_ids,tasks.spec_ref,tasks.review_kind,tasks.priority,tasks.updated_at,tasks.cluster,subj.spec_ref AS subject_spec_ref FROM tasks
       LEFT JOIN tasks subj ON subj.id=tasks.review_of
       WHERE ${eligibleSql} AND ${DISPATCH_DEPS_SATISFIED_SQL}
       ORDER BY tasks.priority ASC, tasks.updated_at ASC, tasks.id ASC${scanAll ? "" : ` LIMIT ${DISPATCH_CANDIDATE_POOL}`}`,
      [...myAgents],
    )) as DispatchTask[];
    const { pool, repoPaused: repoPausedCount, unmapped: unmappedCount } = fillDispatchPool(rows, {
      pausedRepos, workspaces: dispatch.workspaces, refuseUnmapped, limit: DISPATCH_CANDIDATE_POOL,
    });
    // gh-175: rank by fan-out (unfinished dependents), priority, age, review boost.
    const edges = (await this.nodeQuery(
      "SELECT d.task_id, d.blocker_id FROM task_dependencies d JOIN tasks t ON t.id=d.task_id WHERE t.status<>'done'", [],
    )) as DependencyEdge[];
    const ranked = rankDispatchCandidates(pool, edges, dispatch.scoring);
    const candidates = ranked.slice(0, DISPATCH_CANDIDATE_WINDOW);
    meta.eligible = candidates.length;
    const skip = (r: SkipReason) => { meta.skipped[r] = (meta.skipped[r] ?? 0) + 1; };
    if (repoPausedCount > 0) meta.skipped.repo_paused = repoPausedCount;
    if (unmappedCount > 0) meta.skipped.no_workspace = unmappedCount;
    if (depBlocked > 0) meta.skipped.blocked_deps = depBlocked;
    if (autonomyPaused(await this.getAutonomyState("fleet"))) {
      if (candidates.length) meta.skipped.autonomy_paused = candidates.length;
      span.end("ok", undefined, matchAttrs(meta));
      return meta;
    }
    const policy = typeof node.policy_json === "string" ? JSON.parse(node.policy_json || "{}") : node.policy_json;
    let capsJson = await this.capacityCapabilities(
      typeof node.capabilities_json === "string" ? node.capabilities_json : JSON.stringify(node.capabilities_json ?? {}),
    );
    capsJson = mergeObservedQuota(capsJson, await this.observedBrokenHarnesses(nodeId));
    const now = new Date().toISOString();
    // gh-566: all-down seat pools with a return ETA park tasks on the
    // earliest return — the same deferral seam gh-490 uses for quota resets.
    const seatEtas = await this.seatReturnEtas(Date.parse(now));
    const rd = dispatch.reset_deferral;
    const avoid = new Set(
      ((await this.nodeQuery(
        "SELECT agent_id FROM jobs WHERE type='node' AND target_node_id=? AND substr(dedupe_key,1,9)='dispatch:' AND status='failed' AND substr(COALESCE(outcome_reason,''),1,5) <> 'hook_' AND substr(COALESCE(outcome_reason,''),1,10) <> 'lease_lost' AND finished_at > now() - interval '15 minutes'",
        [nodeId],
      )) as Array<{ agent_id: string }>).map(r => r.agent_id.split("@")[0]),
    );
    // gh-800: open signature breakers and fresh nodes, read once per poll.
    const signatureBoard = await this.loadSignatureBoard();
    // gh-669: live jobs per lane, read once per poll (one job forms per poll).
    const laneInflight = Object.keys(dispatch.lanes).length ? inflightMap((await this.nodeQuery(LANE_INFLIGHT_SQL, [])) as any[]) : new Map<string, number>();
    for (const task of candidates) {
      meta.considered++;
      const claim = ((await this.nodeQuery("SELECT agent_id FROM claims WHERE task_id=? AND lease_expires>? LIMIT 1", [task.id, now])) as any[])[0];
      if (claim && !myAgents.has(claim.agent_id)) { skip("claimed"); continue; }
      if (wipGate && task.type !== "review") { skip("wip_gate"); continue; }
      // Review tasks depend on their subject to prevent reviewing unfinished
      // work — 'in_review' IS the delivered-awaiting-review state, so it
      // satisfies the dep. Otherwise review ↔ subject deadlock (gh-179).
      const depSatisfied = task.type === "review" ? "('done','in_review')" : "('done')";
      if ((await this.nodeQuery(`SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocker_id WHERE d.task_id=? AND b.status NOT IN ${depSatisfied} LIMIT 1`, [task.id]))[0]) { skip("blocked_deps"); continue; }
      if ((await this.nodeQuery("SELECT 1 FROM jobs WHERE task_id=? AND status IN ('queued','running') LIMIT 1", [task.id]))[0]) { skip("live_job"); continue; }
      // gh-669: lane cap — a cluster at dispatch.lanes.<c>.max_inflight live
      // jobs holds its siblings back; other clusters and unclustered work pass.
      if (laneAtCap(task.cluster, dispatch.lanes, laneInflight)) { skip("lane_cap"); continue; }
      if ((await this.nodeQuery("SELECT 1 FROM jobs WHERE type='node' AND task_id=? AND dedupe_key=? AND status IN ('failed','done') AND finished_at > now() - interval '5 minutes' LIMIT 1", [task.id, `dispatch:${task.id}`]))[0]) { skip("recent_failure"); continue; }
      // gh-490: parked until a constrained seat's reset passes — a timed
      // deferral, not a drop. Expired rows clear and the task dispatches.
      const parked = (await this.nodeQuery("SELECT defer_until, harness, reason FROM dispatch_deferrals WHERE task_id=?", [task.id]))[0] as { defer_until: string; harness: string; reason: string } | undefined;
      // gh-800 signature deferrals are re-checked below — a smoke pass or a
      // new harness/node clears them instead of waiting out the window.
      if (parked && !String(parked.reason ?? "").startsWith("error_signature:")) {
        // gh-566: seat-return deferrals re-evaluate against the live gate —
        // a seat that reports back early releases its parked work now, and a
        // revised estimate shifts the wake-up to the new ETA.
        if (parked.reason?.startsWith("seat_return:")) {
          const eta = seatEtas.get(parked.harness);
          const gateOpen = launchableHarnesses(capsJson, [parked.harness], Date.parse(now)).includes(parked.harness);
          if (gateOpen || !eta || Date.parse(eta) <= Date.parse(now)) {
            await this.nodeQuery("DELETE FROM dispatch_deferrals WHERE task_id=?", [task.id]);
            await this.log("task", task.id, "deferral_expired", "dispatch", { defer_until: String(parked.defer_until), reason: parked.reason });
          } else {
            if (Date.parse(eta) !== Date.parse(String(parked.defer_until))) {
              await this.nodeQuery("UPDATE dispatch_deferrals SET defer_until=?, reason=? WHERE task_id=?", [eta, `seat_return:${parked.harness} returns ${eta}`, task.id]);
              await this.log("task", task.id, "deferral_revised", "dispatch", { harness: parked.harness, from: String(parked.defer_until), to: eta });
            }
            skip("deferred_seat_return"); continue;
          }
        } else if (Date.parse(String(parked.defer_until)) > Date.parse(now)) { skip("deferred_reset"); continue; }
        else {
          await this.nodeQuery("DELETE FROM dispatch_deferrals WHERE task_id=?", [task.id]);
          await this.log("task", task.id, "deferral_expired", "dispatch", { defer_until: String(parked.defer_until) });
        }
      }
      // A task claimed to one of this node's agents must be matched AS that
      // exact agent — constrain the search to its harness (see store.ts).
      const matchDispatch = claim
        ? { ...dispatch, harness_order: [claim.agent_id.split("@")[0]], free_fallback: [] }
        : dispatch;
      // gh-800: skip a tripped (node, harness) pair, and refuse to retry a
      // task on the same node+harness+seat. No alternative → defer, named.
      const nowMs = Date.parse(now);
      const launchable = launchableHarnesses(capsJson, matchDispatch.harness_order, nowMs, matchDispatch.free_fallback);
      const plan = await this.planForTask(nodeId, task.id, launchable, avoid, signatureBoard, nowMs, !claim);
      const taskAvoid = new Set(avoid);
      for (const h of plan.avoid) taskAvoid.add(h);
      if (plan.defer) {
        if (parked?.reason !== plan.defer.reason) {
          await this.nodeQuery(
            `INSERT INTO dispatch_deferrals(task_id,harness,defer_until,reason,created_at) VALUES (?,?,?,?,?)
             ON CONFLICT(task_id) DO UPDATE SET harness=excluded.harness, defer_until=excluded.defer_until, reason=excluded.reason`,
            [task.id, plan.defer.harness, signatureDeferUntil(nowMs), plan.defer.reason, now],
          );
          await this.log("task", task.id, "dispatch_decision", "dispatch", {
            decision: "defer", reason: plan.defer.reason, harness: plan.defer.harness, node_id: nodeId,
          });
          await this.log("task", task.id, "deferred_signature", "dispatch", { harness: plan.defer.harness, reason: plan.defer.reason });
        }
        skip("error_signature");
        continue;
      }
      if (parked?.reason?.startsWith("error_signature:")) {
        await this.nodeQuery("DELETE FROM dispatch_deferrals WHERE task_id=?", [task.id]);
        await this.log("task", task.id, "deferral_expired", "dispatch", { defer_until: String(parked.defer_until), reason: parked.reason });
      }
      const result = matchTaskToNode(task, {
        name: node.name ?? nodeId,
        policy,
        capabilitiesJson: capsJson,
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
          const rawCaps = typeof node.capabilities_json === "string" ? node.capabilities_json : JSON.stringify(node.capabilities_json ?? {});
          const openCaps = reopenSeatGates(capsJson, rawCaps, new Set(seatEtas.keys()));
          const hypo = matchTaskToNode(task, {
            name: node.name ?? nodeId, policy,
            capabilitiesJson: openCaps, capabilitiesObservedAt: node.capabilities_observed_at,
          }, matchDispatch, routing, Date.parse(now), taskAvoid);
          const eta = "match" in hypo ? seatEtas.get(hypo.match.harness) : undefined;
          if (eta && "match" in hypo) {
            await this.nodeQuery(
              `INSERT INTO dispatch_deferrals(task_id,harness,defer_until,reason,created_at) VALUES (?,?,?,?,?)
               ON CONFLICT(task_id) DO UPDATE SET defer_until=excluded.defer_until, reason=excluded.reason`,
              [task.id, hypo.match.harness, eta, `seat_return:${hypo.match.harness} returns ${eta}`, now],
            );
            await this.log("task", task.id, "deferred_seat_return", "dispatch", { harness: hypo.match.harness, defer_until: eta });
            skip("deferred_seat_return"); continue;
          }
        }
        skip(result.skip); continue;
      }
      const m = result.match;
      // A task claimed to one of this node's agents must run AS that agent —
      // the worker's claim_task only renews its own claim.
      if (claim && m.agent_id !== claim.agent_id) { skip("claimed"); continue; }
      // gh-490: a deferrable task routed to a near-spent seat whose window
      // resets soon gets parked until just-after reset.
      const rdThreshold = rd?.threshold ?? 0;
      if (rdThreshold > 0 && (task.priority ?? 0) >= (rd?.urgent_below_priority ?? 2)) {
        const win = pickResetDeferral(
          await this.nodeQuery("SELECT percent_used, reset_at FROM seat_quota_windows WHERE provider=?", [m.harness]) as { percent_used: number | null; reset_at: string | null }[],
          rdThreshold, (rd?.horizon_minutes ?? 360) * 60_000, Date.parse(now));
        if (win) {
          await this.nodeQuery(
            `INSERT INTO dispatch_deferrals(task_id,harness,defer_until,reason,created_at) VALUES (?,?,?,?,?)
             ON CONFLICT(task_id) DO UPDATE SET defer_until=excluded.defer_until, reason=excluded.reason`,
            [task.id, m.harness, win.reset_at, `${m.harness} at ${win.percent_used}% used`, now],
          );
          await this.log("task", task.id, "deferred_reset", "dispatch", { harness: m.harness, defer_until: win.reset_at, percent_used: win.percent_used });
          skip("deferred_reset"); continue;
        }
      }
      const id = `job-${randomUUID().slice(0, 8)}`;
      const rubric = getRubric(repoFromSpecRef(task.spec_ref));
      const resumeRow = (await this.nodeQuery(
        `SELECT content FROM artifacts
         WHERE task_id=? AND kind='note' AND agent_id='underwright' AND title LIKE ?
           AND created_at >= COALESCE((SELECT MAX(finished_at) FROM jobs WHERE task_id=? AND status IN ('done','failed')), '1970-01-01T00:00:00Z'::timestamptz)
         ORDER BY created_at DESC, id DESC LIMIT 1`,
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
      // A selected candidate is not a formed job until the locked insertion
      // commits. Report selection here; lease marks meta.formed after insert.
      span.end("ok", undefined, { ...matchAttrs(meta), selected: true, task_id: task.id, harness: m.harness, tier: m.tier, model: m.model ?? null, candidate_job_id: id });
      return { ...meta, selection: { id, task, match: m, spec } };
    }
    span.end("ok", undefined, matchAttrs(meta));
    return meta;
  }

  /** Validate a pull-through match against fresh locked node state, then commit
   *  job + audit/outbox in the caller's short lease transaction. The expensive
   *  candidate search happened outside the transaction; only this bounded
   *  revalidation/insertion runs under the node row lock. */
  private async insertMatchedDispatch(nodeId: string, node: any, selection: PullThroughSelection): Promise<boolean> {
    const now = new Date().toISOString();
    const taskRow = (await this.nodeQuery("SELECT status, type, estimate, ac_ids, spec_ref, review_kind FROM tasks WHERE id=?", [selection.task.id]))[0];
    if (!taskRow || (taskRow.status !== "open" && taskRow.status !== "claimed")) return false;
    if (autonomyPaused(await this.getAutonomyState("fleet"))) return false;
    const selectedRepo = repoFromSpecRef(selection.task.spec_ref) ?? repoFromSpecRef(selection.task.subject_spec_ref);
    if (selectedRepo && autonomyPaused(await this.getAutonomyState(selectedRepo))) return false;
    const jsonInputEqual = (a: unknown, b: unknown) => {
      const normalize = (value: unknown) => {
        if (typeof value === "string") {
          try { return JSON.parse(value); } catch { return value; }
        }
        return value ?? null;
      };
      return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
    };
    for (const key of ["type", "estimate", "ac_ids", "spec_ref", "review_kind"] as const) {
      const same = key === "ac_ids" ? jsonInputEqual(taskRow[key], selection.task[key]) : (taskRow[key] ?? null) === (selection.task[key] ?? null);
      if (!same) return false;
    }

    const claim = ((await this.nodeQuery("SELECT agent_id FROM claims WHERE task_id=? AND lease_expires>? LIMIT 1", [selection.task.id, now])) as any[])[0];
    if (claim && claim.agent_id !== selection.match.agent_id) return false;

    const depSatisfied = taskRow.type === "review" ? "('done','in_review')" : "('done')";
    if ((await this.nodeQuery(`SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocker_id WHERE d.task_id=? AND b.status NOT IN ${depSatisfied} LIMIT 1`, [selection.task.id]))[0]) return false;
    if ((await this.nodeQuery("SELECT 1 FROM jobs WHERE task_id=? AND status IN ('queued','running') LIMIT 1", [selection.task.id]))[0]) return false;
    if ((await this.nodeQuery("SELECT 1 FROM jobs WHERE type='node' AND task_id=? AND dedupe_key=? AND status IN ('failed','done') AND finished_at > now() - interval '5 minutes' LIMIT 1", [selection.task.id, `dispatch:${selection.task.id}`]))[0]) return false;

    // Re-run the one-candidate placement against the locked node row and fresh
    // observed quota/health. This is bounded constant work, unlike the candidate search.
    const dispatch = getDispatchPolicy();
    if (!dispatch.enabled) return false;
    if (dispatch.review_wip_limit > 0 && taskRow.type !== "review") {
      const inReview = Number(((await this.nodeQuery("SELECT COUNT(*) c FROM tasks WHERE status='in_review'")) as any[])[0]?.c ?? 0);
      if (inReview > dispatch.review_wip_limit) return false;
    }
    const routing = getModelRouting();
    let capsJson = await this.capacityCapabilities(
      typeof node.capabilities_json === "string" ? node.capabilities_json : JSON.stringify(node.capabilities_json ?? {}),
    );
    capsJson = mergeObservedQuota(capsJson, await this.observedBrokenHarnesses(nodeId));
    const policy = typeof node.policy_json === "string" ? JSON.parse(node.policy_json || "{}") : node.policy_json;
    const matchDispatch = claim
      ? { ...dispatch, harness_order: [claim.agent_id.split("@")[0]], free_fallback: [] }
      : dispatch;
    const avoid = new Set(
      ((await this.nodeQuery(
        "SELECT agent_id FROM jobs WHERE type='node' AND target_node_id=? AND substr(dedupe_key,1,9)='dispatch:' AND status='failed' AND substr(COALESCE(outcome_reason,''),1,5) <> 'hook_' AND substr(COALESCE(outcome_reason,''),1,10) <> 'lease_lost' AND finished_at > now() - interval '15 minutes'",
        [nodeId],
      )) as Array<{ agent_id: string }>).map(r => r.agent_id.split("@")[0]),
    );
    // gh-800: the locked recheck must apply the same signature avoid the
    // preflight used, or it would pick the tripped harness and reject the insert.
    const nowMs = Date.parse(now);
    const signatureBoard = await this.loadSignatureBoard();
    const launchable = launchableHarnesses(capsJson, matchDispatch.harness_order, nowMs, matchDispatch.free_fallback);
    const plan = await this.planForTask(nodeId, selection.task.id, launchable, avoid, signatureBoard, nowMs, !claim);
    if (plan.defer) return false;
    const taskAvoid = new Set(avoid);
    for (const h of plan.avoid) taskAvoid.add(h);
    const fresh = matchTaskToNode(selection.task, {
      name: node.name ?? nodeId,
      policy,
      capabilitiesJson: capsJson,
      capabilitiesObservedAt: node.capabilities_observed_at,
    }, matchDispatch, routing, nowMs, taskAvoid);
    if (!("match" in fresh) || fresh.match.agent_id !== selection.match.agent_id || fresh.match.workspace !== selection.match.workspace) return false;
    if (fresh.match.model !== selection.match.model || fresh.match.model_flag !== selection.match.model_flag) return false;

    const inserted = await this.nodeQuery(
      `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,dedupe_key)
       VALUES (?,?,?,'node','',?,?,'dispatch:'||?)
       ON CONFLICT DO NOTHING RETURNING id`,
      [selection.id, selection.task.id, selection.match.agent_id, nodeId, JSON.stringify(selection.spec), selection.task.id],
    );
    if (!inserted.length) return false;
    for (const d of plan.decisions) await this.log("task", selection.task.id, "dispatch_decision", "dispatch", { ...d, node_id: nodeId });
    await this.log("job", selection.id, "submitted", "dispatch", {
      type: "node", via: "pull-through", target_node_id: nodeId, task_id: selection.task.id,
      harness: selection.match.harness, tier: selection.match.tier, model: selection.match.model ?? null, workspace: selection.match.workspace,
      ...(plan.decisions.length ? { signature_decisions: plan.decisions } : {}),
      ...(plan.seatEnv?.harness === selection.match.harness && plan.seatEnv.env.UW_SEAT ? { seat: plan.seatEnv.env.UW_SEAT } : {}),
    });
    const hId = selection.match.harness;
    const rawCaps = typeof node.capabilities_json === "string" ? node.capabilities_json : JSON.stringify(node.capabilities_json ?? {});
    if (getDispatcherPolicy().billing_daily_caps[hId] !== undefined || nodeInventoryBillingClass(rawCaps, hId) === "per_request")
      await this.billingCharge(hId);
    return true;
  }

  async pollNodeJob(token: string, sessionId: string, waitSeconds = 0, signal?: AbortSignal, exclude: string[] = []) {
    const waitMs = Math.max(0, Math.min(NODE_POLL_MAX_WAIT, waitSeconds)) * 1000;
    const deadline = Date.now() + waitMs;
    try {
      let emptyRetries = 0;
      while (true) {
        if (signal?.aborted) return nodeError("canceled", 499);
        const leased = await this.leaseNodeJob(token, sessionId, exclude);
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

  async renewNodeJob(token: string, sessionId: string, jobId: string, leaseToken: string, result?: string) {
    const principal = await this.authenticateNode(token, sessionId);
    if ("error" in principal) return principal;
    const lease_expires = new Date(Date.now() + NODE_LEASE_SECONDS * 1000);
    const updated = await this.nodeQuery(
      `UPDATE jobs SET lease_expires=?, result=COALESCE(?,result)
       WHERE id=? AND type='node' AND status='running' AND target_node_id=? AND runner_id=?
       AND session_id=? AND lease_token=? AND lease_expires>now() RETURNING id`,
      [lease_expires.toISOString(), result === undefined ? null : boundNodeResult(result), jobId, principal.node_id, principal.node_id, sessionId, leaseToken],
    );
    if (updated.length) {
      await this.log("job", jobId, "renewed", principal.node_id);
      return { id: jobId, lease_expires: lease_expires.toISOString() };
    }
    // gh-192: the lease lapsed while the server was unresponsive (DB stall) and
    // this is the first renew to get through. If the runner is still alive and
    // heartbeating this job as active, the lease is recoverable — re-own it
    // instead of 409ing, so a healthy agent run survives the stall window.
    const job = (await this.nodeQuery(
      "SELECT * FROM jobs WHERE id=? AND type='node' AND status='running' AND target_node_id=? AND runner_id=? AND session_id=? AND lease_token=?",
      [jobId, principal.node_id, principal.node_id, sessionId, leaseToken],
    ))[0];
    if (job && await this.nodeJobLiveClaimed(this, job)) {
      const graced = await this.graceExtendNodeJob(this, job, principal.node_id);
      if (graced) return { id: jobId, lease_expires: graced };
    }
    return nodeError("job lease not owned or expired", 409);
  }

  async finishNodeJob(token: string, sessionId: string, jobId: string, leaseToken: string, status: "done" | "failed", result: string, resultMetadata?: unknown) {
    const principal = await this.authenticateNode(token, sessionId);
    if ("error" in principal) return principal;
    const bounded = boundNodeResult(result);
    let taskForReview: string | null = null;
    const res = await this.sql.begin(async sql => {
      const s = new PgStore(sql as unknown as postgres.Sql);
      const job = (await s.nodeQuery("SELECT * FROM jobs WHERE id=? AND type='node' AND target_node_id=? FOR UPDATE", [jobId, principal.node_id]))[0];
      if (!job) return nodeError("job lease not owned or expired", 409);
      if (job.lease_token !== leaseToken || job.session_id !== sessionId) return nodeError("job lease not owned or expired", 409);
      const digest = nodeReceiptDigest(job.attempt_id ?? "", status, bounded);
      if (job.status === "done" || job.status === "failed") {
        if (job.receipt_status === status && job.receipt_digest === digest) {
          return { id: jobId, status: job.status, attempt_id: job.attempt_id, receipt_digest: job.receipt_digest, idempotent: true };
        }
        return nodeError("conflicting completion", 409);
      }
      const expires = job.lease_expires instanceof Date ? job.lease_expires : new Date(job.lease_expires);
      if (job.status !== "running" || !job.lease_expires || expires.getTime() <= Date.now()) {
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
          const taskRow = (await s.nodeQuery("SELECT status FROM tasks WHERE id=?", [job.task_id]))[0];
          taskClosed = taskRow?.status === "done" || taskRow?.status === "cancelled";
          const evRow = (await s.nodeQuery("SELECT COUNT(*) AS c FROM evidence WHERE task_id=?", [job.task_id]))[0];
          evidenceCount = Number(evRow?.c ?? 0);
          const led = (await s.nodeQuery("SELECT status, summary, created_at FROM task_ledger WHERE task_id=? ORDER BY created_at DESC LIMIT 1", [job.task_id]))[0];
          if (led) ledgerLast = { status: String(led.status), summary: String(led.summary ?? ""), created_at: isoTimestamp(led.created_at) ?? undefined };
        }
        if (!taskClosed && shouldRequeueLeaseLost(finishedSpec?.kind, await s.nodeRetryDepth(job.id), retry)) {
          leaseLostSuccessor = `job-${randomUUID().slice(0, 8)}`;
        }
        const node = (await s.nodeQuery("SELECT name, last_seen_at FROM nodes WHERE id=?", [principal.node_id]))[0];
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
      const updated = await s.nodeQuery(
        `UPDATE jobs SET status=?, result=?, finished_at=now(), lease_expires=NULL, receipt_digest=?, receipt_status=?, result_metadata=?, outcome_reason=?
         WHERE id=? AND status='running' AND lease_token=? AND session_id=? AND lease_expires>now() RETURNING id`,
        [status, finalResult, digest, status, metadata, outcomeReason, jobId, leaseToken, sessionId],
      );
      if (!updated.length) return nodeError("job lease not owned or expired", 409);
      if (leaseLostSuccessor) {
        const successorSpec = withLeaseLostResumeSpec(job.node_spec, {
          priorJobId: job.id,
          lastHeartbeatAt: (finalMetaObj?.last_heartbeat_at as string | null) ?? null,
          branch: (finalMetaObj?.branch as any) ?? null,
          pr: (finalMetaObj?.pr as string | null) ?? null,
        });
        await s.nodeQuery(
          `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,dedupe_key,retry_of)
           VALUES (?,?,?,'node','',?,?,?,?)`,
          [leaseLostSuccessor, job.task_id ?? null, job.agent_id, job.target_node_id, successorSpec, job.dedupe_key ?? null, job.id],
        );
      }
      await s.log("job", jobId, status, principal.node_id, {
        attempt_id: job.attempt_id, receipt_digest: digest,
        ...(isLeaseLostOutcome(outcomeReason) ? { reason: outcomeReason, ...(leaseLostSuccessor ? { successor: leaseLostSuccessor } : {}) } : {}),
      });
      // gh-327 / gh-802: hook-decided outcomes and daemon-shutdown lease_lost
      // say nothing about the harness or provider — never quarantine or mark quota.
      if (!isHookOutcome(outcomeReason) && !isLeaseLostOutcome(outcomeReason)) await s.observeProviderOutcome(jobId, job.agent_id, status, finalResult, principal.node_id);
      if (job.task_id) await s.notifyWatchers(job.task_id, `job ${jobId} (node) → ${status}`);
      if (finishedSpec?.kind === "configure-node") {
        const m = (metaObj ?? {}) as Record<string, unknown>;
        await s.nodeAudit(principal.node_id, status === "done" ? "config_push_applied" : "config_push_failed", principal.node_id, {
          job_id: jobId, config_hash: m.config_hash ?? null, pushed_hash: m.pushed_hash ?? null,
          previous_hash: m.previous_hash ?? null, backup_path: m.backup_path ?? null,
        });
      }
      if (finishedSpec?.kind === "update") {
        const m = (metaObj ?? {}) as Record<string, unknown>;
        await s.nodeAudit(principal.node_id, status === "done" ? "update_applied" : "update_failed", principal.node_id, {
          job_id: jobId, update_applied: m.update_applied === true, target_version: m.target_version ?? null,
          previous_version: m.previous_version ?? null, target_build_time: m.target_build_time ?? null,
        });
      }
      // A dispatch-formed job that reports done on a still-open task could not
      // close it (worker jobs hold no control-plane credential). Leaving the
      // task 'open' re-dispatches it after every cooldown — deterministic quota
      // burn. Delivered work moves to in_review; undelivered work (blocked
      // artifact or no evidence) goes to 'blocked' — see gh-286 / delivery.ts.
      if (status === "done" && job.task_id && job.dedupe_key?.startsWith("dispatch:")) {
        const undelivered = (await s.nodeQuery(`SELECT ${undeliveredSql("pg")} AS u FROM tasks t WHERE t.id=?`, [job.task_id]))[0]?.u;
        // gh-527: a worker that exits with no board close-out at all — no
        // evidence, no blocked artifact — gets exactly one re-dispatch: its
        // output is attached as draft evidence so the retry (and human triage)
        // starts from real state. A worker that already escalated via a
        // 'blocked' artifact made a judgment call; that still blocks
        // immediately rather than earning a quota-burning retry. The telemetry
        // counter makes a prompt-deficient harness measurable, not anecdotal.
        const escalated = undelivered
          ? (await s.nodeQuery("SELECT 1 FROM artifacts WHERE task_id=? AND kind='blocked' LIMIT 1", [job.task_id])).length > 0
          : false;
        const reminded = undelivered && !escalated
          ? (await s.nodeQuery("SELECT 1 FROM artifacts WHERE task_id=? AND kind='note' AND title='draft-evidence' LIMIT 1", [job.task_id])).length > 0
          : false;
        let next = !undelivered ? "in_review" : escalated || reminded ? "blocked" : null;
        let decisionGateError: string | null = null;
        if (next === "in_review") {
          decisionGateError = await s.decisionGateBlockAtomic(job.task_id, principal.node_id, "job_finish:in_review");
          if (decisionGateError) {
            // Park rather than advance: a blocked artifact would make the work
            // undelivered under gh-286, so this is a note plus blocked status.
            next = "blocked";
            await s.postArtifactAtomic({ task_id: job.task_id, agent_id: principal.node_id, kind: "note", title: "decision-gate",
              content: `${decisionGateError}

Job ${jobId} finished with delivery evidence, but the in_review transition is gated. Record or supersede the pending decision, then reopen the task and move the delivered work through review.` });
          }
        }
        if (undelivered && !escalated && !reminded) {
          await s.postArtifactAtomic({ task_id: job.task_id, agent_id: job.agent_id ?? principal.node_id, kind: "note", title: "draft-evidence",
            content: `Job ${jobId} (${job.agent_id ?? "dispatch"}) finished done without report_evidence/complete_task — task left open for one re-dispatch. Worker output:\n\n${bounded.slice(0, 4000)}` });
          telemetry().event("dispatch.job_done_no_evidence", { task_id: job.task_id, job_id: jobId, agent_id: job.agent_id ?? null, node_id: principal.node_id });
          await s.log("task", job.task_id, "reminder", principal.node_id, { job_id: jobId, reason: "dispatch job done without completion evidence — one re-dispatch before block" });
          // release this job's dispatch claim so the grace re-dispatch is
          // eligible as soon as the finished-job cooldown passes — a dispatched
          // task is 'claimed', not 'open', and would otherwise wait out the
          // claim lease. Agent-scoped: a foreign claim stays.
          await s.nodeQuery("DELETE FROM claims WHERE task_id=? AND agent_id=?", [job.task_id, job.agent_id]);
          await s.nodeQuery("UPDATE tasks SET status='open', updated_at=now() WHERE id=? AND status='claimed' AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.task_id=tasks.id)", [job.task_id]);
        }
        // dispatched tasks are 'claimed' while their job runs — gating on
        // 'open' alone means the transition can never fire in-window, and a
        // second silent finish loops claim→sweep→re-dispatch instead of blocking
        const moved = next == null ? [] : await s.nodeQuery(
          `UPDATE tasks SET status='${next}', updated_at=now() WHERE id=? AND status IN ('open','claimed') RETURNING id`,
          [job.task_id],
        );
        if (moved.length && next != null) {
          await s.nodeQuery("DELETE FROM claims WHERE task_id=? AND agent_id=?", [job.task_id, job.agent_id]);
          await s.log("task", job.task_id, next, principal.node_id, decisionGateError
            ? { reason: decisionGateError, job_id: jobId }
            : undelivered
              ? { reason: "dispatch job done without completion evidence — blocked for attention", job_id: jobId }
              : { reason: "dispatch job done; task not closed — queued for review", job_id: jobId });
          if (undelivered) {
            telemetry().event("dispatch.blocked_no_evidence", {
              task_id: job.task_id, job_id: jobId, agent_id: job.agent_id ?? null,
              node_id: principal.node_id, escalated,
            });
          }
          if (!undelivered && !decisionGateError) {
            await s.unblockDependents(job.task_id, principal.node_id, "open");
            taskForReview = job.task_id;
          }
        }
      }
      if (status === "failed") await s.dispatchFailStreakCeiling(job, principal.node_id, jobId, outcomeReason);
      return { id: jobId, status, attempt_id: job.attempt_id, receipt_digest: digest, ...(leaseLostSuccessor ? { successor: leaseLostSuccessor } : {}) };
    });
    // in_review is the "work delivered, considered for review" transition —
    // the repo rubric's review gate attaches here.
    if (taskForReview) {
      const task = await this.getTask(taskForReview);
      if (task) await this.spawnRubricReview(task, getRubric(repoFromSpecRef(task.spec_ref)));
    }
    return res;
  }

  async nodeHeartbeat(token: string, sessionId: string, body: { capabilities_version?: number; active_job_id?: string; active_job_ids?: string[]; phase?: string } = {}) {
    const now = new Date().toISOString();
    // gh-611: the whole heartbeat is ONE statement — token validity, session
    // check, and the nodes update inside one data-modifying CTE. At ~140ms
    // RTT to the pooler, per-statement round trips dominate latency, so the
    // happy path costs a single round trip and holds the nodes-row lock for
    // one statement only. gh-797: no audit insert — last_seen_at is the
    // liveness record, and a row per heartbeat was 96% of events.
    // An empty result means some auth
    // check failed — fall back to authenticateNode for the precise denial
    // reason + denial audit (rare; extra round trips don't matter there).
    if (!/^uw_node_[a-f0-9]{64}$/.test(token)) return this.authenticateNode(token, sessionId);
    const claimed = body.active_job_ids ?? (body.active_job_id ? [body.active_job_id] : undefined);
    const capVersion = typeof body.capabilities_version === "number" && body.capabilities_version > 0 ? body.capabilities_version : null;
    // gh-333: slide the session so a heartbeating daemon never hits a hard
    // hourly expiry (which 401s polls/renews and aborts every running job).
    // The claimed-job set drives gh-192 sweeper grace: persist it whenever
    // the heartbeat carries one (new daemons send the full list; old
    // daemons send active_job_id only). Absent keys leave the last claim.
    // capabilities_observed_at refreshes only when the echoed version
    // still matches the stored attestation.
    const [row] = await this.nodeQuery(
      `WITH t AS (
         SELECT id AS token_id, node_id FROM node_tokens
         WHERE secret_hash=? AND revoked_at IS NULL AND expires_at > ?
       ), upd AS (
         UPDATE nodes n SET last_seen_at=?,
           session_expires_at = CASE WHEN n.session_epoch=? THEN ? ELSE n.session_expires_at END,
           active_job_ids = CASE WHEN ? THEN ? ELSE n.active_job_ids END,
           capabilities_observed_at = CASE WHEN ? AND n.capabilities_version=? THEN ? ELSE n.capabilities_observed_at END
         FROM t
         WHERE n.id=t.node_id AND n.state IN ('approved','draining')
           AND n.session_epoch=? AND n.session_expires_at > ?
         RETURNING n.*
       ), pin AS (
         SELECT version AS pin_version, artifact_url AS pin_artifact_url,
           artifact_sha256 AS pin_artifact_sha256, artifact_signature AS pin_artifact_signature
         FROM node_build_pin WHERE id=?
       )
       SELECT upd.*, pin.pin_version, pin.pin_artifact_url, pin.pin_artifact_sha256, pin.pin_artifact_signature
       FROM upd LEFT JOIN pin ON true`,
      [nodeHash(token), now,
       now, sessionId, nodeExpiry(NODE_SESSION_SECONDS), claimed !== undefined, claimed === undefined ? null : JSON.stringify(claimed.slice(0, 32)), capVersion !== null, capVersion ?? 0, now,
       sessionId, now,
       NODE_PIN_ALL],
    );
    if (!row) {
      const denial = await this.authenticateNode(token, sessionId);
      return "error" in denial ? denial : nodeError();
    }
    // gh-279: carry the desired-build pin (folded into the gh-611 one-statement
    // heartbeat above) so the daemon can converge without an operator pushing
    // an update job per node.
    const pinned_build: PinnedBuild | null = row.pin_version ? {
      version: row.pin_version,
      ...(row.pin_artifact_url ? { artifact_url: row.pin_artifact_url } : {}),
      ...(row.pin_artifact_sha256 ? { artifact_sha256: row.pin_artifact_sha256 } : {}),
      ...(row.pin_artifact_signature ? { artifact_signature: row.pin_artifact_signature } : {}),
    } : null;
    return { node_id: row.id, server_time: now, ...projectNode(row), pinned_build };
  }

  async putNodeCapabilities(token: string, sessionId: string, version: number, inventory: unknown) {
    const parsed = nodeInventorySchema.safeParse(inventory);
    if (!parsed.success) return nodeError("invalid inventory", 400);
    const principal = await this.authenticateNode(token, sessionId);
    if ("error" in principal) return principal;
    const now = new Date().toISOString();
    const inventoryJson = JSON.stringify(parsed.data);
    if (inventoryJson.includes("uw_node_")) return nodeError("invalid inventory", 400);
    const [prior] = await this.nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [principal.node_id]);
    let priorHarnesses: Record<string, { state?: string; resets_at?: string }> = {};
    try {
      for (const h of JSON.parse(prior?.capabilities_json || "{}").harnesses ?? []) if (h?.id) priorHarnesses[h.id] = h.quota ?? {};
    } catch { /* first attestation */ }
    // gh-279: pin convergence transitions are fleet evidence — audit them once
    // per (target, phase) change instead of on every capabilities refresh.
    const nextPin = (parsed.data as any).pin_status;
    if (nextPin) {
      let priorPin: any;
      try { priorPin = (typeof prior?.capabilities_json === 'string' ? JSON.parse(prior.capabilities_json) : prior?.capabilities_json ?? {}).pin_status; } catch { priorPin = undefined; }
      if (priorPin?.target !== nextPin.target || priorPin?.phase !== nextPin.phase)
        await this.nodeAudit(principal.node_id, nextPin.phase === 'failed' ? 'pin_failed' : nextPin.phase === 'applied' ? 'pin_applied' : 'pin_verifying', principal.node_id, nextPin);
    }
    for (const h of parsed.data.harnesses ?? []) {
      if (!h?.id) continue;
      const before = priorHarnesses[h.id]?.state ?? "unattested";
      const after = h.quota?.state ?? "unknown";
      if (before === after) continue;
      const action = after === "exhausted" ? "quota_exhausted" : before === "exhausted" ? "quota_recovered" : "quota_changed";
      await this.log("node", principal.node_id, action, "capabilities", { harness: h.id, from: before, to: after, resets_at: h.quota?.resets_at ?? null });
    }
    await this.nodeQuery(
      "UPDATE nodes SET last_seen_at=?, capabilities_json=?, capabilities_version=?, capabilities_observed_at=? WHERE id=?",
      [now, inventoryJson, version, now, principal.node_id],
    );
    await this.clearSignaturesOnSmoke(principal.node_id, parsed.data.harnesses);
    // gh-797: the inventory on the node row is the capabilities record.
    // Quota transitions and pin phase changes are audited above.
    return { node_id: principal.node_id, version, server_time: now };
  }

  private constructor(sql: postgres.Sql) {
    this.sql = sql;
  }

  static async connect(url: string) {
    // Notices (IF NOT EXISTS DDL fires one per object per connection) must not
    // reach stdout: CLI commands print JSON there and consumers parse it.
    // pgClient attaches the UW_PG_TOKEN_CMD bridge only for passwordless URLs,
    // so member-role URLs (uw_cp_<instance>) are never shadowed by it.
    const sql = pgInstrumented(pgClient(url, {
      // gh-611: 5 conns was the burst bottleneck — 32-way node gate + MCP calls
      // queued seconds per acquisition. 16 covers the gate with headroom; the
      // pooler host terminates client conns cheaply. Override via UW_PG_POOL_MAX.
      max: Math.max(1, Math.min(64, Number(process.env.UW_PG_POOL_MAX) || 16)),
      onnotice: (n) => console.error("pg notice:", n.message ?? n),
    }));
    await sql.unsafe(DDL);
    await sql.unsafe(NODES_SCHEMA);
    await sql.unsafe(PG_JOBS_MIGRATION);
    await sql.unsafe(PG_ARTIFACTS_MIGRATION);
    await sql.unsafe(PG_HARNESS_HEALTH_MIGRATION);
    await sql.unsafe(LEDGER_SCHEMA);
    await sql.unsafe(SCHEDULE_FIRINGS_SCHEMA);
    await sql.unsafe(OUTBOX_SCHEMA_PG);
    await sql.unsafe(DECISIONS_SCHEMA);
    await sql`ALTER TABLE decisions ADD COLUMN IF NOT EXISTS expected_decider TEXT`;
    await sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'feature'`;
    await sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'normal'`;
    await sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS estimate TEXT NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS cluster TEXT NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS review_of TEXT`;
    await sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS review_kind TEXT`;
    await sql`ALTER TABLE nodes ADD COLUMN IF NOT EXISTS last_poll_at TEXT`;
    await sql`ALTER TABLE nodes ADD COLUMN IF NOT EXISTS active_job_ids TEXT`;
    for (const [name, ddl] of NODE_OPERATIONAL_COLUMNS) await sql.unsafe(`ALTER TABLE nodes ADD COLUMN IF NOT EXISTS ${name} ${ddl}`);
    // gh-560: seat projections keep parsed counters + the raw observation doc.
    for (const [table, col, type] of [
      ["seat_quota_windows", "unit", "TEXT"], ["seat_quota_windows", "used_value", "REAL"],
      ["seat_quota_windows", "limit_value", "REAL"], ["seat_quota_windows", "remaining", "REAL"],
      ["seat_quota_windows", "facts", "TEXT"], ["seat_quota_windows", "doc", "TEXT"],
      ["seat_quota_windows", "observation_id", "TEXT"],
      ["seat_states", "facts", "TEXT"], ["seat_states", "doc", "TEXT"], ["seat_states", "observation_id", "TEXT"],
    ] as [string, string, string][]) {
      await sql.unsafe(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${type}`);
    }
    await sql`CREATE INDEX IF NOT EXISTS tasks_review_of ON tasks(review_of)`;
    await sql`CREATE INDEX IF NOT EXISTS events_entity_action ON events(entity_type, entity_id, action)`;
    await sql.unsafe(EVENTS_READ_INDEXES);
    await sql`CREATE INDEX IF NOT EXISTS messages_from_created ON messages(from_agent, created_at)`;
    // gh-558: reuse-library columns + indexes, shared with SQLite via schema.ts.
    for (const [name, ddl] of HELPER_LIBRARY_COLUMNS) await sql.unsafe(`ALTER TABLE helpers ADD COLUMN IF NOT EXISTS ${name} ${ddl}`);
    await sql.unsafe(HELPERS_INDEXES);
    return new PgStore(sql);
  }

  /** Audit write plus the gh-326 outbox row for canonical lifecycle actions.
   *  Runs on whatever connection this store wraps — inside a transaction the
   *  outbox row commits (or rolls back) with the state change. The cursor id
   *  is assigned post-commit by sequenceOutbox(). */
  async log(entityType: string, entityId: string, action: string, actor: string, data: unknown = {}) {
    await this.sql`INSERT INTO events (entity_type, entity_id, action, actor, data) VALUES (${entityType},${entityId},${action},${actor},${this.sql.json(data as any)})`;
    const ev = outboxRecordFor(entityType, entityId, action, actor, data, new Date().toISOString());
    if (ev) {
      if (ev.task_id === null && entityType === "job")
        ev.task_id = (await this.sql<any[]>`SELECT task_id FROM jobs WHERE id=${entityId}`)[0]?.task_id ?? null;
      await this.sql`INSERT INTO outbox_events (event_id, event_type, entity_type, entity_id, task_id, actor, payload_json, created_at)
        VALUES (${ev.event_id},${ev.event_type},${ev.entity_type},${ev.entity_id},${ev.task_id},${ev.actor},${ev.payload_json},${ev.created_at})`;
    }
  }

  /** Run `work` in a transaction, or inline when this store already wraps one
   *  (postgres.js transaction handles have no begin()). */
  private async atomic<T>(work: (store: PgStore) => Promise<T>): Promise<T> {
    if (typeof (this.sql as any).begin !== "function") return work(this);
    return this.sql.begin(sql => work(new PgStore(sql as unknown as postgres.Sql))) as Promise<T>;
  }

  /** Assign cursor ids to committed, unsequenced outbox rows. Serialized by
   *  an advisory lock and committed before the next sequencer runs, so ids
   *  become visible strictly in order — a tailing reader never skips one. */
  async sequenceOutbox(): Promise<void> {
    await this.atomic(async tx => {
      await tx.sql`SELECT pg_advisory_xact_lock(326326)`;
      await tx.sql`WITH base AS (SELECT COALESCE(MAX(id),0) AS m FROM outbox_events),
        s AS (SELECT row_id, ROW_NUMBER() OVER (ORDER BY row_id) AS rn FROM outbox_events WHERE id IS NULL)
        UPDATE outbox_events o SET id = base.m + s.rn FROM s, base WHERE o.row_id = s.row_id`;
    });
  }

  async listOutboxEvents(q: OutboxQuery = {}): Promise<OutboxPage> {
    const { after, types, limit } = normalizeOutboxQuery(q);
    await this.sequenceOutbox();
    const rows = types.length
      ? await this.sql<any[]>`SELECT * FROM outbox_events WHERE id > ${after} AND event_type IN ${this.sql(types)} ORDER BY id LIMIT ${limit}`
      : await this.sql<any[]>`SELECT * FROM outbox_events WHERE id > ${after} ORDER BY id LIMIT ${limit}`;
    const events = rows.map(rowToOutboxEvent);
    return { events, next_after: events.length ? events[events.length - 1].id : after };
  }

  async outboxHead(): Promise<number> {
    await this.sequenceOutbox();
    const [r] = await this.sql<any[]>`SELECT COALESCE(MAX(id),0) AS m FROM outbox_events`;
    return Number(r.m);
  }

  async getOutboxDelivery(subscriber: string): Promise<OutboxDeliveryState | null> {
    const [r] = await this.sql<any[]>`SELECT * FROM outbox_deliveries WHERE subscriber=${subscriber}`;
    return r ? { ...r, cursor: Number(r.cursor) } as OutboxDeliveryState : null;
  }

  /** gh-352: see SqliteStore.saveOutboxDelivery — conditional on the lease
   *  and a non-decreasing cursor; returns whether the row was written. */
  async saveOutboxDelivery(st: OutboxDeliveryState, lease?: OutboxLease): Promise<boolean> {
    const at = new Date().toISOString();
    if (lease) {
      const rows = await this.sql`UPDATE outbox_deliveries SET cursor=${st.cursor}, attempts=${st.attempts}, next_attempt_at=${st.next_attempt_at},
        last_status=${st.last_status}, last_error=${st.last_error}, delivered=${st.delivered}, dead_lettered=${st.dead_lettered},
        updated_at=${at}, lease_until=${lease.until}
        WHERE subscriber=${st.subscriber} AND lease_owner=${lease.owner} AND lease_until > ${lease.now} AND cursor <= ${st.cursor}
        RETURNING subscriber`;
      return rows.length > 0;
    }
    const rows = await this.sql`INSERT INTO outbox_deliveries (subscriber, cursor, attempts, next_attempt_at, last_status, last_error, delivered, dead_lettered, updated_at)
      VALUES (${st.subscriber},${st.cursor},${st.attempts},${st.next_attempt_at},${st.last_status},${st.last_error},${st.delivered},${st.dead_lettered},${at})
      ON CONFLICT(subscriber) DO UPDATE SET cursor=EXCLUDED.cursor, attempts=EXCLUDED.attempts, next_attempt_at=EXCLUDED.next_attempt_at,
      last_status=EXCLUDED.last_status, last_error=EXCLUDED.last_error, delivered=EXCLUDED.delivered,
      dead_lettered=EXCLUDED.dead_lettered, updated_at=EXCLUDED.updated_at
      WHERE outbox_deliveries.cursor <= EXCLUDED.cursor
        AND (outbox_deliveries.lease_owner IS NULL OR outbox_deliveries.lease_until <= EXCLUDED.updated_at)
      RETURNING subscriber`;
    return rows.length > 0;
  }

  async acquireOutboxLease(init: OutboxDeliveryState, lease: OutboxLease): Promise<OutboxDeliveryState | null> {
    const [r] = await this.sql<any[]>`INSERT INTO outbox_deliveries (subscriber, cursor, attempts, next_attempt_at, last_status, last_error, delivered, dead_lettered, updated_at, lease_owner, lease_until)
      VALUES (${init.subscriber},${init.cursor},${init.attempts},${init.next_attempt_at},${init.last_status},${init.last_error},${init.delivered},${init.dead_lettered},${new Date().toISOString()},${lease.owner},${lease.until})
      ON CONFLICT(subscriber) DO UPDATE SET lease_owner=EXCLUDED.lease_owner, lease_until=EXCLUDED.lease_until
      WHERE outbox_deliveries.lease_owner IS NULL OR outbox_deliveries.lease_owner = EXCLUDED.lease_owner OR outbox_deliveries.lease_until <= ${lease.now}
      RETURNING *`;
    return r ? { ...r, cursor: Number(r.cursor) } as OutboxDeliveryState : null;
  }

  async releaseOutboxLease(subscriber: string, owner: string): Promise<void> {
    await this.sql`UPDATE outbox_deliveries SET lease_owner=NULL, lease_until=NULL WHERE subscriber=${subscriber} AND lease_owner=${owner}`;
  }

  private async dependencyTransaction(work: (store: PgStore) => Promise<any>): Promise<any> {
    return this.sql.begin(async sql => {
      // Serialize graph edits with claim/completion checks across server instances.
      await sql.unsafe(lockTablesSql(['task_dependencies']));
      return work(new PgStore(sql as unknown as postgres.Sql));
    });
  }

  private dependencyProjection(status: TaskStatus, dependentType: string | undefined, blockers: Array<{ id: string; status: string }>, blocks: Array<{ task_id: string }>) {
    // A review task's subject parked at in_review IS delivered work — the
    // review exists to close it, so that blocker is satisfied there.
    const unfinished_blockers = blockers.filter(t => t.status !== "done" && !(dependentType === "review" && t.status === "in_review")).map(t => t.id as string);
    return { blocked_by: blockers.map(t => t.id as string), blocks: blocks.map(t => t.task_id as string),
      unfinished_blockers, status: status === "open" && unfinished_blockers.length ? "blocked" : status };
  }

  private async dependencies(id: string, status: TaskStatus, dependentType?: string) {
    const blockers = await this.sql`SELECT t.id, t.status FROM task_dependencies d
      JOIN tasks t ON t.id=d.blocker_id WHERE d.task_id=${id} ORDER BY t.id`;
    const blocks = await this.sql`SELECT task_id FROM task_dependencies WHERE blocker_id=${id} ORDER BY task_id`;
    return this.dependencyProjection(status, dependentType, blockers as any, blocks as any);
  }

  /** Batch form used by board(): two dependency round trips total rather than
   *  two per task — important when network Postgres latency is tens of ms. */
  private async dependenciesMany(tasks: Array<{ id: string; status: TaskStatus; type?: string }>) {
    const ids = tasks.map(t => t.id);
    if (!ids.length) return new Map<string, ReturnType<PgStore["dependencyProjection"]>>();
    const blockerRows = await this.sql`SELECT d.task_id, t.id, t.status FROM task_dependencies d
      JOIN tasks t ON t.id=d.blocker_id WHERE d.task_id = ANY(${ids}) ORDER BY d.task_id, t.id`;
    const blockRows = await this.sql`SELECT blocker_id, task_id FROM task_dependencies
      WHERE blocker_id = ANY(${ids}) ORDER BY blocker_id, task_id`;
    const blockersByTask = new Map<string, Array<{ id: string; status: string }>>();
    const blocksByBlocker = new Map<string, Array<{ task_id: string }>>();
    for (const row of blockerRows as any[]) {
      const list = blockersByTask.get(row.task_id) ?? [];
      list.push({ id: row.id, status: row.status });
      blockersByTask.set(row.task_id, list);
    }
    for (const row of blockRows as any[]) {
      const list = blocksByBlocker.get(row.blocker_id) ?? [];
      list.push({ task_id: row.task_id });
      blocksByBlocker.set(row.blocker_id, list);
    }
    return new Map(tasks.map(t => [t.id, this.dependencyProjection(t.status, t.type, blockersByTask.get(t.id) ?? [], blocksByBlocker.get(t.id) ?? [])]));
  }

  private async resolveDependencyRefs(refs: string[]) {
    const blockers: string[] = [];
    for (const ref of refs) {
      let resolved: string | undefined;
      for (const candidate of dependencyRefCandidates(ref)) {
        const [hit] = await this.sql`SELECT 1 FROM tasks WHERE id=${candidate}`;
        if (hit) { resolved = candidate; break; }
      }
      if (!resolved) return { error: `blocker ${ref} not found`, blockers };
      blockers.push(resolved);
    }
    return { blockers };
  }

  private async validateDependencies(id: string, blockers: string[]) {
    for (const blocker of new Set(blockers)) {
      if (blocker === id) return `task ${id} cannot depend on itself`;
      const found = await this.sql`SELECT 1 FROM tasks WHERE id=${blocker}`;
      if (!found.length) return `blocker ${blocker} not found`;
      const cycle = await this.sql`WITH RECURSIVE ancestors(id) AS (
        SELECT blocker_id FROM task_dependencies WHERE task_id=${blocker}
        UNION SELECT d.blocker_id FROM task_dependencies d JOIN ancestors a ON d.task_id=a.id
      ) SELECT 1 FROM ancestors WHERE id=${id}`;
      if (cycle.length) return `dependency on ${blocker} would create a cycle`;
    }
  }

  private async replaceDependencies(id: string, blockers: string[]) {
    await this.sql`DELETE FROM task_dependencies WHERE task_id=${id}`;
    for (const blocker of new Set(blockers)) {
      await this.sql`INSERT INTO task_dependencies (task_id, blocker_id) VALUES (${id},${blocker})`;
    }
  }

  private async unblockDependents(blockerId: string, actor: string, prevBlockerStatus?: string) {
    const dependents = await this.sql`SELECT t.id, t.status, t.type FROM task_dependencies d
      JOIN tasks t ON t.id=d.task_id WHERE d.blocker_id=${blockerId}`;
    if (!dependents.length) return;
    const [blocker] = await this.sql<{ title?: string; spec_ref?: string | null }[]>`SELECT title, spec_ref FROM tasks WHERE id=${blockerId}`;
    const [latestEv] = await this.sql<{ kind?: string; command?: string; exit_code?: number | null; output?: string }[]>`
      SELECT kind, command, exit_code, output FROM evidence WHERE task_id=${blockerId} ORDER BY created_at DESC, id DESC LIMIT 1`;
    const evFirst = (latestEv?.output ?? "").split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? "";
    const evidenceSummary = latestEv
      ? `${latestEv.kind}${latestEv.exit_code != null ? ` (exit ${latestEv.exit_code})` : ""}${evFirst || latestEv.command ? `: ${evFirst || latestEv.command}` : ""}`
      : null;
    const reopenBlocked = shouldReopenOnDepSatisfied(loadPolicy());
    for (const t of dependents) {
      if (t.status === "done") continue;
      if (prevBlockerStatus === "in_review" && t.type === "review") continue;
      const remaining = (await this.dependencies(t.id, t.status, t.type)).unfinished_blockers;
      if (remaining.includes(blockerId)) continue;
      let reopened = false;
      if (t.status === "blocked" && remaining.length === 0 && reopenBlocked) {
        await this.sql`UPDATE tasks SET status='open', updated_at=now() WHERE id=${t.id} AND status='blocked'`;
        reopened = true;
      }
      const unblocked = (t.status === "open" || reopened) && remaining.length === 0;
      await this.log("task", t.id, unblocked ? "unblocked" : "blocker_completed", actor, {
        blocker_id: blockerId,
        unfinished_blockers: remaining,
        ...(reopened ? { reopened: true } : {}),
      });
      await this.notifyWatchers(t.id, unblocked
        ? `task ${t.id} unblocked${reopened ? " (reopened → open)" : ""}: all blockers done (completed ${blockerId})`
        : `task ${t.id}: blocker ${blockerId} completed; remaining blockers: ${remaining.join(", ") || "none"}`);
      if (unblocked) {
        const [priorBlocked] = await this.sql<{ id?: string }[]>`
          SELECT id FROM artifacts WHERE task_id=${t.id} AND kind='blocked' ORDER BY created_at DESC, id DESC LIMIT 1`;
        const note = formatBlockerResolvedArtifact({
          blockerId,
          blockerTitle: blocker?.title,
          blockerSpecRef: blocker?.spec_ref,
          actor,
          reopened,
          evidenceSummary,
          priorBlockedArtifactId: priorBlocked?.id ?? null,
        });
        await this.postArtifact({ task_id: t.id, agent_id: "underwright", kind: "note", title: note.title, content: note.content });
      }
    }
  }

  async createTask(args: CreateTaskArgs) {
    const { args: seeded, error } = expandTemplate(args, loadPolicy());
    if (error) return { error };
    return this.dependencyTransaction(store => store.createTaskAtomic(seeded));
  }

  private async createTaskAtomic(a: CreateTaskArgs) {
    const id = a.id ?? `task-${randomUUID().slice(0, 8)}`;
    const subject = a.review_of?.trim()
      ? (await this.sql<{ id: string; type: string }[]>`SELECT id, type FROM tasks WHERE id=${a.review_of.trim()}`)[0]
      : undefined;
    const linked = linkedReviewArgs(a, subject ?? null);
    if (linked.error) return { error: linked.error };
    a = linked.args;
    const depRefs = await this.resolveDependencyRefs(a.blocked_by ?? []);
    if (depRefs.error) return { error: depRefs.error };
    const invalid = await this.validateDependencies(id, depRefs.blockers);
    if (invalid) return { error: invalid };
    await this.sql`
      INSERT INTO tasks (id, title, description, spec_ref, ac_ids, priority, ownership, created_by, type, severity, estimate, review_of, review_kind, cluster)
      VALUES (${id},${a.title},${a.description ?? ""},${a.spec_ref ?? null},
              ${this.sql.json(a.ac_ids ?? [])},${a.priority ?? 2},
              ${this.sql.json(a.ownership ?? {})},${a.created_by ?? "human"},${a.type ?? "feature"},
              ${a.severity ?? "normal"},${a.estimate ?? ""},${linked.reviewOf},${a.review_kind ?? null},${a.cluster ?? ""})`;
    await this.replaceDependencies(id, depRefs.blockers);
    await this.log("task", id, "created", a.created_by ?? "human", a);
    return this.getTask(id);
  }

  async listTemplates() {
    return allTemplates(loadPolicy());
  }

  async getTask(id: string) {
    const [t] = await this.sql<any[]>`SELECT * FROM tasks WHERE id = ${id}`;
    if (!t) return null;
    const [claim] = await this.sql<any[]>`SELECT * FROM claims WHERE task_id = ${id}`;
    return {
      ...t, ac_ids: jsonbArray(t.ac_ids), ...await this.dependencies(id, t.status, t.type), claim: claim ?? null,
      artifacts: await this.listArtifacts(id), ledger: await this.listLedger(id), reviews: await this.reviewIds(id),
      usage: await this.taskUsage(id),
    };
  }

  async taskUsage(id: string) {
    const rows = await this.sql<{ result: string | null; result_metadata: unknown }[]>`
      SELECT result, result_metadata FROM jobs WHERE task_id=${id} AND status IN ('done','failed')`;
    return sumUsage(rows.map(r => {
      let meta = r.result_metadata;
      if (typeof meta === "string") { try { meta = JSON.parse(meta); } catch { meta = undefined; } }
      return extractUsage(meta) ?? extractUsage(parseResultJson(r.result));
    }));
  }

  private async reviewIds(id: string): Promise<string[]> {
    const rows = await this.sql<{ id: string }[]>`SELECT id FROM tasks WHERE review_of=${id} ORDER BY id`;
    return rows.map((row) => row.id);
  }

  async setTaskStatus(id: string, status: TaskStatus, actor: string) {
    return this.dependencyTransaction(store => store.setTaskStatusAtomic(id, status, actor));
  }

  private async setTaskStatusAtomic(id: string, status: TaskStatus, actor: string) {
    const t = await this.getTask(id);
    if (!t) return { error: `task ${id} not found` };
    const [raw] = await this.sql`SELECT status FROM tasks WHERE id=${id}`;
    if (raw.status === status) return { id, status };
    const gateErr = await this.decisionGateBlockAtomic(id, actor, `status:${status}`);
    if (gateErr) return { error: gateErr };
    if (status === "in_review" && (await this.sql.unsafe(`SELECT ${undeliveredSql("pg")} AS u FROM tasks t WHERE t.id=$1`, [id]))[0]?.u) {
      return { error: UNDELIVERED_IN_REVIEW_ERROR(id) };
    }
    await this.sql`UPDATE tasks SET status=${status}, updated_at=now() WHERE id=${id}`;
    await this.log("task", id, `status:${status}`, actor);
    // velocity metric — the audit log already records the transition, but a
    // structured metric lets telemetry.jsonl feed a live velocity readout
    // (scripts/velocity-report.mjs) without re-querying events. Estimate
    // buckets mirror issue-derive.ts pointsToEstimate.
    if (status === "done" && raw.status !== "done") {
      const points = { S: 2, M: 5, L: 8 }[t.estimate as "S" | "M" | "L"] ?? 1;
      telemetry().metric("task.points_closed", points, {
        task_id: id, actor, estimate: t.estimate || "none", task_type: t.type ?? "",
        cycle_days: t.created_at ? Math.round((Date.now() - Date.parse(t.created_at)) / 864000) / 10 : 0,
      });
    }
    await this.notifyWatchers(id, `task ${id} → ${status}`);
    if ((status === "done" || status === "in_review") && raw.status !== status) {
      await this.unblockDependents(id, actor, raw.status);
    }
    return { id, status };
  }

  /** gh-571: explicit blocked → open transition. Refuses unless the task is
   *  stored `blocked` and has zero unfinished dependency blockers. */
  async reopenTask(id: string, actor: string, reason?: string) {
    return this.dependencyTransaction(store => store.reopenTaskAtomic(id, actor, reason));
  }

  private async reopenTaskAtomic(id: string, actor: string, reason?: string) {
    const t = await this.getTask(id);
    if (!t) return { error: `task ${id} not found` };
    const [raw] = await this.sql<{ status: TaskStatus }[]>`SELECT status FROM tasks WHERE id=${id}`;
    const remaining = t.unfinished_blockers as string[];
    if (remaining.length) {
      return { error: `task ${id} still has unfinished blockers: ${remaining.join(", ")}`, unfinished_blockers: remaining };
    }
    if (raw.status !== "blocked") return { error: `task ${id} is ${raw.status}, not blocked — reopen only moves blocked → open` };
    await this.sql`UPDATE tasks SET status='open', updated_at=now() WHERE id=${id} AND status='blocked'`;
    await this.log("task", id, "status:open", actor, { from: "blocked", reopened: true, ...(reason ? { reason } : {}) });
    await this.notifyWatchers(id, `task ${id} reopened (blocked → open) by ${actor}${reason ? `: ${reason}` : ""}`);
    const [priorBlocked] = await this.sql<{ id?: string }[]>`
      SELECT id FROM artifacts WHERE task_id=${id} AND kind='blocked' ORDER BY created_at DESC, id DESC LIMIT 1`;
    const note = formatBlockerResolvedArtifact({
      blockerId: "manual reopen",
      actor,
      reopened: true,
      evidenceSummary: reason ?? null,
      priorBlockedArtifactId: priorBlocked?.id ?? null,
    });
    await this.postArtifact({ task_id: id, agent_id: "underwright", kind: "note", title: note.title, content: note.content });
    return { ...(await this.getTask(id)), reopened: true };
  }

  async updateTask(id: string, patch: Partial<CreateTaskArgs>, actor: string) {
    return this.dependencyTransaction(store => store.updateTaskAtomic(id, patch, actor));
  }

  private async updateTaskAtomic(id: string, patch: Partial<CreateTaskArgs>, actor: string) {
    const t = await this.getTask(id);
    if (!t) return { error: `task ${id} not found` };
    const [raw] = await this.sql<{ status: TaskStatus }[]>`SELECT status FROM tasks WHERE id=${id}`;
    const hadUnfinished = (t.unfinished_blockers as string[]).length > 0;
    const sets: string[] = [];
    const vals: any[] = [];
    for (const k of ["title", "description", "spec_ref", "type", "severity", "estimate", "priority", "cluster"] as const) {
      if (patch[k] !== undefined) { sets.push(`${k}=$${vals.length + 2}`); vals.push(patch[k]); }
    }
    if (patch.ac_ids !== undefined) { sets.push(`ac_ids=$${vals.length + 2}`); vals.push(JSON.stringify(patch.ac_ids)); }
    if (patch.blocked_by !== undefined) {
      const resolved = await this.resolveDependencyRefs(patch.blocked_by);
      if (resolved.error) return { error: resolved.error };
      const invalid = await this.validateDependencies(id, resolved.blockers);
      if (invalid) return { error: invalid };
      await this.replaceDependencies(id, resolved.blockers);
    }
    if (!sets.length && patch.blocked_by === undefined) return { id, unchanged: true };
    await this.sql.unsafe(`UPDATE tasks SET ${[...sets, "updated_at=now()"].join(",")} WHERE id=$1`, [id, ...vals]);
    await this.log("task", id, "updated", actor, patch);
    // gh-571: a stored-blocked task re-evaluates on any blocked_by patch, even
    // when it had zero edges — otherwise a dep-free blocked task can never reopen.
    if (patch.blocked_by !== undefined && (hadUnfinished || raw.status === "blocked") && raw.status !== "done") {
      const updatedType = patch.type ?? t.type;
      const remaining = (await this.dependencies(id, raw.status, updatedType)).unfinished_blockers;
      if (remaining.length === 0) {
        let reopened = false;
        if (raw.status === "blocked" && shouldReopenOnDepSatisfied(loadPolicy())) {
          await this.sql`UPDATE tasks SET status='open', updated_at=now() WHERE id=${id} AND status='blocked'`;
          reopened = true;
        }
        if (raw.status === "open" || reopened) {
          await this.log("task", id, "unblocked", actor, {
            cleared_blockers: true,
            unfinished_blockers: [],
            ...(reopened ? { reopened: true } : {}),
          });
          await this.notifyWatchers(id, `task ${id} unblocked${reopened ? " (reopened → open)" : ""}: dependencies cleared by ${actor}`);
          const [priorBlocked] = await this.sql<{ id?: string }[]>`
            SELECT id FROM artifacts WHERE task_id=${id} AND kind='blocked' ORDER BY created_at DESC, id DESC LIMIT 1`;
          const note = formatBlockerResolvedArtifact({
            blockerId: "dependencies cleared",
            actor,
            reopened,
            priorBlockedArtifactId: priorBlocked?.id ?? null,
          });
          await this.postArtifact({ task_id: id, agent_id: "underwright", kind: "note", title: note.title, content: note.content });
        }
      }
    }
    return this.getTask(id);
  }

  async linkTask(id: string, spec_ref: string) {
    const t = await this.getTask(id);
    if (!t) return { error: `task ${id} not found` };
    await this.sql`UPDATE tasks SET spec_ref=${spec_ref}, updated_at=now() WHERE id=${id}`;
    await this.log("task", id, "linked", "sync", { spec_ref });
    return { id, spec_ref };
  }

  /** gh-321: re-key a task, preserving history — clone the row under the new
   *  id, reparent every task-scoped table, then drop the old key. Multi-repo
   *  sync uses this to free a collided gh-N back to the primary repo. */
  async renameTask(oldId: string, newId: string, actor: string): Promise<any> {
    if (oldId === newId) return { error: 'same task id' };
    return this.atomic(async s => {
      // gh-737: this rewrites task_dependencies AND node_workers. Taking them
      // row-by-row (deps first) inverted nodeTransaction's order and
      // deadlocked github_sync against node worker writes; lock both up
      // front in the canonical order instead.
      await s.sql.unsafe(lockTablesSql(['node_workers', 'task_dependencies']));
      if (!(await s.nodeQuery('SELECT id FROM tasks WHERE id=?', [oldId]))[0]) return { error: `task ${oldId} not found` };
      if ((await s.nodeQuery('SELECT id FROM tasks WHERE id=?', [newId]))[0]) return { error: `task ${newId} already exists` };
      await s.nodeQuery(`INSERT INTO tasks (id,title,description,spec_ref,ac_ids,type,severity,estimate,cluster,review_of,review_kind,status,priority,ownership,created_by,created_at,updated_at)
        SELECT ?,title,description,spec_ref,ac_ids,type,severity,estimate,cluster,review_of,review_kind,status,priority,ownership,created_by,created_at,updated_at FROM tasks WHERE id=?`, [newId, oldId]);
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
      ]) await s.nodeQuery(sql, [newId, oldId]);
      await s.nodeQuery('DELETE FROM tasks WHERE id=?', [oldId]);
      await s.log('task', newId, 'renamed', actor, { from: oldId });
      return { id: newId, from: oldId };
    });
  }

  /** gh-286 reconciliation — see SqliteStore.reconcileInReview. */
  async reconcileInReview(actor = "sweeper") {
    return this.atomic(tx => tx.reconcileInReviewAtomic(actor));
  }

  private async reconcileInReviewAtomic(actor: string) {
    const rows = await this.sql.unsafe(
      `UPDATE tasks AS t SET status='blocked', updated_at=now()
       WHERE t.status='in_review' AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.task_id=t.id) AND ${undeliveredSql("pg")}
       RETURNING id`,
    );
    const ids = rows.map((r: any) => r.id as string);
    for (const id of ids) {
      await this.log("task", id, "reconciled", actor, { from: "in_review", to: "blocked", reason: "no completion evidence" });
      await this.notifyWatchers(id, `task ${id} → blocked (in_review without completion evidence)`);
    }
    return { reconciled: ids };
  }

  async listTaskIds(status: TaskStatus) {
    return (await this.sql`SELECT id FROM tasks WHERE status=${status}`).map(r => r.id as string);
  }

  async listTasks(status?: TaskStatus) {
    const rows = await this.sql`SELECT id, title, status, priority, spec_ref FROM tasks ORDER BY priority, created_at`;
    const tasks = await Promise.all(rows.map(async t => ({ ...t, ...await this.dependencies(t.id, t.status, t.type) })));
    return tasks.filter(t => !status || t.status === status);
  }

  async claimTask(taskId: string, agentId: string, ttlSeconds = 1800, scope: object = {}) {
    return this.dependencyTransaction(store => store.claimTaskAtomic(taskId, agentId, ttlSeconds, scope));
  }

  private async claimTaskAtomic(taskId: string, agentId: string, ttlSeconds = 1800, scope: object = {}) {
    const task = await this.getTask(taskId);
    if (!task) return { error: `task ${taskId} not found` };
    if (task.status === "done") return { error: `task ${taskId} is already done` };
    const claim = task.claim;
    if (claim && new Date(claim.lease_expires) > new Date() && claim.agent_id !== agentId) {
      return { error: `task ${taskId} is claimed by ${claim.agent_id} until ${claim.lease_expires}` };
    }

    if (task.unfinished_blockers.length) {
      return { error: `task ${taskId} is blocked by unfinished tasks: ${task.unfinished_blockers.join(", ")}` };
    }

    const dor = evaluateDoR(task, loadPolicy());
    if (!dor.ready) {
      return { error: `task ${taskId} is not ready to claim: ${dor.missing.join("; ")}. Triage it first (update_task).` };
    }

    if (task.type === "review" && task.review_of && claim?.agent_id !== agentId) {
      const independence = reviewIndependenceError(agentId, await this.implementerOf(task.review_of), task.review_of);
      if (independence) return { error: independence };
    }

    const expires = new Date(Date.now() + ttlSeconds * 1000);
    await this.sql`
      INSERT INTO claims (task_id, agent_id, lease_expires, scope) VALUES (${taskId},${agentId},${expires},${this.sql.json(scope)})
      ON CONFLICT(task_id) DO UPDATE SET agent_id=EXCLUDED.agent_id, lease_expires=EXCLUDED.lease_expires, scope=EXCLUDED.scope`;
    await this.sql`UPDATE tasks SET status='claimed', updated_at=now() WHERE id=${taskId}`;
    await this.log("task", taskId, "claimed", agentId, { ttlSeconds, scope });

    // Auto-lock the task's declared ownership paths — dedupe below task level.
    const paths = (task.ownership as any)?.paths ?? [];
    if (paths.length) {
      const lr = await this.claimResources(paths, agentId, taskId, ttlSeconds);
      if ((lr as any).error) return { task_id: taskId, agent_id: agentId, lease_expires: expires.toISOString(), warning: `claimed task but resource locks conflict: ${JSON.stringify((lr as any).conflicts)}` };
    }
    return { task_id: taskId, agent_id: agentId, lease_expires: expires.toISOString() };
  }

  async claimResources(resources: string[], agentId: string, taskId?: string, ttlSeconds = 1800) {
    const conflicts = (await this.checkLocks(resources)).filter((l: any) => l.agent_id !== agentId);
    if (conflicts.length) return { error: "locked", conflicts };
    const expires = new Date(Date.now() + ttlSeconds * 1000);
    for (const r of resources) {
      await this.sql`INSERT INTO locks (resource, agent_id, task_id, lease_expires) VALUES (${r},${agentId},${taskId ?? null},${expires})
        ON CONFLICT(resource) DO UPDATE SET agent_id=EXCLUDED.agent_id, task_id=EXCLUDED.task_id, lease_expires=EXCLUDED.lease_expires`;
    }
    await this.log("locks", resources.join(","), "claimed", agentId, { task_id: taskId, ttlSeconds });
    return { claimed: resources, lease_expires: expires.toISOString() };
  }

  async releaseResources(resources: string[], agentId: string) {
    for (const r of resources) {
      await this.sql`DELETE FROM locks WHERE resource=${r} AND agent_id=${agentId}`;
    }
    await this.log("locks", resources.join(","), "released", agentId);
    return { released: resources };
  }

  async checkLocks(resources: string[]) {
    if (!resources.length) return [];
    return this.sql`SELECT * FROM locks WHERE resource = ANY(${resources}) AND lease_expires > now()`;
  }

  async releaseTask(taskId: string, agentId: string, scoped = false) {
    return this.sql.begin(async sql => {
      const tx = new PgStore(sql as unknown as postgres.Sql);
      return tx.releaseTaskAtomic(taskId, agentId, scoped);
    });
  }

  private async releaseTaskAtomic(taskId: string, agentId: string, scoped = false) {
    const [claim] = await this.sql<any[]>`SELECT agent_id FROM claims WHERE task_id=${taskId}`;
    if (!claim) return { error: `task ${taskId} is not claimed` };
    if (claim.agent_id !== agentId) return { error: `task ${taskId} is claimed by ${claim.agent_id}` };
    await this.sql`DELETE FROM claims WHERE task_id=${taskId}`;
    // Release the lease without undoing an explicit blocked/review transition.
    await this.sql`UPDATE tasks SET status='open', updated_at=now() WHERE id=${taskId} AND status='claimed'`;
    await this.log("task", taskId, "released", agentId);
    const dispatched = scoped ? undefined : await this.dispatchNext(agentId, taskId, "release");
    return { released: taskId, ...(dispatched ? { dispatched } : {}) };
  }

  async renewLease(taskId: string, agentId: string, ttlSeconds = 1800) {
    const [claim] = await this.sql<any[]>`SELECT agent_id FROM claims WHERE task_id=${taskId}`;
    if (!claim || claim.agent_id !== agentId) return { error: `task ${taskId} not claimed by ${agentId}` };
    const expires = new Date(Date.now() + ttlSeconds * 1000);
    await this.sql`UPDATE claims SET lease_expires=${expires} WHERE task_id=${taskId}`;
    return { task_id: taskId, lease_expires: expires.toISOString() };
  }

  async sweepExpiredClaims() {
    const { reclaimed, notifications } = await this.sql.begin(async sql => {
      // DELETE locks the expired rows: a concurrent renewal/reclaim is checked
      // before deletion, and another sweeper cannot publish the same expiry.
      const expired = await sql`DELETE FROM claims WHERE lease_expires <= now() RETURNING *`;
      const notes: { task_id: string; title: string; agent_id: string; reopened: boolean; lease_expires: string | Date }[] = [];
      for (const claim of expired) {
        const reopened = await sql`
          UPDATE tasks SET status='open', updated_at=now()
          WHERE id=${claim.task_id} AND status='claimed' RETURNING id`;
        const [taskRow] = await sql<{ title: string }[]>`SELECT title FROM tasks WHERE id=${claim.task_id}`;
        await new PgStore(sql as unknown as postgres.Sql).log("task", claim.task_id, "lease_expired", "lease-sweeper",
          { agent_id: claim.agent_id, lease_expires: claim.lease_expires, reopened: reopened.length > 0 });
        const body = `task ${claim.task_id} lease expired (${claim.agent_id})${reopened.length ? " → open" : ""}`;
        await sql`
          INSERT INTO messages (to_agent, from_agent, task_id, body)
          SELECT agent_id, 'underwright', task_id, ${body} FROM watches WHERE task_id=${claim.task_id}`;
        notes.push({
          task_id: claim.task_id as string,
          title: taskRow?.title ?? "",
          agent_id: claim.agent_id as string,
          reopened: reopened.length > 0,
          lease_expires: claim.lease_expires,
        });
      }
      return { reclaimed: expired.map(claim => claim.task_id as string), notifications: notes };
    });
    if (notifications.length > 0) {
      const policy = loadPolicy();
      for (const n of notifications) {
        await sendHumanNotification({ event: "claim_reclaimed", ...n }, policy);
      }
    }
    return { reclaimed };
  }

  async postArtifact(a: { task_id?: string; agent_id: string; kind: string; title?: string; content: string }) {
    if (!isArtifactKind(a.kind)) return { error: `unknown artifact kind: ${a.kind}` };
    return this.atomic(tx => tx.postArtifactAtomic(a));
  }

  private async postArtifactAtomic(a: { task_id?: string; agent_id: string; kind: string; title?: string; content: string }) {
    const id = `art-${randomUUID().slice(0, 8)}`;
    await this.sql`INSERT INTO artifacts (id, task_id, agent_id, kind, title, content)
      VALUES (${id},${a.task_id ?? null},${a.agent_id},${a.kind},${a.title ?? ""},${a.content})`;
    const action = a.kind === "blocked" ? "blocked" : "posted";
    await this.log("artifact", id, action, a.agent_id, { task_id: a.task_id, kind: a.kind });
    if (a.kind === "blocked" && a.task_id) {
      await this.log("task", a.task_id, "blocked", a.agent_id, { artifact_id: id });
      await this.notifyWatchers(a.task_id, `task ${a.task_id} escalation: blocked artifact ${id}`);
    }
    return { id };
  }

  /** Append a progress event to the task ledger (gh-112). Idempotent by
   *  operation_id: a retried write with the same payload returns the prior
   *  row, a reused operation_id with a different payload is an error. */
  async recordProgress(a: { task_id: string; agent_id: string; status: string; summary: string; details?: string; operation_id?: string; job_id?: string; attempt_id?: string }) {
    if (!a.summary?.trim()) return { error: "summary is required" };
    if (a.summary.length > 500) return { error: "summary exceeds 500 characters" };
    if (a.details && a.details.length > 20000) return { error: "details exceeds 20000 characters" };
    if (!(LEDGER_STATUSES as readonly string[]).includes(a.status)) return { error: `unknown ledger status: ${a.status}` };
    const op = a.operation_id ?? `op-${randomUUID().slice(0, 8)}`;
    return this.sql.begin(async sql => {
      const [prior] = await sql<any[]>`SELECT * FROM task_ledger WHERE operation_id = ${op}`;
      if (prior) {
        const same = prior.task_id === a.task_id && prior.agent_id === a.agent_id && prior.status === a.status
          && prior.summary === a.summary && prior.details === (a.details ?? "")
          && prior.job_id === (a.job_id ?? null) && prior.attempt_id === (a.attempt_id ?? null);
        if (!same) throw new Error("operation_id already used with different input");
        return prior;
      }
      const [task] = await sql<any[]>`SELECT status FROM tasks WHERE id = ${a.task_id}`;
      if (!task) throw new Error(`task ${a.task_id} not found`);
      if (task.status === "done") throw new Error(`task ${a.task_id} is completed; ledger is closed`);
      const [claim] = await sql<any[]>`SELECT agent_id FROM claims WHERE task_id = ${a.task_id}`;
      if (claim && claim.agent_id !== a.agent_id) throw new Error(`task ${a.task_id} is claimed by ${claim.agent_id}`);
      const [row] = await sql<any[]>`INSERT INTO task_ledger (operation_id, task_id, agent_id, job_id, attempt_id, status, summary, details, created_at)
        VALUES (${op},${a.task_id},${a.agent_id},${a.job_id ?? null},${a.attempt_id ?? null},${a.status},${a.summary},${a.details ?? ""},${new Date().toISOString()}) RETURNING *`;
      await sql`INSERT INTO events (entity_type, entity_id, action, actor, data) VALUES ('task',${a.task_id},'ledger',${a.agent_id},${sql.json({ operation_id: op, status: a.status, job_id: a.job_id ?? null })})`;
      return row;
    }).catch((e: Error) => ({ error: e.message }));
  }

  async listLedger(taskId: string, limit = 20) {
    return this.sql<any[]>`SELECT operation_id, task_id, agent_id, job_id, attempt_id, status, summary, details, created_at FROM task_ledger WHERE task_id = ${taskId} ORDER BY created_at DESC, operation_id DESC LIMIT ${Math.max(1, Math.min(limit, 500))}`;
  }

  async importSpecKit(a: ImportSpecKitArgs) {
    return importSpecKit(this, a);
  }

  async reportEvidence(a: { task_id: string; agent_id: string; kind: string; command?: string; exit_code?: number; output?: string; ac_ids?: string[] }) {
    if (!EVIDENCE_KINDS.includes(a.kind)) return { error: `unknown evidence kind ${a.kind}` };
    return this.atomic(tx => tx.reportEvidenceAtomic(a));
  }

  private async reportEvidenceAtomic(a: { task_id: string; agent_id: string; kind: string; command?: string; exit_code?: number; output?: string; ac_ids?: string[] }) {
    const id = `ev-${randomUUID().slice(0, 8)}`;
    await this.sql`INSERT INTO evidence (id, task_id, agent_id, kind, command, exit_code, output, ac_ids)
      VALUES (${id},${a.task_id},${a.agent_id},${a.kind},${a.command ?? ""},${a.exit_code ?? null},${a.output ?? ""},${this.sql.json(a.ac_ids ?? [])})`;
    await this.log("evidence", id, "reported", a.agent_id, { task_id: a.task_id, kind: a.kind });
    const note = formatEvidenceNotification(a);
    if (note) await this.notifyWatchers(a.task_id, note);
    if (a.kind !== "coverage") return { id };
    const coverage = parseCoverage(a.output ?? "");
    return coverage
      ? { id, coverage }
      : { id, warning: "coverage output could not be parsed (expected vitest table, JSON summary, or a percentage)" };
  }

  async listArtifacts(taskId: string) {
    return this.sql`SELECT * FROM artifacts WHERE task_id=${taskId} ORDER BY created_at`;
  }

  async getEvidence(taskId: string) {
    const rows = await this.sql<any[]>`SELECT * FROM evidence WHERE task_id=${taskId} ORDER BY created_at`;
    return rows.map((r) => (r.kind === "coverage" ? { ...r, coverage: parseCoverage(r.output ?? "") } : r));
  }

  async completeTask(taskId: string, agentId: string, scoped = false) {
    const res = await this.dependencyTransaction(store => store.completeTaskAtomic(taskId, agentId, scoped));
    if (res && res._notify) {
      const { _notify, ...publicRes } = res;
      await sendHumanNotification(_notify, loadPolicy());
      return publicRes;
    }
    return res;
  }

  private async completeTaskAtomic(taskId: string, agentId: string, scoped = false) {
    const task = await this.getTask(taskId);
    if (!task) return { error: `task ${taskId} not found` };
    if (task.status === "done") return { completed: taskId };
    const claim = task.claim;
    if (claim && claim.agent_id !== agentId) return { error: `task ${taskId} is claimed by ${claim.agent_id}` };
    const decisionGateErr = await this.decisionGateBlockAtomic(taskId, agentId, "complete_task");
    if (decisionGateErr) return { error: decisionGateErr };
    const rows = await this.getEvidence(taskId);
    const proven = new Set(rows.flatMap((r: any) => jsonbArray(r.ac_ids)));
    const acs = jsonbArray(task.ac_ids);
    const missing = acs.filter((ac) => !proven.has(ac));
    if (missing.length > 0) {
      return { error: `unproven acceptance criteria: ${missing.join(", ")}. Attach evidence citing these ac_ids.` };
    }
    if (acs.length === 0 && rows.length === 0) {
      return { error: "no evidence attached. Done requires proof." };
    }
    if (agentId === SWEEPER_ACTOR) {
      const gate = sweeperCompletionGate(task, acs);
      if (gate) return { error: gate };
    }

    const policy = loadPolicy();
    // gh-84 / gh-803: the DoR is the groom phase's exit gate (see groom.ts).
    if (task.type === GROOM_TYPE) {
      const groomSubjectRows = [];
      for (const id of groomSubjects(task)) groomSubjectRows.push(await this.getTask(id));
      const tasksById = await indexBlockerChainAsync(groomSubjectRows, id => this.getTask(id));
      const groomGate = groomExitGate(task, groomSubjectRows, policy, { nodes: dorNodesFromRows(await this.nodeQuery(DOR_NODES_SQL)), tasksById });
      if (groomGate) return { error: groomGate };
    }
    const rubric = getRubric(repoFromSpecRef(task.spec_ref), policy);
    const artifacts = await this.listArtifacts(taskId);
    const dod = evaluateDoD({
      task, evidence: rows, artifacts,
      claimAgent: claim?.agent_id ?? agentId, policy, rubric,
    });
    if (dod.blocked) {
      return { error: `definition of done not met (${task.type}): ${dod.missing.join("; ")}` };
    }

    await this.sql`UPDATE tasks SET status='done', updated_at=now() WHERE id=${taskId}`;
    await this.sql`DELETE FROM claims WHERE task_id=${taskId}`;
    await this.log("task", taskId, "completed", agentId, { dod: dod.missing });
    await this.notifyWatchers(taskId, `task ${taskId} → done`);
    await this.unblockDependents(taskId, agentId, task.status);
    await this.spawnRubricReview(task, rubric);
    const dispatched = scoped ? undefined : await this.dispatchNext(agentId, taskId, "complete");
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
  private async spawnRubricReview(task: any, rubric: RubricRule | undefined) {
    const review = rubric?.review;
    if (!review?.auto || task.type === "review") return;
    if (review.types && !review.types.includes(task.type)) return;
    const [open] = await this.sql`SELECT 1 FROM tasks WHERE review_of=${task.id} AND status<>'done' LIMIT 1`;
    if (open) return;
    const res = await this.createTaskAtomic({
      title: `Rubric review: ${String(task.title ?? task.id)}`.slice(0, 200),
      description: review.checklist ?? `Review the work completed on ${task.id} against the repo's rubric. Post a review artifact with a per-criterion verdict and evidence.`,
      spec_ref: task.spec_ref,
      type: "review",
      review_of: task.id,
      estimate: "M",
      ac_ids: ["ac1"],
      created_by: "rubric",
    }) as any;
    if (res?.error) await this.log("task", task.id, "review_spawn_failed", "rubric", { error: res.error });
    else await this.log("task", task.id, "review_spawned", "rubric", { review_id: res?.id });
  }

  private async taskRouteMeta(id: string) {
    const [row] = await this.sql<{ type: string; review_of: string | null; review_kind: string | null; spec_ref: string | null; subject_spec_ref?: string | null }[]>`
      SELECT t.type, t.review_of, t.review_kind, t.spec_ref, subj.spec_ref AS subject_spec_ref
      FROM tasks t LEFT JOIN tasks subj ON subj.id=t.review_of WHERE t.id=${id}`;
    return row ?? null;
  }

  private async autonomyPauseForRoute(meta: { spec_ref?: string | null; subject_spec_ref?: string | null } | null): Promise<"fleet" | "repo" | null> {
    if (autonomyPaused(await this.getAutonomyState("fleet"))) return "fleet";
    const repo = repoFromSpecRef(meta?.spec_ref) ?? repoFromSpecRef(meta?.subject_spec_ref);
    return repo && autonomyPaused(await this.getAutonomyState(repo)) ? "repo" : null;
  }

  private async implementerOf(subjectId: string): Promise<string | null> {
    const [completed] = await this.sql<{ actor: string }[]>`
      SELECT actor FROM events WHERE entity_type='task' AND entity_id=${subjectId} AND action='completed' ORDER BY id DESC LIMIT 1`;
    const [claim] = await this.sql<{ agent_id: string }[]>`SELECT agent_id FROM claims WHERE task_id=${subjectId}`;
    const [claimed] = await this.sql<{ actor: string }[]>`
      SELECT actor FROM events WHERE entity_type='task' AND entity_id=${subjectId} AND action='claimed' ORDER BY id DESC LIMIT 1`;
    const [artifact] = await this.sql<{ agent_id: string }[]>`
      SELECT agent_id FROM artifacts WHERE task_id=${subjectId} AND kind IN ('design','spec') ORDER BY created_at DESC LIMIT 1`;
    const [created] = await this.sql<{ created_by: string }[]>`SELECT created_by FROM tasks WHERE id=${subjectId}`;
    return implementerFromRecords({
      completedBy: completed?.actor,
      claimAgent: claim?.agent_id,
      lastClaimedBy: claimed?.actor,
      artifactAuthor: artifact?.agent_id,
      createdBy: created?.created_by,
    });
  }

  /** Assign the next open task. Review tasks go to a different harness than the implementer. */
  private async dispatchNext(agentId: string, excludeTaskId: string, trigger: "complete" | "release") {
    const policy = getDispatcherPolicy(loadPolicy());
    if (!policy.enabled) return null;
    const workload = await this.agentWorkload(agentId);
    const capped = overCap(workload, policy.max_tasks_per_agent);
    if (capped) {
      await this.log("task", excludeTaskId, "dispatch_capped", DISPATCHER_AGENT, {
        agent_id: agentId, workload, max: policy.max_tasks_per_agent, trigger,
      });
    }
    const candidates = await this.dispatchCandidates(excludeTaskId);
    const normals: string[] = [];
    let self: { task_id: string; agent_id: string } | null = null;
    for (const taskId of candidates) {
      const meta = await this.taskRouteMeta(taskId);
      if (await this.autonomyPauseForRoute(meta)) continue;
      if (meta?.type !== "review") {
        normals.push(taskId);
        continue;
      }
      const reviewer = chooseReviewer({
        implementer: meta.review_of ? await this.implementerOf(meta.review_of) : null,
        agents: (await this.knownAgentWorkloads()).filter((a) => !(capped && a.id === agentId)),
        max: policy.max_tasks_per_agent,
        requireDifferentHarness: policy.review.require_different_harness,
        preferStronger: policy.review.prefer_stronger,
        requireTierFloor: policy.review.require_tier_floor,
        designReview: meta.review_kind === "design",
      });
      if (!reviewer || (self && reviewer === agentId)) continue;
      const claimed = await this.claimTaskAtomic(taskId, reviewer) as { error?: string };
      if (claimed.error) continue;
      await this.sendMessage(reviewer, DISPATCHER_AGENT, nextTaskMessage(taskId), taskId);
      await this.log("task", taskId, "dispatched", DISPATCHER_AGENT, {
        agent_id: reviewer, trigger, from_task: excludeTaskId, review: true,
      });
      if (reviewer === agentId) self = { task_id: taskId, agent_id: agentId };
    }
    if (self || capped) return self;
    // gh-755: an agent on a paused/draining node finishes what it holds and is
    // not handed a next task.
    if ((await this.agentsOutOfRotation())(agentId)) {
      await this.log("task", excludeTaskId, "dispatch_node_parked", DISPATCHER_AGENT, { agent_id: agentId, trigger });
      return null;
    }
    for (const taskId of normals) {
      const claimed = await this.claimTaskAtomic(taskId, agentId) as { error?: string };
      if (claimed.error) continue;
      await this.sendMessage(agentId, DISPATCHER_AGENT, nextTaskMessage(taskId), taskId);
      await this.log("task", taskId, "dispatched", DISPATCHER_AGENT, { agent_id: agentId, trigger, from_task: excludeTaskId });
      return { task_id: taskId, agent_id: agentId };
    }
    return null;
  }

  private async agentWorkload(agentId: string) {
    const [row] = await this.sql<[{ n: number }]>`
      SELECT (
        (SELECT COUNT(*)::int FROM claims WHERE agent_id = ${agentId}) +
        (SELECT COUNT(DISTINCT entity_id)::int FROM events
          WHERE entity_type = 'task' AND action = 'completed' AND actor = ${agentId})
      ) AS n`;
    return Number(row?.n ?? 0);
  }

  private async dispatchCandidates(excludeTaskId: string) {
    const now = new Date();
    const rows = await this.sql<{ id: string }[]>`
      SELECT t.id FROM tasks t
      WHERE t.status = 'open' AND t.id <> ${excludeTaskId}
        AND (t.spec_ref IS NULL OR substr(t.spec_ref, 1, 10) <> 'uw-mirror:')
        AND NOT EXISTS (
          SELECT 1 FROM task_dependencies d
          JOIN tasks b ON b.id = d.blocker_id
          WHERE d.task_id = t.id AND b.status <> 'done'
        )
        AND NOT EXISTS (
          SELECT 1 FROM claims c WHERE c.task_id = t.id AND c.lease_expires > ${now}
        )
      ORDER BY t.priority ASC, t.created_at ASC, t.id ASC`;
    return rows.map((row) => row.id);
  }

  private async staleNextTasks(idleMinutes: number) {
    const rows = await this.sql<any[]>`
      SELECT m.id, m.to_agent, m.task_id, m.body FROM messages m
      WHERE m.from_agent = ${DISPATCHER_AGENT}
        AND m.body LIKE 'your next task: %'
        AND m.created_at <= now() - make_interval(mins => ${idleMinutes}::int)
        AND NOT EXISTS (
          SELECT 1 FROM events e
          WHERE e.entity_type = 'message'
            AND e.entity_id = m.id::text
            AND e.action IN ('dispatch_idle', 'reassigned')
        )
      ORDER BY m.id
      FOR UPDATE OF m SKIP LOCKED`;
    return rows.flatMap((row) => {
      const taskId = (row.task_id as string | null) || taskIdFromNextTaskMessage(row.body);
      if (!taskId) return [];
      return [{ messageId: String(row.id), assignee: row.to_agent as string, taskId }];
    });
  }

  private async rawClaim(taskId: string) {
    const [row] = await this.sql<any[]>`
      SELECT t.status AS status, c.agent_id AS claim_agent, c.lease_expires AS lease_expires
      FROM tasks t LEFT JOIN claims c ON c.task_id = t.id WHERE t.id = ${taskId}`;
    if (!row) return null;
    return {
      status: row.status as string,
      claimAgent: (row.claim_agent ?? null) as string | null,
      leaseExpires: row.lease_expires ?? null,
    };
  }

  /** gh-487: upsert one seat's observed state; a real transition logs the
   *  matching seat.* outbox event exactly once — steady-state writes emit
   *  nothing, and a first sighting establishes the baseline silently. */
  async recordSeatState(input: SeatStateInput): Promise<SeatStateResult> {
    const account = input.account ?? "";
    const node = input.node ?? "";
    const now = new Date().toISOString();
    const observedAt = input.observed_at ?? now;
    const prior = (
      await this.nodeQuery(
        "SELECT state FROM seat_states WHERE provider=? AND account_key=? AND seat=? AND node=?",
        [input.provider, account, input.seat, node],
      ) as { state: string }[]
    )[0]?.state ?? null;
    await this.nodeQuery(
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
      await this.log("seat", seatId, action, actor, {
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
      await this.nodeQuery(
        "SELECT returns_at FROM seat_return_estimates WHERE provider=? AND account_key=? AND seat=? AND node=?",
        [input.provider, account, input.seat, node],
      ) as { returns_at: string }[]
    )[0]?.returns_at ?? null;
    if (returnsAt && !isLiveSeatState(input.state)) {
      await this.nodeQuery(
        `INSERT INTO seat_return_estimates(provider,account_key,seat,node,returns_at,confidence,observed_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(provider,account_key,seat,node) DO UPDATE SET returns_at=excluded.returns_at,
           confidence=excluded.confidence, observed_at=excluded.observed_at, updated_at=excluded.updated_at`,
        [input.provider, account, input.seat, node, returnsAt, confidence, observedAt, now],
      );
      if (returnsAt !== priorEta) {
        await this.log("seat", seatId, "returning", actor, {
          provider: input.provider, account: input.account ?? null, seat: input.seat, node: input.node ?? null,
          to_state: input.state, returns_at: returnsAt, confidence, observed_at: observedAt,
        });
      }
    } else if (priorEta) {
      await this.nodeQuery(
        "DELETE FROM seat_return_estimates WHERE provider=? AND account_key=? AND seat=? AND node=?",
        [input.provider, account, input.seat, node],
      );
      if (isLiveSeatState(input.state)) {
        await this.log("seat", seatId, "returned", actor, {
          provider: input.provider, account: input.account ?? null, seat: input.seat, node: input.node ?? null,
          to_state: input.state, was_returns_at: priorEta, observed_at: observedAt,
        });
      }
    }
    await this.syncSeatRemediation(input, account, node, observedAt);
    return { prior, state: input.state, event: action ? `seat.${action}` : null };
  }

  /** gh-488: an expired seat is a fixable human task — keep exactly one open
   *  seat-auth task per seat identity while it reports expired, and close it
   *  with an evidence artifact when the seat reports anything else. */
  private async syncSeatRemediation(input: SeatStateInput, account: string, node: string, observedAt: string) {
    const identity = `${input.provider}:${account}:${input.seat}:${node}`;
    const title = `seat-auth: ${input.provider}/${account || "-"}/${input.seat}${node ? ` @ ${node}` : ""}`;
    const open = (await this.nodeQuery(
      "SELECT id FROM tasks WHERE title=? AND status IN ('open','claimed','in_review','blocked')", [title],
    )) as { id: string }[];
    const actor = input.actor ?? "metewright-ship";
    if (input.state === "expired") {
      if (open.length) return;
      await this.createTask({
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
      await this.setTaskStatus(t.id, "done", actor);
      await this.postArtifact({
        task_id: t.id, agent_id: actor, kind: "note", title: "seat recovered",
        content: `Seat \`${identity}\` now reports \`${input.state}\` (observed ${observedAt}); closing remediation task.`,
      });
    }
  }

  /** gh-487: accept one metewright.observation-batch.v1 payload. Dedups by
   *  idempotency_key so a retried ship lands each observation once; seat_state
   *  signals flow through recordSeatState for transition events. */
  async ingestObservations(batch: { node?: string | null; observations?: any[]; actor?: string }): Promise<{
    accepted: number; duplicates: number; seat_events: number;
  }> {
    let accepted = 0, duplicates = 0, seat_events = 0;
    const now = new Date().toISOString();
    for (const obs of batch.observations ?? []) {
      const key = obs?.idempotency_key;
      if (typeof key === "string" && key) {
        const seen = (await this.nodeQuery("SELECT 1 AS x FROM observation_keys WHERE idempotency_key=?", [key])).length > 0;
        if (seen) { duplicates++; continue; }
        await this.nodeQuery("INSERT INTO observation_keys(idempotency_key, received_at) VALUES (?,?)", [key, now]);
      }
      accepted++;
      const identity = obs?.identity ?? {};
      const node = identity?.observer?.node ?? batch.node ?? null;
      // gh-436: journal every accepted observation — see store.ts.
      const jid = (typeof obs?.observation_id === "string" && obs.observation_id) ? obs.observation_id
        : (typeof key === "string" && key) ? key : nodeHash(JSON.stringify(obs));
      const obsDoc = JSON.stringify(obs);
      await this.nodeQuery(
        "INSERT INTO observation_journal(id,signal_type,provider,seat,observed_at,received_at,doc) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
        [jid, obs?.signal?.type ?? null, identity?.provider ?? null, identity?.seat ?? null, obs?.observed_at ?? null, now, obsDoc],
      );
      // gh-560: latest-observation projection for every signal type — see store.ts.
      await this.nodeQuery(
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
        // gh-560: real percent for absolute-unit rows; `used` verbatim only for
        // legacy percent-shaped facts with no limit — see store.ts.
        const percentUsed = used != null && limit != null && limit > 0 ? (used / limit) * 100 : used;
        await this.nodeQuery(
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
      const result = await this.recordSeatState({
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

  /** Write (or refresh) one provider_quota exhaustion row. */
  private async markQuotaExhausted(key: string, resetsAt: string, jobId: string, kind: string) {
    await this.nodeQuery(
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
  private async quotaFailover(jobId: string, job: any, spec: any, env: Record<string, unknown>, deadSeat: string | null, nextSeat: string): Promise<boolean> {
    if (job?.type === "node" && spec?.kind !== "launch-agent") return false;
    if (job?.type !== "node" && !(spec?.executable && typeof spec?.prompt === "string")) return false;
    const dedupe = `failover:${jobId}`;
    const existing = ((await this.nodeQuery("SELECT id FROM jobs WHERE dedupe_key=? AND status IN ('queued','running')", [dedupe])) as { id: string }[])[0];
    if (existing) return true; // already failovered — still suppress the provider mark
    const nextSpec = JSON.stringify({ ...spec, env: failoverEnv(env, deadSeat, nextSeat) });
    const id = `job-${randomUUID().slice(0, 8)}`;
    if (job?.type === "node") {
      await this.nodeQuery(
        `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,agent_spec,dedupe_key,retry_of)
         VALUES (?,?,?,'node','',?,?,?,?,?)`,
        [id, job.task_id ?? null, job.agent_id ?? null, job.target_node_id ?? null, nextSpec, nextSpec, dedupe, jobId],
      );
    } else {
      await this.nodeQuery(
        `INSERT INTO jobs (id,task_id,agent_id,type,command,host,target_agent_id,agent_spec,dedupe_key,retry_of)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [id, job?.task_id ?? null, job?.agent_id ?? null, "agent", job?.command ?? "", job?.host ?? null, job?.target_agent_id ?? null, nextSpec, dedupe, jobId],
      );
    }
    await this.log("job", id, "quota_failover", "health-monitor", { source_job_id: jobId, seat: seatNameOf(nextSeat), harness: spec?.harness ?? spec?.payload?.harness ?? null });
    return true;
  }

  /** Provider-level quota exhaustion observed from a finished job's result.
   *  Quota is per-account: a rate-limit or billing failure marks the provider
   *  exhausted fleet-wide until resets_at (parsed or a class default);
   *  a successful job clears the mark — the provider proved itself alive.
   *  gh-191: with a seat roster in policy, the dead seat is marked alone
   *  ('provider:seat') and the job is failovered onto the next untried seat;
   *  the provider-level mark lands only when the whole roster is spent — a
   *  dead seat must not read as a dead provider. */
  private async observeProviderOutcome(jobId: string, agentId: string | null | undefined, status: string, result: string | null, nodeId?: string) {
    const job = ((await this.nodeQuery("SELECT agent_spec,node_spec,type,task_id,agent_id,target_node_id,host,target_agent_id,command,attempt_id,finished_at,started_at FROM jobs WHERE id=?", [jobId])) as any[])[0];
    let spec: any = null;
    try { spec = JSON.parse(job?.agent_spec || job?.node_spec || "null"); } catch { /* non-JSON spec */ }
    const provider = spec?.harness ?? spec?.payload?.harness ?? agentId?.split("@")[0];
    if (!provider) return;
    if (status === "done") {
      await this.nodeQuery("DELETE FROM provider_quota WHERE provider=? OR provider LIKE ?", [provider, seatRowsLike(provider)]);
      if (nodeId) await this.nodeQuery("DELETE FROM harness_health WHERE node_id=? AND harness=?", [nodeId, provider]);
      return;
    }
    if (status !== "failed") return;
    // gh-800: count identical environment signatures. Hook outcomes never
    // reach here; a UW-RESULT line means the harness actually ran.
    if (nodeId) await this.recordErrorSignature(nodeId, provider, result ?? "", jobId);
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
        if (deadSeat) await this.markQuotaExhausted(quotaRowKey(provider, deadSeat), resetsAt, jobId, kind);
        // The dead seat counts as tried for choosing the next one, even though
        // the failing job's env could not know it yet.
        const withDead = deadSeat ? { ...env, UW_SEATS_TRIED: [...triedSeatsOfEnv(env), deadSeat].join(",") } : env;
        const next = nextUntriedSeat(withDead, roster);
        if (next && await this.quotaFailover(jobId, job, spec, withDead, deadSeat, next)) return;
      }
      await this.markQuotaExhausted(provider, resetsAt, jobId, kind);
      return;
    }
    if (kind === "other") {
      if (!nodeId || /UW-RESULT/.test(result ?? "")) return;
      const runtime = (job?.started_at && job?.finished_at)
        ? (Date.parse(String(job.finished_at)) - Date.parse(String(job.started_at))) / 1000
        : null;
      if (typeof runtime !== "number" || runtime >= 60) return;
      const prior = ((await this.nodeQuery("SELECT other_strikes, last_error FROM harness_health WHERE node_id=? AND harness=?", [nodeId, provider])) as { other_strikes: number; last_error: string }[])[0];
      const otherStrikes = (prior?.other_strikes ?? 0) + 1;
      const lastError = (result ?? "").split("\n").map(l => l.trim()).filter(Boolean).pop()?.slice(0, 200) ?? "";
      const errorMatches = lastError === prior?.last_error;
      if (otherStrikes >= 3 && errorMatches) {
        const retryAt = new Date(Date.now() + 15 * 60_000).toISOString();
        await this.nodeQuery(
          `INSERT INTO harness_health(node_id,harness,state,other_strikes,retry_at,last_error,source_job_id,updated_at) VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT(node_id,harness) DO UPDATE SET state='broken', other_strikes=excluded.other_strikes, retry_at=excluded.retry_at,
             last_error=excluded.last_error, source_job_id=excluded.source_job_id, updated_at=excluded.updated_at`,
          [nodeId, provider, "broken", otherStrikes, retryAt, lastError, jobId, new Date().toISOString()],
        );
        await this.log("harness", provider, "broken", "health-monitor", { node_id: nodeId, strikes: otherStrikes, retry_at: retryAt, kind, job_id: jobId });
        telemetry().event("dispatch.seat_quarantined", { node_id: nodeId, harness: provider, strikes: otherStrikes });
        return;
      }
      await this.nodeQuery(
        `INSERT INTO harness_health(node_id,harness,state,other_strikes,last_error,source_job_id,updated_at) VALUES (?,?,'healthy',?,?,?,?)
         ON CONFLICT(node_id,harness) DO UPDATE SET other_strikes=excluded.other_strikes, last_error=excluded.last_error, source_job_id=excluded.source_job_id, updated_at=excluded.updated_at`,
        [nodeId, provider, otherStrikes, lastError, jobId, new Date().toISOString()],
      );
      return;
    }
    if (kind !== "auth" && kind !== "config") return;
    if (!nodeId || /UW-RESULT/.test(result ?? "")) return;
    const prior = ((await this.nodeQuery("SELECT strikes FROM harness_health WHERE node_id=? AND harness=?", [nodeId, provider])) as { strikes: number }[])[0];
    const strikes = (prior?.strikes ?? 0) + 1;
    const retryAt = new Date(Date.now() + Math.min(15 * 60_000 * Math.pow(2, Math.min(strikes - 1, 4)), 4 * 3_600_000)).toISOString();
    const lastError = (result ?? "").split("\n").map(l => l.trim()).filter(Boolean).pop()?.slice(0, 200) ?? "";
    await this.nodeQuery(
      `INSERT INTO harness_health(node_id,harness,state,strikes,retry_at,last_error,source_job_id,updated_at) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(node_id,harness) DO UPDATE SET state='broken', strikes=excluded.strikes, retry_at=excluded.retry_at,
         last_error=excluded.last_error, source_job_id=excluded.source_job_id, updated_at=excluded.updated_at`,
      [nodeId, provider, "broken", strikes, retryAt, lastError, jobId, new Date().toISOString()],
    );
    await this.log("harness", provider, "broken", "health-monitor", { node_id: nodeId, strikes, retry_at: retryAt, kind, job_id: jobId });
  }

  /** gh-556: snapshot of the capacity rows both providers read. SQL stays in
   *  the store; the provider implementations stay pure and backend-agnostic. */
  private async capacitySnapshot(now = Date.now()): Promise<CapacitySnapshot> {
    const policy = loadPolicy();
    const providerQuota = await this.nodeQuery(
      "SELECT provider, state, resets_at, observed_at FROM provider_quota WHERE state='exhausted'", [],
    ) as CapacitySnapshot["providerQuota"];
    // gh-566: seat return estimates join each seat row so a dead seat past
    // its ETA reads as retired evidence, and ride the reset pool through
    // returnEstimates — at ETA the gate reopens and dispatch retries the seat
    // rather than waiting for a poll's luck.
    const seats = await this.nodeQuery(
      `SELECT s.provider, s.account_key AS account, s.seat, s.node, s.state, s.observed_at, e.returns_at
       FROM seat_states s LEFT JOIN seat_return_estimates e
         ON e.provider=s.provider AND e.account_key=s.account_key AND e.seat=s.seat AND e.node=s.node`, [],
    ) as CapacitySnapshot["seats"];
    const windows = await this.nodeQuery(
      "SELECT provider, account_key AS account, seat, node, window_key, percent_used, reset_at, observed_at FROM seat_quota_windows", [],
    ) as CapacitySnapshot["windows"];
    const returnEstimates = await this.nodeQuery(
      "SELECT provider, returns_at FROM seat_return_estimates", [],
    ) as CapacitySnapshot["returnEstimates"];
    const midnight = new Date(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z").getTime() + 86_400_000;
    const billingCaps: CapacitySnapshot["billingCaps"] = [];
    for (const [harness, cap] of Object.entries(getDispatcherPolicy(policy).billing_daily_caps)) {
      if (await this.billingUsedToday(harness, now) >= cap) {
        billingCaps.push({ harness, resets_at: new Date(midnight).toISOString() });
      }
    }
    return { now, seats, windows, providerQuota, billingCaps, returnEstimates, roster: capacityRoster(policy) };
  }

  /** Providers currently observed-exhausted (reset window not yet passed).
   *  gh-191/gh-436/gh-489: job-result marks, spent seat rosters, billing caps
   *  and (for the Metewright provider) fresh pushed seat evidence all arrive
   *  through the configured CapacityProvider. */
  private async observedExhaustedProviders(now = Date.now()): Promise<Map<string, { state: string; resets_at: string | null; observed_at?: string | null }>> {
    return resolveCapacityProvider(loadPolicy()).quotaOverlay(await this.capacitySnapshot(now));
  }

  /** gh-556: dispatch's only capacity read — attested caps with this provider's
   *  evidence applied. Harness health stays a separate local concern. */
  private async capacityCapabilities(capabilitiesJson: string, now = Date.now()): Promise<string> {
    return resolveCapacityProvider(loadPolicy()).applyToCapabilities(capabilitiesJson, await this.capacitySnapshot(now));
  }

  /** gh-566: per-harness earliest future return-to-rotation ETA — the
   *  registered capacity provider owns both push and pull ETA sources. */
  private async seatReturnEtas(now = Date.now()): Promise<Map<string, string>> {
    return resolveCapacityProvider(loadPolicy()).returnEtas?.(await this.capacitySnapshot(now), now) ?? new Map();
  }

  /** gh-489: today's invocation count for a billing-classed harness (UTC). */
  async billingUsedToday(provider: string, now = Date.now()): Promise<number> {
    const day = new Date(now).toISOString().slice(0, 10);
    return (await this.nodeQuery("SELECT invocations FROM billing_usage WHERE provider=? AND day=?", [provider, day]) as { invocations: number }[])[0]?.invocations ?? 0;
  }

  /** gh-489: charge one invocation against today's counter; a crossing into
   *  the policy cap logs one billing_cap audit row. Returns the new count. */
  async billingCharge(provider: string, now = Date.now()): Promise<number> {
    const day = new Date(now).toISOString().slice(0, 10);
    await this.nodeQuery(
      `INSERT INTO billing_usage(provider,day,invocations) VALUES (?,?,1)
       ON CONFLICT(provider,day) DO UPDATE SET invocations=invocations+1`,
      [provider, day],
    );
    const used = await this.billingUsedToday(provider, now);
    const cap = getDispatcherPolicy().billing_daily_caps[provider];
    if (cap !== undefined && used === cap)
      await this.log("harness", provider, "billing_cap", "dispatch", { cap, used, day });
    return used;
  }

  /** Harnesses quarantined on this node whose retry window hasn't passed.
   *  Expired windows drop out — the next match is the self-heal probe. */
  private async observedBrokenHarnesses(nodeId: string, now = Date.now()): Promise<Map<string, { state: string; resets_at: string | null }>> {
    const rows = await this.nodeQuery(
      "SELECT harness, retry_at FROM harness_health WHERE node_id=? AND state='broken'", [nodeId],
    ) as { harness: string; retry_at: string | null }[];
    const m = new Map<string, { state: string; resets_at: string | null }>();
    for (const r of rows) {
      if (r.retry_at && Date.parse(String(r.retry_at)) <= now) continue;
      m.set(r.harness, { state: "exhausted", resets_at: r.retry_at ? String(r.retry_at) : null });
    }
    return m;
  }

  /** gh-800: persist one environment-signature failure. Two inside the
   *  rolling window trip the (node, harness) pair. */
  private async recordErrorSignature(nodeId: string, harness: string, result: string, jobId: string) {
    if (!nodeId || !harness || /UW-RESULT/.test(result) || !signatureBreaks(result)) return;
    const sig = normalizeErrorSignature(harness, result);
    if (!sig) return;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const prior = ((await this.nodeQuery(
      "SELECT failures, last_at, window_start FROM error_signatures WHERE node_id=? AND harness=? AND signature=?",
      [nodeId, harness, sig.hash],
    )) as Array<{ failures: number; last_at: string; window_start: string }>)[0] ?? null;
    const next = nextFailureCount(prior ? { failures: Number(prior.failures), last_at: String(prior.last_at) } : null, nowMs);
    const tripped = isTripped(next.failures) ? 1 : 0;
    const windowStart = next.rolled ? now : String(prior?.window_start ?? now);
    await this.nodeQuery(
      `INSERT INTO error_signatures(node_id,harness,signature,signature_text,failures,window_start,last_at,last_job_id,tripped)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(node_id,harness,signature) DO UPDATE SET
         signature_text=excluded.signature_text, failures=excluded.failures, window_start=excluded.window_start,
         last_at=excluded.last_at, last_job_id=excluded.last_job_id, tripped=excluded.tripped`,
      [nodeId, harness, sig.hash, sig.text, next.failures, windowStart, now, jobId, tripped],
    );
    await this.log("harness", harness, tripped ? "signature_tripped" : "signature_recorded", "health-monitor", {
      node_id: nodeId, signature: sig.hash, reason: signatureReason(sig.text), failures: next.failures, job_id: jobId,
    });
  }

  /** gh-800: a passing smoke at least as new as the latest signature restores
   *  the pair and drops deferrals that named it. */
  private async clearSignaturesOnSmoke(nodeId: string, harnesses: Array<{ id?: string; smoke?: { ok?: boolean; at?: string } }>) {
    for (const h of harnesses ?? []) {
      if (!h?.id || !h.smoke?.ok) continue;
      const newest = ((await this.nodeQuery(
        "SELECT MAX(last_at) AS last_at FROM error_signatures WHERE node_id=? AND harness=?",
        [nodeId, h.id],
      )) as Array<{ last_at: string | null }>)[0];
      const lastAt = newest?.last_at ? String(newest.last_at) : null;
      if (!smokeClearsSignature(h.smoke, lastAt)) continue;
      await this.nodeQuery("DELETE FROM error_signatures WHERE node_id=? AND harness=?", [nodeId, h.id]);
      await this.nodeQuery("DELETE FROM dispatch_deferrals WHERE harness=? AND reason LIKE 'error_signature:%'", [h.id]);
      await this.log("harness", h.id, "signature_cleared", "capabilities", { node_id: nodeId, smoke_at: h.smoke.at ?? null });
    }
  }

  private async loadSignatureBoard(): Promise<SignatureBoard> {
    const rows = ((await this.nodeQuery(
      "SELECT node_id, harness, signature, signature_text, failures, last_at, tripped FROM error_signatures WHERE tripped<>0 OR failures>=?",
      [SIGNATURE_TRIP],
    )) as any[]).map(normalizeSignatureRow);
    const nodes = ((await this.nodeQuery(
      "SELECT id, capabilities_json, last_poll_at, last_seen_at FROM nodes WHERE state IN ('approved','draining')",
      [],
    )) as any[]).map(n => ({
      id: String(n.id),
      capabilities_json: typeof n.capabilities_json === "string" ? n.capabilities_json : JSON.stringify(n.capabilities_json ?? {}),
      seen_at: laterIso(n.last_poll_at, n.last_seen_at),
    }));
    return { rows, nodes };
  }

  private async planForTask(nodeId: string, taskId: string, launchable: string[], backoff: ReadonlySet<string>, board: SignatureBoard, nowMs: number, allowOtherNodes: boolean): Promise<SignaturePlan> {
    const priorRow = ((await this.nodeQuery(
      `SELECT target_node_id, agent_id, node_spec, result FROM jobs
       WHERE task_id=? AND type='node' AND status='failed' AND substr(COALESCE(outcome_reason,''),1,5)<>'hook_'
       ORDER BY finished_at DESC LIMIT 1`,
      [taskId],
    )) as any[])[0];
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

  /** Agents the fleet can execute as right now: harness@node for approved
   *  nodes that polled recently and attest the harness ready. */
  private async liveNodeAgentIds(now = Date.now(), windowMs = 10 * 60_000): Promise<Set<string>> {
    const ids = new Set<string>();
    const rows = await this.sql<any[]>`
      SELECT name, capabilities_json, last_poll_at, last_seen_at
      FROM nodes WHERE state IN ('approved','draining')`;
    for (const n of rows) {
      const seen = Date.parse(String(n.last_poll_at ?? n.last_seen_at ?? ""));
      if (!Number.isFinite(seen) || seen < now - windowMs) continue;
      try {
        const caps = typeof n.capabilities_json === "string" ? JSON.parse(n.capabilities_json) : n.capabilities_json;
        for (const h of caps?.harnesses ?? []) if (h.installed && h.auth_status === "ready" && !smokeBlocks(h)) ids.add(`${h.id}@${n.name}`);
      } catch { continue; }
    }
    return ids;
  }

  /** Interactive agents doing agent work recently — claims, completions,
   *  progress, evidence. Task creators/messengers/approvers alone don't count:
   *  they don't necessarily hold claims or read inbox. */
  private async recentActorIds(minutes = 60): Promise<Set<string>> {
    const rows = await this.sql<{ actor: string }[]>`
      SELECT DISTINCT actor FROM events
      WHERE created_at::timestamptz > now() - (${minutes} || ' minutes')::interval
        AND action IN ('claimed','released','completed','progress','evidence','artifact')`;
    return new Set(rows.map(r => r.actor).filter(a => a && !isSystemActor(a)));
  }

  /** Reassignment/reviewer candidates: live node agents plus warm interactive
   *  agents. Event-history alone is wrong — dead interactive ids sit at
   *  workload 0 and win every sweep, parking tasks under claims nothing reads. */
  private async knownAgentWorkloads() {
    const ids = new Set<string>([...(await this.liveNodeAgentIds()), ...(await this.recentActorIds(60))]);
    const parked = await this.agentsOutOfRotation();
    const out: { id: string; workload: number }[] = [];
    for (const id of ids) if (!parked(id)) out.push({ id, workload: await this.agentWorkload(id) });
    return out;
  }

  async sweepIdleDispatches() {
    const policy = getDispatcherPolicy(loadPolicy());
    if (!policy.enabled) return { reassigned: [] as string[], logged: [] as string[] };
    return this.sql.begin(async sql => {
      const tx = new PgStore(sql as unknown as postgres.Sql);
      return tx.sweepIdleAtomic(policy);
    });
  }

  private async sweepIdleAtomic(policy: DispatcherPolicy) {
    const reassigned: string[] = [];
    const logged: string[] = [];
    for (const row of await this.staleNextTasks(policy.idle_minutes)) {
      const task = await this.rawClaim(row.taskId);
      const mark = async (reason: string, extra: object = {}) => {
        await this.log("message", row.messageId, "dispatch_idle", DISPATCHER_AGENT, {
          task_id: row.taskId, agent_id: row.assignee, reason, ...extra,
        });
        logged.push(row.taskId);
      };
      if (!task) { await mark("missing_task"); continue; }
      if (leaseActive(task.leaseExpires) && task.claimAgent) continue;
      if (task.status !== "open" && task.status !== "claimed") {
        await mark("not_open", { status: task.status });
        continue;
      }
      const meta = await this.taskRouteMeta(row.taskId);
      if (meta?.spec_ref?.startsWith("uw-mirror:")) { await mark("mirror_task"); continue; }
      if (await this.autonomyPauseForRoute(meta)) continue;
      const next = meta?.type === "review"
        ? chooseReviewer({
          implementer: meta.review_of ? await this.implementerOf(meta.review_of) : null,
          agents: (await this.knownAgentWorkloads()).filter((a) => a.id !== row.assignee),
          max: policy.max_tasks_per_agent,
          requireDifferentHarness: policy.review.require_different_harness,
          preferStronger: policy.review.prefer_stronger,
          requireTierFloor: policy.review.require_tier_floor,
          designReview: meta.review_kind === "design",
        })
        : chooseReassignAgent({
          assignee: row.assignee,
          agents: await this.knownAgentWorkloads(),
          max: policy.max_tasks_per_agent,
        });
      if (!next) { await mark("no_alternate_agent"); continue; }
      const claimed = await this.claimTaskAtomic(row.taskId, next) as { error?: string };
      if (claimed.error) { await mark("claim_failed", { error: claimed.error }); continue; }
      await this.sendMessage(next, DISPATCHER_AGENT, nextTaskMessage(row.taskId), row.taskId);
      await this.log("message", row.messageId, "reassigned", DISPATCHER_AGENT, {
        task_id: row.taskId, from: row.assignee, to: next,
      });
      await this.log("task", row.taskId, "dispatched", DISPATCHER_AGENT, {
        agent_id: next, trigger: "idle_sweep", from_agent: row.assignee,
      });
      reassigned.push(row.taskId);
    }
    return { reassigned, logged };
  }

  /** gh-558: register (or update) a helper with content-hash dedupe; same
   *  contract as SqliteStore.registerHelper. */
  async registerHelper(a: RegisterHelperArgs, opts: { harvest?: boolean } = {}): Promise<any> {
    const bad = checkRegisterHelper(a);
    if (bad) return { error: bad };
    const symbol = a.symbol ?? "";
    const content = a.content ?? "";
    const hash = content ? helperContentHash(content) : "";
    const language = a.language ?? (content ? helperLanguage(a.path) : "");
    const dupOf = async (tx: PgStore) => {
      if (!hash) return null;
      const [dup] = await tx.sql<any[]>`SELECT id, status FROM helpers WHERE content_hash=${hash}`;
      if (!dup) return null;
      await tx.log("helper", dup.id, "duplicate_rejected", a.agent_id, { path: a.path, symbol, content_hash: hash, source_job_id: a.source_job_id ?? null });
      return { error: `duplicate content: already registered as ${dup.id} (${dup.status})`, duplicate_of: dup.id, status: dup.status, content_hash: hash };
    };
    try {
      return await this.atomic(async tx => {
        const dup = await dupOf(tx);
        if (dup) return dup;
        const now = new Date().toISOString();
        const [prior] = await tx.sql<any[]>`SELECT * FROM helpers WHERE path=${a.path} AND symbol=${symbol} FOR UPDATE`;
        if (prior) {
          if (prior.status === "deprecated")
            return { error: `helper ${prior.id} at ${a.path}${symbol ? `#${symbol}` : ""} is deprecated; curate_helper it back before updating`, id: prior.id, status: prior.status };
          if (opts.harvest && prior.status !== "candidate")
            return { error: `path held by ${prior.status} helper ${prior.id}`, id: prior.id, status: prior.status, held: true };
          const changed = !!hash && hash !== prior.content_hash;
          const status = a.status ?? (changed ? "candidate" : prior.status || "candidate");
          const newHash = hash || prior.content_hash;
          await tx.sql`UPDATE helpers SET agent_id=${a.agent_id}, kind=${a.kind}, summary=${a.summary},
              content=${hash ? content : prior.content}, content_hash=${newHash}, status=${status},
              usage=${a.usage ?? prior.usage ?? ""}, language=${language || prior.language || ""},
              source_job_id=COALESCE(${a.source_job_id ?? null}, source_job_id), source_task_id=COALESCE(${a.source_task_id ?? null}, source_task_id),
              updated_at=${now} WHERE id=${prior.id}`;
          await tx.log("helper", prior.id, "updated", a.agent_id, { path: a.path, symbol, status, content_hash: newHash, content_changed: changed });
          return { id: prior.id, status, content_hash: newHash || null, updated: true, module: helperModuleSpecifier(prior.id) };
        }
        const id = `hlp-${randomUUID().slice(0, 8)}`;
        const status = a.status ?? "candidate";
        await tx.sql`INSERT INTO helpers (id, agent_id, path, symbol, kind, summary, content, content_hash, status, usage, language, source_job_id, source_task_id, updated_at)
          VALUES (${id},${a.agent_id},${a.path},${symbol},${a.kind},${a.summary},${content},${hash},${status},${a.usage ?? ""},${language},
          ${a.source_job_id ?? null},${a.source_task_id ?? null},${now})`;
        await tx.log("helper", id, "registered", a.agent_id, { path: a.path, symbol, kind: a.kind, status, content_hash: hash || null, source_job_id: a.source_job_id ?? null });
        return { id, status, content_hash: hash || null, module: helperModuleSpecifier(id) };
      });
    } catch (e: any) {
      // Concurrent insert of the same body lost the race on helpers_content_hash.
      if (e?.code === "23505" && hash) { const dup = await dupOf(this); if (dup) return dup; }
      throw e;
    }
  }

  async getHelper(a: GetHelperArgs): Promise<any> {
    const [r] = a.id
      ? await this.sql<any[]>`SELECT * FROM helpers WHERE id=${a.id}`
      : a.path ? await this.sql<any[]>`SELECT * FROM helpers WHERE path=${a.path} AND symbol=${a.symbol ?? ""}` : [];
    if (!r) return { error: a.id || a.path ? "helper not found" : "id or path required" };
    if (r.status === "deprecated" && !a.include_deprecated)
      return { error: `helper ${r.id} is deprecated`, id: r.id, status: "deprecated" };
    return projectHelper(r);
  }

  async listHelpers(a: { status?: string; limit?: number } = {}): Promise<any[]> {
    const limit = Math.max(1, Math.min(a.limit ?? 100, 500));
    const rows = a.status
      ? await this.sql<any[]>`SELECT * FROM helpers WHERE status=${a.status} ORDER BY created_at DESC LIMIT ${limit}`
      : await this.sql<any[]>`SELECT * FROM helpers WHERE status<>'deprecated' ORDER BY created_at DESC LIMIT ${limit}`;
    return rows.map((r) => projectHelper(r, false));
  }

  async curateHelper(a: CurateHelperArgs): Promise<any> {
    if (!isHelperStatus(a.status)) return { error: `status must be one of ${HELPER_STATUSES.join(", ")}` };
    return this.atomic(async tx => {
      const [r] = await tx.sql<any[]>`SELECT id, status FROM helpers WHERE id=${a.id} FOR UPDATE`;
      if (!r) return { error: "helper not found" };
      if (r.status === a.status) return { id: r.id, status: r.status, unchanged: true };
      await tx.sql`UPDATE helpers SET status=${a.status}, updated_at=${new Date().toISOString()} WHERE id=${a.id}`;
      await tx.log("helper", a.id, `status_${a.status}`, a.agent_id, { from: r.status, to: a.status, reason: a.reason ?? "" });
      return { id: a.id, status: a.status, from: r.status };
    });
  }

  async harvestHelpers(a: HarvestHelpersArgs): Promise<any> {
    const { candidates, skipped } = buildHelperCandidates(a.files ?? []);
    const proposed: any[] = []; const duplicates: any[] = [];
    for (const c of candidates) {
      const r = await this.registerHelper({ ...c, agent_id: a.agent_id, status: "candidate", source_job_id: a.job_id, source_task_id: a.task_id }, { harvest: true });
      if (r.duplicate_of) duplicates.push({ path: c.path, duplicate_of: r.duplicate_of, status: r.status });
      else if (r.error) skipped.push({ path: c.path, reason: r.error });
      else proposed.push({ id: r.id, path: c.path, symbol: c.symbol, updated: !!r.updated });
    }
    if (proposed.length)
      await this.log("helper", a.job_id ?? "harvest", "harvested", a.agent_id, { job_id: a.job_id ?? null, task_id: a.task_id ?? null, proposed: proposed.map((p) => p.id), duplicates: duplicates.length });
    return { job_id: a.job_id ?? null, proposed, duplicates, skipped };
  }

  async recentFinishedJobs(sinceIso: string, limit = 50): Promise<any[]> {
    const n = Math.max(1, Math.min(limit, 500));
    return this.sql<any[]>`SELECT id, task_id, agent_id, type, result, finished_at FROM jobs
      WHERE status='done' AND type IN ('agent','node') AND finished_at >= ${sinceIso}::timestamptz
      ORDER BY finished_at LIMIT ${n}`;
  }

  async searchContext(query: string, kinds?: string[]) {
    const want = new Set(kinds?.length ? kinds : ["helper", "artifact"]);
    const q = query.trim().split(/\s+/).map((w) => w.replace(/[^\w]/g, "")).filter(Boolean).join(" & ");
    if (!q) return [];
    const out: any[] = [];
    if (want.has("helper")) {
      const helpers = await this.sql<any[]>`
        SELECT 'helper' AS entity_type, id AS entity_id, coalesce(nullif(symbol,''), path) AS title,
               summary AS snippet, status FROM helpers
        WHERE status <> 'deprecated'
          AND to_tsvector('english', path || ' ' || symbol || ' ' || summary) @@ to_tsquery('english', ${q})
        LIMIT 15`;
      out.push(...helpers.map((h) => ({ ...h, module: helperModuleSpecifier(h.entity_id) })));
    }
    if (want.has("artifact")) {
      out.push(...await this.sql`
        SELECT 'artifact' AS entity_type, id AS entity_id, title,
               left(content, 200) AS snippet FROM artifacts
        WHERE to_tsvector('english', title || ' ' || content) @@ to_tsquery('english', ${q})
        LIMIT 15`);
    }
    if (want.has("evidence")) {
      out.push(...await this.sql`
        SELECT 'evidence' AS entity_type, id AS entity_id, kind AS title,
               left(output, 200) AS snippet FROM evidence
        WHERE to_tsvector('english', kind || ' ' || output) @@ to_tsquery('english', ${q})
        LIMIT 15`);
    }
    return out;
  }

  async submitJob(a: SubmitJobArgs) {
    if (a.type === "node") return { error: "use submit_node_task for node jobs" };
    if (a.type === "agent" ? !a.agent?.executable || !a.agent.prompt : !a.command)
      return { error: "command required, or executable and prompt for agent jobs" };
    return this.atomic(async tx => {
      if (a.type === "agent" && a.task_id) {
        const [row] = await tx.sql<{ spec_ref: string | null }[]>`
          SELECT spec_ref FROM tasks WHERE id=${a.task_id} FOR SHARE`;
        if (row?.spec_ref?.startsWith("uw-mirror:")) {
          await tx.log("task", a.task_id, "mirror_route_skip", DISPATCHER_AGENT, {
            reason: "uw-mirror tasks are never materialized as agent jobs; work happens on the source board",
            spec_ref: row.spec_ref, submitter: a.agent_id,
          });
          return { error: `task ${a.task_id} is a mirror (${row.spec_ref}); agent jobs are refused — work happens on the source board` };
        }
      }
      const id = `job-${randomUUID().slice(0, 8)}`;
      await tx.sql`INSERT INTO jobs (id,task_id,agent_id,type,command,host,target_agent_id,agent_spec)
        VALUES (${id},${a.task_id ?? null},${a.agent_id},${a.type},${a.command ?? ""},${a.host ?? null},
        ${a.target_agent_id ?? null},${a.agent ? JSON.stringify(a.agent) : null})`;
      await tx.log("job", id, "submitted", a.agent_id, a);
      return { id, status: "queued" };
    });
  }

  async nextJob(agentId: string, host?: string, ttlSeconds = 60) {
    return this.atomic(tx => tx.nextJobAtomic(agentId, host, ttlSeconds));
  }

  private async nextJobAtomic(agentId: string, host?: string, ttlSeconds = 60) {
    const expires = new Date(Date.now() + Math.max(1, ttlSeconds) * 1000);
    const [job] = await this.sql<any[]>`
      UPDATE jobs SET status='running', started_at=now(), finished_at=NULL, result='',
      runner_id=${agentId}, lease_token=${randomUUID()}, lease_expires=${expires}
      WHERE id = (SELECT id FROM jobs WHERE (status='queued' OR (status='running' AND lease_expires<=now()))
      AND type<>'node' AND target_node_id IS NULL
      AND (host IS NULL OR host=${host ?? null}) AND (target_agent_id IS NULL OR target_agent_id=${agentId})
      ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`;
    if (!job) return null;
    await this.log("job", job.id, "started", agentId, { host, lease_expires: expires });
    return job;
  }

  async renewJob(jobId: string, agentId: string, token: string, ttlSeconds = 60, result?: string) {
    const expires = new Date(Date.now() + Math.max(1, ttlSeconds) * 1000);
    const [job] = await this.sql`UPDATE jobs SET lease_expires=${expires}, result=COALESCE(${result?.slice(-64000) ?? null},result)
      WHERE id=${jobId} AND status='running' AND runner_id=${agentId} AND lease_token=${token}
      AND lease_expires>now() RETURNING id`;
    if (!job) return { error: "job lease not owned or expired" };
    await this.log("job", jobId, "renewed", agentId);
    return { id: jobId, lease_expires: expires.toISOString() };
  }

  async finishJob(jobId: string, status: "done" | "failed", result: string, agentId: string, token: string) {
    return this.atomic(tx => tx.finishJobAtomic(jobId, status, result, agentId, token));
  }

  private async finishJobAtomic(jobId: string, status: "done" | "failed", result: string, agentId: string, token: string) {
    const [job] = await this.sql`UPDATE jobs SET status=${status}, result=${result.slice(-64000)},
      finished_at=now(), lease_expires=NULL WHERE id=${jobId} AND status='running'
      AND runner_id=${agentId} AND lease_token=${token} AND lease_expires>now() RETURNING *`;
    if (!job) return { error: "job lease not owned or expired" };
    await this.log("job", jobId, status, agentId, { result: result.slice(0, 500) });
    await this.observeProviderOutcome(jobId, job.agent_id ?? agentId, status, result.slice(-64000));
    if (job.task_id) await this.notifyWatchers(job.task_id, `job ${jobId} (${job.type}) → ${status}`);
    return { id: jobId, status };
  }

  async getJob(id: string) {
    const [job] = await this.sql<any[]>`SELECT * FROM jobs WHERE id=${id}`;
    return job ?? null;
  }

  async board() {
    const tasks = await this.sql`
      SELECT t.id, t.title, t.status, t.priority, t.cluster, c.agent_id AS claimed_by, c.lease_expires,
             (SELECT COUNT(*)::int FROM artifacts a WHERE a.task_id = t.id AND a.kind = 'blocked') AS blocked_artifacts,
             CASE WHEN t.status='in_review' AND ${this.sql.unsafe(undeliveredSql("pg"))} THEN 1 ELSE 0 END AS undelivered
      FROM tasks t LEFT JOIN claims c ON c.task_id = t.id ORDER BY t.priority, t.created_at`;
    const job_counts = await this.sql`SELECT status, COUNT(*)::int AS n FROM jobs GROUP BY status`;
    const [{ n }] = await this.sql<[{ n: number }]>`SELECT COUNT(*)::int AS n FROM helpers`;
    const unread = await this.sql`SELECT to_agent, COUNT(*)::int AS n FROM messages WHERE read=false GROUP BY to_agent`;
    // gh-797: skip liveness samples so the board aggregate does not scan them.
    const activity = await this.nodeQuery(`SELECT actor, MAX(created_at) AS last_at FROM events WHERE NOT (${AUDIT_NOISE_SQL}) GROUP BY actor ORDER BY last_at DESC LIMIT 50`);
    const nodes = await this.listNodes();
    const failures = await this.sql`SELECT agent_id, right(result,-800) AS result, finished_at FROM jobs WHERE type='node' AND status='failed' AND substr(COALESCE(outcome_reason,''),1,5) <> 'hook_' AND substr(COALESCE(outcome_reason,''),1,10) <> 'lease_lost' AND finished_at::timestamptz > now() - interval '6 hours'`;
    const counts = await this.sql`SELECT agent_id, status, COUNT(*)::int AS n FROM jobs WHERE type='node' AND created_at::timestamptz > now() - interval '6 hours' GROUP BY agent_id, status`;
    const dependencyInfo = await this.dependenciesMany(tasks as any);
    // gh-566: seat roster with return-to-rotation ETAs — "kimi@host out,
    // returns ~17:40" instead of a flat dead marker.
    const seats = await this.nodeQuery(
      `SELECT s.provider, s.account_key AS account, s.seat, s.node, s.state, s.observed_at, s.detail,
              e.returns_at, e.confidence
       FROM seat_states s
       LEFT JOIN seat_return_estimates e
         ON e.provider=s.provider AND e.account_key=s.account_key AND e.seat=s.seat AND e.node=s.node
       ORDER BY s.provider, s.account_key, s.seat, s.node`, []);
    // gh-669: per-lane epic progress line.
    const laneLive = ((await this.nodeQuery(LANE_INFLIGHT_TASKS_SQL, [])) as Array<{ task_id: string }>).map(r => r.task_id);
    const lanes = laneRollup(tasks as any[], laneLive, getDispatchPolicy().lanes);
    return {
      tasks: (tasks as any[]).map(t => ({ ...t, ...dependencyInfo.get(t.id) })),
      lanes,
      job_counts,
      helpers_registered: n,
      nodes,
      providers: aggregateProviders(nodes, failures as any, counts as any),
      seats,
      unread_messages: Object.fromEntries(unread.map(r => [r.to_agent, r.n])),
      agent_activity: Object.fromEntries(activity.map(r => [r.actor, r.last_at])),
    };
  }

  async digest(sinceOrArgs?: string | DigestArgs): Promise<DigestResult> {
    const args = normalizeDigestArgs(sinceOrArgs);
    const board = await this.board();
    // gh-797: time + action predicate in SQL. Never materialize the whole
    // events table. buildDigest applies the exact cutoff on this superset.
    const sinceBound = resolveSinceTimestamp(args.since);
    const events = await this.nodeQuery(
      `SELECT id, entity_type, entity_id, action, actor, data, created_at FROM events
       WHERE created_at >= ?::timestamptz AND NOT (${AUDIT_NOISE_SQL}) ORDER BY id ASC`,
      [sinceBound],
    );
    const blocked_artifacts = await this.nodeQuery(BLOCKED_ARTIFACTS_SQL, []);
    const built = buildDigest({
      since: args.since,
      tasks: board.tasks,
      events,
      blocked_artifacts,
    });
    const recipient = (args.to_agent ?? args.to)?.trim() || null;
    if (recipient) {
      await this.sendMessage(recipient, args.from_agent ?? "underwright", built.summary);
    }
    return { ...built, sent_to: recipient };
  }

  async intakeTasks(): Promise<IntakeTaskRow[]> {
    return await this.sql`
      SELECT t.id, t.title, t.status, t.type, t.estimate, t.ac_ids, t.spec_ref, t.updated_at,
             c.agent_id AS claimed_by, c.lease_expires,
             (SELECT COUNT(*)::int FROM evidence e WHERE e.task_id = t.id) AS evidence_count,
             (SELECT COALESCE(json_agg(d.blocker_id ORDER BY d.blocker_id), '[]'::json) FROM task_dependencies d WHERE d.task_id = t.id) AS blockers_json
      FROM tasks t LEFT JOIN claims c ON c.task_id = t.id ORDER BY t.priority, t.created_at` as unknown as IntakeTaskRow[];
  }

  async sendMessage(to: string, from: string, body: string, taskId?: string) {
    await this.sql`INSERT INTO messages (to_agent, from_agent, task_id, body) VALUES (${to},${from},${taskId ?? null},${body})`;
    await this.log("message", to, "sent", from, { task_id: taskId });
    return { sent: to };
  }

  async inbox(agentId: string, unreadOnly = true) {
    const rows = unreadOnly
      ? await this.sql`SELECT * FROM messages WHERE to_agent=${agentId} AND NOT read ORDER BY id`
      : await this.sql`SELECT * FROM messages WHERE to_agent=${agentId} ORDER BY id`;
    await this.sql`UPDATE messages SET read=true WHERE to_agent=${agentId} AND NOT read`;
    return rows;
  }

  async watchTask(agentId: string, taskId: string) {
    await this.sql`INSERT INTO watches (agent_id, task_id) VALUES (${agentId},${taskId}) ON CONFLICT DO NOTHING`;
    await this.log("watch", taskId, "watching", agentId);
    return { watching: taskId };
  }

  async notifyWatchers(taskId: string, body: string) {
    const watchers = await this.sql`SELECT agent_id FROM watches WHERE task_id=${taskId}`;
    for (const w of watchers as any[]) {
      await this.sql`INSERT INTO messages (to_agent, from_agent, task_id, body) VALUES (${w.agent_id},'underwright',${taskId},${body})`;
    }
  }

  /** Everything the read-only web dashboard needs in one round trip. */
  async dashboard(eventsLimit = 25) {
    const locks = await this.sql`SELECT * FROM locks WHERE lease_expires > now() ORDER BY resource`;
    const jobs = await this.sql`SELECT * FROM jobs WHERE status IN ('queued','running') ORDER BY created_at DESC`;
    return { ...await this.board(), locks, jobs, events: await this.auditLog(eventsLimit) };
  }

  async auditLog(limit = 50) {
    return this.sql`SELECT * FROM events ORDER BY id DESC LIMIT ${limit}`;
  }

  /** gh-797: drop heartbeat/capabilities rows in short batches. Each DELETE
   *  commits on its own so a backlog cannot hold one long lock. */
  async pruneAuditNoise(actor: string, opts?: { batch?: number; maxBatches?: number }) {
    const batch = Math.max(1, Math.min(20_000, Math.floor(opts?.batch ?? 5_000)));
    const maxBatches = Math.max(1, Math.min(10_000, Math.floor(opts?.maxBatches ?? 1)));
    let deleted = 0;
    let batches = 0;
    let last = 0;
    do {
      const rows = await this.sql.unsafe(
        `DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ${AUDIT_NOISE_SQL} LIMIT $1) RETURNING id`,
        [batch],
      );
      last = rows.length;
      deleted += last;
      batches++;
    } while (last === batch && batches < maxBatches);
    if (deleted > 0)
      await this.log("audit", "events", "pruned", actor, { actions: [...AUDIT_NOISE_ACTIONS], deleted, batches });
    return { deleted, batches, done: last < batch };
  }

  async claimScheduleSlot(name: string, slot: string, actor: string, data: unknown = {}): Promise<boolean> {
    return this.sql.begin(async sql => {
      const rows = await sql`INSERT INTO schedule_firings (name, slot, fired_at) VALUES (${name}, ${slot}, ${new Date().toISOString()})
        ON CONFLICT (name, slot) DO NOTHING RETURNING name`;
      if (!rows.length) return false;
      const payload = { slot, ...(data && typeof data === "object" ? data : { data }) };
      await sql`INSERT INTO events (entity_type, entity_id, action, actor, data) VALUES ('schedule', ${name}, 'fired', ${actor}, ${sql.json(payload as any)})`;
      return true;
    }) as Promise<boolean>;
  }

  async finishScheduleSlot(name: string, slot: string, status: "done" | "failed", detail: unknown, actor: string) {
    await this.sql`UPDATE schedule_firings SET status=${status}, detail=${JSON.stringify(detail ?? null)}, finished_at=${new Date().toISOString()}
      WHERE name=${name} AND slot=${slot}`;
    await this.log("schedule", name, status === "done" ? "completed" : "failed", actor, { slot, detail });
  }

  async lastScheduleFiring(name: string) {
    const rows = await this.sql`SELECT name, slot, fired_at, status, detail FROM schedule_firings WHERE name=${name} ORDER BY fired_at DESC LIMIT 1`;
    return (rows[0] as any) ?? null;
  }

  async velocityInputs(sinceIso: string): Promise<VelocityInputs> {
    // gh-797: time + action predicate in SQL (index events_type_action_created).
    const transitions = await this.sql`SELECT entity_id AS id, action, actor, created_at FROM events
      WHERE entity_type='task' AND action LIKE 'status:%' AND created_at > ${sinceIso}::timestamptz ORDER BY id`;
    const tasks = await this.sql`SELECT id, estimate, type, status, created_at, updated_at FROM tasks`;
    return { transitions: transitions as unknown as VelocityInputs["transitions"], tasks: tasks as unknown as VelocityInputs["tasks"] };
  }

  async fleetActivity(sinceIso: string): Promise<FleetActivity> {
    const counts = await this.sql`SELECT action, COUNT(*)::int AS n FROM events
      WHERE entity_type='job' AND action IN ('done','failed') AND created_at >= ${sinceIso}::timestamptz GROUP BY action`;
    const [last] = await this.sql`SELECT action, created_at FROM events
      WHERE entity_type=${STARVATION_ENTITY} AND entity_id=${STARVATION_ENTITY_ID} AND action IN ('starvation_alert','starvation_recovered')
      ORDER BY id DESC LIMIT 1`;
    return {
      jobs_done: Number(counts.find((c: any) => c.action === "done")?.n ?? 0),
      jobs_failed: Number(counts.find((c: any) => c.action === "failed")?.n ?? 0),
      last_action: (last?.action as FleetActivity["last_action"]) ?? null,
      last_at: last ? normalizeTimestamp(last.created_at) : null,
    };
  }

  // --- gh-761: autonomy pause/freeze controls ---

  async getAutonomyState(scope: string) {
    const rows = await this.sql`SELECT scope, value_json, updated_by, updated_at FROM autonomy_state WHERE scope=${scope}`;
    const row = rows[0] as any;
    if (!row) return null;
    let v: any = {};
    try { v = typeof row.value_json === 'string' ? JSON.parse(row.value_json) : (row.value_json ?? {}); } catch { v = {}; }
    return { scope: String(row.scope), paused: !!v.paused, reason: typeof v.reason === 'string' ? v.reason : null, updated_by: String(row.updated_by ?? ''), updated_at: normalizeTimestamp(row.updated_at) ?? String(row.updated_at ?? '') };
  }

  async setAutonomyState(scope: string, paused: boolean, actor: string, reason?: string) {
    const now = new Date().toISOString();
    return this.atomic(async tx => {
      const value = { paused: !!paused, ...(reason ? { reason } : {}) };
      await tx.sql`INSERT INTO autonomy_state(scope,value_json,updated_by,updated_at) VALUES (${scope}, ${tx.sql.json(value as any)}, ${actor}, ${now})
        ON CONFLICT(scope) DO UPDATE SET value_json=excluded.value_json, updated_by=excluded.updated_by, updated_at=excluded.updated_at`;
      await tx.log("autonomy", scope, paused ? "paused" : "resumed", actor, { scope, paused: !!paused, reason: reason ?? null });
      return { scope, paused: !!paused, reason: reason ?? null, updated_by: actor, updated_at: normalizeTimestamp(now) ?? now };
    });
  }

  async listAutonomyStates() {
    const rows = await this.sql`SELECT scope, value_json, updated_by, updated_at FROM autonomy_state ORDER BY scope ASC`;
    return (rows as any[]).map((row) => {
      let v: any = {};
      try { v = typeof row.value_json === 'string' ? JSON.parse(row.value_json) : (row.value_json ?? {}); } catch { v = {}; }
      return { scope: String(row.scope), paused: !!v.paused, reason: typeof v.reason === 'string' ? v.reason : null, updated_by: String(row.updated_by ?? ''), updated_at: normalizeTimestamp(row.updated_at) ?? String(row.updated_at ?? '') };
    });
  }

  // --- ADR-0017: decisions ---

  private rowToDecision(row: any): any {
    if (!row) return null;
    let options: any[] = [];
    try { options = typeof row.options === 'string' ? JSON.parse(row.options) : (row.options ?? []); } catch { options = []; }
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
    const exp = Date.parse(String(row.expires_at));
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

  private async decisionGateBlockAtomic(taskId: string, actor: string, transition: string): Promise<string | null> {
    const now = new Date().toISOString();
    const rows = await this.sql<any[]>`
      SELECT d.* FROM decisions d
      WHERE d.task_id=${taskId} AND d.status IN ('pending','expired') AND d.gate='decision_gate'
        AND NOT EXISTS (SELECT 1 FROM decisions newer WHERE newer.supersedes=d.id)
      ORDER BY d.created_at, d.id`;
    for (const row of rows) {
      if (row.status === 'expired') {
        return `decision gate blocks ${transition}: ${row.id} expired without default (${row.question}); supersede it to revise the decision`;
      }
      if (this.isDecisionExpired(row, now)) {
        if (row.default_option) {
          const applied = await this.sql<any[]>`UPDATE decisions SET status='decided', chosen_option=${row.default_option}, decider=${'system:expiry'}, decided_at=${now}, recorded_by=${'agent'}, recorded_source=${'expired:default_applied'}, updated_at=${now} WHERE id=${row.id} AND status='pending' RETURNING id`;
          if (applied.length) await this.log('decision', row.id, 'expired_default_applied', actor, { task_id: taskId, chosen_option: row.default_option, transition, expires_at: row.expires_at });
          continue;
        }
        const expiredUpdate = await this.sql<any[]>`UPDATE decisions SET status='expired', updated_at=${now} WHERE id=${row.id} AND status='pending' RETURNING id`;
        if (expiredUpdate.length) await this.log('decision', row.id, 'expired', actor, { task_id: taskId, transition, expires_at: row.expires_at });
        return `decision gate blocks ${transition}: ${row.id} expired without default (${row.question}); supersede it to revise the decision`;
      }
      return `decision gate blocks ${transition}: pending decision ${row.id} (${row.question})`;
    }
    return null;
  }

  async askDecision(a: any) {
    return this.sql.begin(async sql => {
      const [task] = await sql<any[]>`SELECT id FROM tasks WHERE id=${a.task_id}`;
      if (!task) return { error: `task ${a.task_id} not found` };
      const question = String(a.question ?? '').trim();
      if (!question) return { error: 'question is required' };
      const normalized = this.normalizeDecisionOptions(a.options);
      if (normalized.error) return { error: normalized.error };
      const norm = normalized.options!;
      const seen = new Set(norm.map((o: any) => o.id));
      const recommended = a.recommended != null ? String(a.recommended) : undefined;
      if (recommended && !seen.has(recommended)) return { error: `recommended option not found: ${recommended}` };
      if (recommended) { for (const o of norm) { if (o.id === recommended) o.recommended = true; } }
      const defaultOption = a.default_option != null ? String(a.default_option) : null;
      if (defaultOption && !seen.has(defaultOption)) return { error: `default_option not found: ${defaultOption}` };
      const expiresAt = a.expires_at != null ? String(a.expires_at) : null;
      if (expiresAt) { const t = Date.parse(expiresAt); if (Number.isNaN(t)) return { error: `invalid expires_at: ${expiresAt}` }; }
      const supersedes = a.supersedes != null ? String(a.supersedes) : null;
      let gate = String(a.gate ?? '');
      let expectedDecider = a.decider != null && String(a.decider).trim() ? String(a.decider).trim() : null;
      if (supersedes) {
        const [prior] = await sql<any[]>`SELECT id, task_id, gate, expected_decider FROM decisions WHERE id=${supersedes}`;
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
      await sql`INSERT INTO decisions (id, task_id, question, options, status, chosen_option, decider, expected_decider, decided_at, recorded_by, recorded_source, expires_at, default_option, supersedes, gate, github_comment_url, github_target, created_by, created_at, updated_at)
        VALUES (${id}, ${a.task_id}, ${question}, ${JSON.stringify(norm)}, ${'pending'}, ${null}, ${null}, ${expectedDecider}, ${null}, ${'human'}, ${''}, ${expiresAt}, ${defaultOption}, ${supersedes}, ${gate}, ${null}, ${null}, ${String(a.created_by ?? 'unknown')}, ${now}, ${now})`;
      await sql`INSERT INTO events (entity_type, entity_id, action, actor, data) VALUES (${'decision'}, ${id}, ${'asked'}, ${String(a.created_by ?? 'unknown')}, ${sql.json({ task_id: a.task_id, question, option_ids: norm.map((o:any)=>o.id), recommended: recommended ?? null, default_option: defaultOption, expires_at: expiresAt, supersedes, gate, expected_decider: expectedDecider })})`;
      const [row] = await sql<any[]>`SELECT * FROM decisions WHERE id=${id}`;
      return this.rowToDecision(row);
    }).catch((e: Error) => ({ error: e.message }));
  }

  async getDecision(id: string) {
    const [row] = await this.sql<any[]>`SELECT * FROM decisions WHERE id=${id}`;
    return this.rowToDecision(row);
  }

  async listDecisions(taskId?: string) {
    const rows = taskId
      ? await this.sql<any[]>`SELECT * FROM decisions WHERE task_id=${taskId} ORDER BY created_at, id`
      : await this.sql<any[]>`SELECT * FROM decisions ORDER BY created_at, id`;
    return rows.map((r: any) => this.rowToDecision(r));
  }

  async listPendingDecisions(taskId?: string) {
    const now = new Date().toISOString();
    const rows = taskId
      ? await this.sql<any[]>`SELECT * FROM decisions WHERE task_id=${taskId} AND status='pending' ORDER BY created_at, id`
      : await this.sql<any[]>`SELECT * FROM decisions WHERE status='pending' ORDER BY created_at, id`;
    return rows.map((r: any) => {
      const d = this.rowToDecision(r);
      if (d && this.isDecisionExpired(r, now)) d.status = 'expired';
      return d;
    });
  }

  async recordDecision(a: any) {
    return this.sql.begin(async sql => {
      const [row] = await sql<any[]>`SELECT * FROM decisions WHERE id=${String(a.decision_id ?? '')}`;
      if (!row) return { error: `decision ${a.decision_id} not found` };
      if (row.status === 'decided') return { error: `decision ${row.id} is already decided`, decision: this.rowToDecision(row) };
      const options: any[] = (() => { try { return typeof row.options === 'string' ? JSON.parse(row.options) : (row.options ?? []); } catch { return []; } })();
      const known = new Set(options.map((o: any) => String(o.id)));
      const chosen = String(a.chosen_option ?? '').trim();
      if (!chosen) return { error: 'chosen_option is required' };
      if (!known.has(chosen)) return { error: `unknown option: ${chosen}`, known_options: Array.from(known) };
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
      if (recordedBy === 'agent' && !recordedSource) return { error: 'source is required when recorded_by is agent' };
      const actor = String(a.actor ?? decider);
      const recordingActor = a.actor != null && String(a.actor).trim() ? String(a.actor).trim() : null;
      const updatedRows = await sql<any[]>`UPDATE decisions SET status='decided', chosen_option=${chosen}, decider=${decider}, decided_at=${now}, recorded_by=${recordedBy}, recorded_source=${recordedSource}, updated_at=${now} WHERE id=${row.id} AND status IN ('pending','expired') RETURNING *`;
      if (!updatedRows.length) {
        const [current] = await sql<any[]>`SELECT * FROM decisions WHERE id=${row.id}`;
        return { error: `decision ${row.id} is already decided`, decision: this.rowToDecision(current) };
      }
      await sql`INSERT INTO events (entity_type, entity_id, action, actor, data) VALUES (${'decision'}, ${row.id}, ${'decided'}, ${actor}, ${sql.json({ task_id: row.task_id, chosen_option: chosen, decider, recorded_by: recordedBy, recorded_source: recordedSource, expired, applied_default: expired && chosen === row.default_option, supersedes: row.supersedes ?? null, gate: row.gate ?? '' })})`;
      const d = this.rowToDecision(updatedRows[0]);
      return {
        ...d,
        mirror: this.decisionMirrorPayload(row, options, chosen, decider, now, recordedBy, recordedSource, recordingActor),
      };
    }).catch((e: Error) => ({ error: e.message }));
  }

  async backfillDecision(a: any) {
    return this.sql.begin(async sql => {
      const id = String(a.id ?? '').trim();
      if (!id) return { error: 'id is required' };
      const [existing] = await sql<any[]>`SELECT * FROM decisions WHERE id=${id}`;
      if (existing) return { skipped: true, reason: 'exists', decision: this.rowToDecision(existing) };
      const [task] = await sql<any[]>`SELECT id FROM tasks WHERE id=${a.task_id}`;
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
      const now = new Date().toISOString();
      await sql`INSERT INTO decisions (id, task_id, question, options, status, chosen_option, decider, expected_decider, decided_at, recorded_by, recorded_source, expires_at, default_option, supersedes, gate, github_comment_url, github_target, created_by, created_at, updated_at)
        VALUES (${id}, ${a.task_id}, ${question}, ${JSON.stringify(norm)}, ${'decided'}, ${chosen}, ${decider}, ${null}, ${decidedAt}, ${'agent'}, ${source}, ${null}, ${null}, ${null}, ${''}, ${a.github_comment_url ?? null}, ${a.github_target ?? null}, ${String(a.created_by ?? 'backfill')}, ${now}, ${now})`;
      await sql`INSERT INTO events (entity_type, entity_id, action, actor, data) VALUES (${'decision'}, ${id}, ${'backfilled'}, ${String(a.created_by ?? 'backfill')}, ${sql.json({ task_id: a.task_id, chosen_option: chosen, decider, recorded_by: 'agent', recorded_source: source, github_comment_url: a.github_comment_url ?? null, github_target: a.github_target ?? null })})`;
      const [row] = await sql<any[]>`SELECT * FROM decisions WHERE id=${id}`;
      return { seeded: id, decision: this.rowToDecision(row) };
    }).catch((e: Error) => ({ error: e.message }));
  }

  async markDecisionMirrored(decisionId: string, url: string | null, target: string | null) {
    const now = new Date().toISOString();
    const rows = await this.sql<any[]>`UPDATE decisions SET github_comment_url=${url}, github_target=${target}, updated_at=${now} WHERE id=${decisionId} RETURNING *`;
    if (!rows.length) return { error: `decision ${decisionId} not found` };
    await this.log('decision', decisionId, 'mirror_recorded', 'github-sync', { url, target });
    return this.rowToDecision(rows[0]);
  }

  async close() {
    await this.sql.end();
  }
}
