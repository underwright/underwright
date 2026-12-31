/** Versioned node wire contract. Device credentials never authorize the admin MCP. */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
export const NODE_SCOPES = ['session', 'poll', 'heartbeat', 'capabilities', 'renew', 'finish'] as const;
export const NODE_JOB_KINDS = ['launch-agent', 'provision', 'install-harness', 'run-script', 'configure-node', 'update'] as const;
/** Kinds a daemon advertises in supported_operation_kinds. configure-node is
 *  gated by policy.allow_remote_config + the "configure-node" feature token
 *  instead, so older servers keep accepting newer daemons' inventories. */
export const NODE_OPERATION_KINDS = ['launch-agent', 'provision', 'install-harness', 'run-script'] as const;
export const nodePolicySchema = z.object({
  allowed_task_types: z.array(z.enum(NODE_JOB_KINDS)).max(NODE_JOB_KINDS.length),
  workspace_ids: z.array(z.string().min(1).max(128)).max(32),
  repository_ids: z.array(z.string().min(1).max(128)).max(32).default([]),
  /** gh-151: opt in to control-plane pushes of node-executors.json. A pushed
   *  config controls workspace roots and the script allowlist (= arbitrary
   *  code execution on the node), so this defaults to false. */
  allow_remote_config: z.boolean().default(false),
  /** gh-279: opt in to control-plane-triggered daemon self-updates. The
   *  applied update replaces the running dist, so this defaults to false
   *  and is never implied by allowed_task_types. */
  allow_remote_update: z.boolean().default(false),
}).strict();
export type NodePolicy = z.input<typeof nodePolicySchema>;
export const nodeEnrollmentSchema = z.object({
  version: z.literal(1), name: z.string().min(1).max(128),
  device_secret_hash: z.string().regex(/^[a-f0-9]{64}$/),
  platform: z.string().max(32), arch: z.string().max(32),
  insecure_transport: z.boolean().default(false),
  /** gh-657: admin-minted enrollment token. Optional so open (code-compare)
   *  enrollment keeps working; never persisted — only its hash is matched. */
  enroll_token: z.string().regex(/^uw_enroll_[a-f0-9]{64}$/).optional(),
}).strict();
export type NodeEnrollmentInput = z.input<typeof nodeEnrollmentSchema>;
export type NodeError = { error: string; status_code: number; retry_after?: number };
export interface NodeAuthContext { remote_addr?: string; user_agent?: string; presented_node_id?: string; presented_build_time?: string }
export interface NodePrincipal { node_id: string; token_id: string; expires_at: string; session_id: string | null; policy: NodePolicy }
export interface NodeEnrollment { id: string; code: string; expires_at: string; retry_after: number }
export interface NodeCredential { version: 1; url: string; node_id: string; token: string; expires_at: string; insecure_transport: boolean; urls?: string[] }
export const nodeCredentialSchema = z.object({ version: z.literal(1), url: z.string().url(), node_id: z.string(), token: z.string().regex(/^uw_node_[a-f0-9]{64}$/), expires_at: z.string().datetime(), insecure_transport: z.boolean(), urls: z.array(z.string().url()).optional() }).strict();
export const NODE_RESULT_LIMIT = 64000;
export const NODE_CONFIG_PAYLOAD_LIMIT = 32768;
/** Daemon feature token: this daemon can apply configure-node pushes. */
export const NODE_FEATURE_CONFIGURE = 'configure-node';
/** Daemon feature token: this daemon carries an injected updater and can
 *  apply update jobs (gh-279). The updater is never OSS code — an OSS daemon
 *  attests no token and update jobs cannot route to it. */
export const NODE_FEATURE_UPDATE = 'update';
/** gh-279: the one fleet-wide desired-build pin scope. Per-node/group scopes
 *  can be added as more rows later; the heartbeat carries only this pin. */
export const NODE_PIN_ALL = 'all_nodes_v1';
/** Release identifier for pins and update targets: exact semver (optional
 *  prerelease) or a dist-tag. Never a URL, path, or argument fragment. */
export const nodeVersionTarget = z.string().regex(/^(?:\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|[a-z][a-z0-9-]{0,31})$/).max(64);
export const pinnedBuildSchema = z.object({
  version: nodeVersionTarget,
  artifact_url: z.string().url().max(2048).optional(),
  artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** `hmac-sha256:<64hex>` over the artifact bytes under the fleet pin key. */
  artifact_signature: z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/).optional(),
}).strict();
export type PinnedBuild = z.infer<typeof pinnedBuildSchema> & { set_by?: string; set_at?: string };
/** Node-reported convergence state for the current pin, attested in inventory. */
export const pinStatusSchema = z.object({
  target: z.string().max(64),
  phase: z.enum(['verifying', 'applied', 'failed']),
  reason: z.string().max(512).optional(),
  at: z.string().max(64),
}).strict();
export type PinStatus = z.infer<typeof pinStatusSchema>;
export const NODE_POLL_MAX_WAIT = 25;
/** gh-333: node session TTL. Sliding — every authenticated heartbeat extends it,
 *  so a live daemon's session never hard-expires mid-job (which 401'd every
 *  poll/renew and aborted every running child once an hour). */
export const NODE_SESSION_SECONDS = 3600;
export const NODE_LEASE_SECONDS = 60;
/** gh-470: node credentials hard-expire after this TTL; the daemon rotates
 *  once inside the renewal window so an approved node never lapses. */
export const NODE_CREDENTIAL_TTL_SECONDS = 30 * 86400;
export const NODE_CREDENTIAL_RENEW_SECONDS = 7 * 86400;
export const nodeSpecSchema = z.object({
  version: z.literal(1),
  kind: z.enum(NODE_JOB_KINDS),
  workspace_id: z.string().min(1).max(128).optional(),
  timeout_seconds: z.number().int().min(1).max(14400).optional(), // gh-332: L/XL tasks need >1h
  idempotency_key: z.string().min(1).max(128).optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
}).strict().superRefine((value, ctx) => {
  // configure-node carries a whole node-executors.json; everything else stays small.
  if (JSON.stringify(value.payload).length > (value.kind === 'configure-node' ? NODE_CONFIG_PAYLOAD_LIMIT : 8192)) {
    ctx.addIssue({ code: 'custom', message: 'payload too large', path: ['payload'] });
  }
});
export type NodeSpec = z.output<typeof nodeSpecSchema>;
/** Protocol cap on a node's advertised worker slots (gh-91). */
export const NODE_MAX_CONCURRENCY = 8;
export const nodePollSchema = z.object({
  session_id: z.string().min(1).max(64),
  wait_seconds: z.number().int().min(0).max(NODE_POLL_MAX_WAIT).default(0),
  /** Job ids this daemon already holds (gh-91). The lease path skips
   *  re-delivering held jobs the caller is already running, so idle slots
   *  wait for real work instead of livelock-looping on a held job. */
  held_job_ids: z.array(z.string().max(64)).max(NODE_MAX_CONCURRENCY).default([]),
}).strict();
export const nodeRenewSchema = z.object({
  session_id: z.string().min(1).max(64),
  lease_token: z.string().min(1).max(128),
  result: z.string().max(NODE_RESULT_LIMIT).optional(),
}).strict();
export const nodeFinishSchema = z.object({
  session_id: z.string().min(1).max(64),
  lease_token: z.string().min(1).max(128),
  status: z.enum(['done', 'failed']),
  result: z.string().max(NODE_RESULT_LIMIT),
  result_metadata: z.record(z.string(), z.unknown()).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.result_metadata && JSON.stringify(value.result_metadata).length > 4096) {
    ctx.addIssue({ code: 'custom', message: 'result_metadata too large', path: ['result_metadata'] });
  }
});
/** gh-657: enrollment-token mint input. Policy defaults to the minimum a
 *  launch-agent worker needs; the admin can tighten it at mint time. */
export const ENROLL_TOKEN_PREFIX = 'uw_enroll_';
export const ENROLL_TOKEN_TTL_SECONDS = 7 * 86400;
/** A token-opened enrollment waits this long for admin approval (open
 *  code-compare enrollments keep their 10-minute window). */
export const ENROLL_TOKEN_APPROVAL_SECONDS = 86400;
export const enrollTokenMintSchema = z.object({
  label: z.string().trim().min(1).max(128),
  policy: nodePolicySchema.default({ allowed_task_types: ['launch-agent'], workspace_ids: [], repository_ids: [], allow_remote_config: false, allow_remote_update: false }),
  ttl_seconds: z.number().int().min(300).max(30 * 86400).default(ENROLL_TOKEN_TTL_SECONDS),
}).strict();
export type EnrollTokenMintInput = z.input<typeof enrollTokenMintSchema>;
export type EnrollTokenState = 'unused' | 'expired' | 'revoked' | 'pending' | 'approved' | 'polling' | 'enrolled' | 'node-revoked';
/** Collapse a node_enroll_tokens row (joined with its enrollment + node) into
 *  the single state the "Add a worker" pane renders. Never returns hashes. */
export function projectEnrollToken(row: any, now = Date.now()) {
  let policy: unknown = {};
  try { policy = typeof row.policy_json === 'string' ? JSON.parse(row.policy_json) : row.policy_json ?? {}; } catch { policy = {}; }
  let device: any = {};
  try { device = row.metadata_json ? (typeof row.metadata_json === 'string' ? JSON.parse(row.metadata_json) : row.metadata_json) : {}; } catch { device = {}; }
  let state: EnrollTokenState;
  if (row.node_state === 'revoked') state = 'node-revoked';
  else if (row.revoked_at) state = 'revoked';
  else if (row.node_id && row.node_state) state = row.last_poll_at ? 'polling' : row.enrollment_status === 'redeemed' ? 'enrolled' : 'approved';
  else if (row.enrollment_status === 'pending' && Date.parse(row.enrollment_expires_at) > now) state = 'pending';
  else if (!row.enrollment_id && Date.parse(row.expires_at) > now) state = 'unused';
  else state = 'expired';
  return {
    id: row.id, label: row.label, state, policy, created_by: row.created_by, created_at: row.created_at,
    expires_at: row.expires_at, used_at: row.used_at ?? null, revoked_at: row.revoked_at ?? null,
    enrollment_id: row.enrollment_id ?? null, node_id: row.node_id ?? null, last_poll_at: row.last_poll_at ?? null,
    device: row.enrollment_id ? { name: device.name ?? null, platform: device.platform ?? null, arch: device.arch ?? null } : null,
  };
}
export const ENROLL_TOKEN_LIST_SQL = `SELECT t.id,t.label,t.policy_json,t.created_by,t.created_at,t.expires_at,t.used_at,t.revoked_at,t.enrollment_id,
  e.status AS enrollment_status, e.expires_at AS enrollment_expires_at, e.metadata_json, e.node_id, n.state AS node_state, n.last_poll_at
  FROM node_enroll_tokens t LEFT JOIN node_enrollments e ON e.id=t.enrollment_id LEFT JOIN nodes n ON n.id=e.node_id
  ORDER BY t.created_at DESC LIMIT 100`;
export const nodeHash = (value: string) => createHash('sha256').update(value).digest('hex');
export const nodeSecret = () => randomBytes(32).toString('hex');
export const nodeExpiry = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
export const NODE_AUTH_BACKOFF_MAX_SECONDS = 60;
export const NODE_AUTH_FAILURE_RESET_MS = 10 * 60 * 1000;
export const nodeCredentialFingerprint = (token: string) => nodeHash(token).slice(0, 16);
export const nodeAuthRetryAfterSeconds = (failures: number) => Math.min(NODE_AUTH_BACKOFF_MAX_SECONDS, 2 ** Math.max(0, Math.floor(failures) - 1));
export function nodeAuthBackoffMs(failures: number, retryAfterSeconds = 0, random = Math.random) {
  const baseMs = (retryAfterSeconds > 0 ? retryAfterSeconds : nodeAuthRetryAfterSeconds(failures)) * 1000;
  const jitterCap = Math.min(1000, Math.floor(baseMs * 0.2));
  return baseMs + Math.floor(random() * (jitterCap + 1));
}
/** gh-755: admin-controlled operational state. `running` nodes take work;
 *  `paused` and `draining` nodes are leased nothing new, while jobs already
 *  running renew and finish normally. Neither kills anything. */
export const NODE_OPERATIONAL_STATES = ['running', 'paused', 'draining'] as const;
export type NodeOperationalState = typeof NODE_OPERATIONAL_STATES[number];
export const NODE_OPERATIONAL_AUDIT: Readonly<Record<NodeOperationalState, string>> = { running: 'resumed', paused: 'paused', draining: 'drain_started' };
export const nodeOperationSchema = z.object({
  state: z.enum(NODE_OPERATIONAL_STATES),
  actor: z.string().trim().min(1).max(128),
  reason: z.string().trim().max(512).default(''),
}).strict().refine(v => v.state === 'running' || v.reason.length > 0, 'reason required to pause or drain a node');
export type NodeOperationInput = z.input<typeof nodeOperationSchema>;
/** Effective state; the legacy enrollment state 'draining' counts as draining. */
export function nodeOperationalState(node: { state?: string; operational_state?: string | null }): NodeOperationalState {
  if (node.operational_state === 'paused' || node.operational_state === 'draining') return node.operational_state;
  return node.state === 'draining' ? 'draining' : 'running';
}
export const nodeAcceptsWork = (node: { state?: string; operational_state?: string | null }): boolean => nodeOperationalState(node) === 'running';
/** Resolve an operator's node reference: exact id, else a unique name. */
export function resolveNodeRef<T extends { id: string; name: string }>(rows: T[], ref: string): T | NodeError {
  const byId = rows.find(r => r.id === ref);
  if (byId) return byId;
  if (rows.length === 1) return rows[0];
  return rows.length
    ? nodeError(`node name ${ref} is ambiguous: ${rows.map(r => r.id).join(', ')}; use the id`, 409)
    : nodeError('node unavailable', 404);
}
/** Agents are named harness@node. True when every live node with the agent's
 *  host name is out of rotation, so mailbox dispatch must skip the agent. */
export function outOfRotationAgent(rows: { name: string; state?: string; operational_state?: string | null }[]): (agentId: string) => boolean {
  const accepting = new Set(rows.filter(nodeAcceptsWork).map(r => r.name));
  const parked = new Set(rows.filter(r => !nodeAcceptsWork(r) && !accepting.has(r.name)).map(r => r.name));
  return agentId => parked.has(agentId.slice(agentId.indexOf('@') + 1)) && agentId.includes('@');
}
export const NODE_ONLINE_MS = 45_000;
export const NODE_STALE_MS = 120_000;
/** Sweeper/renew grace ceiling: a live-claimed job is lease-extended instead of
 *  lease_lost while its runner heartbeats it as active, but never beyond this
 *  total runtime — a bound against a runner that claims a job it cannot finish. */
export const NODE_JOB_GRACE_MAX_MS = 30 * 60 * 1000;
/** gh-332: the grace ceiling for one job. A job whose spec budgets more than
 *  30 minutes (estimate-scaled launch-agent timeouts reach 4h) keeps the stall
 *  grace for its whole budget plus a margin for the executor's kill path —
 *  otherwise a 45-minute-old L job hit by a DB stall is failed lease_lost. */
export const NODE_JOB_GRACE_SLACK_MS = 5 * 60 * 1000;
export function nodeJobGraceMs(nodeSpec: unknown): number {
  let spec: any = nodeSpec;
  if (typeof spec === 'string') { try { spec = JSON.parse(spec); } catch { spec = undefined; } }
  const secs = Number(spec?.timeout_seconds);
  if (!Number.isFinite(secs) || secs <= 0) return NODE_JOB_GRACE_MAX_MS;
  return Math.max(NODE_JOB_GRACE_MAX_MS, secs * 1000 + NODE_JOB_GRACE_SLACK_MS);
}
/** Daemon-side give-up valve: while a job runs, renew failures are transient
 *  (5xx/429/network/timeout — the server-side live-claimed grace keeps the
 *  lease recoverable), but if no renew has been server-confirmed for this long
 *  past the last confirmed expiry, the runner truly cannot reach the control
 *  plane and the child is aborted. Bounds a job whose renews silently die. */
export const NODE_JOB_RENEW_GIVE_UP_MS = 15 * 60 * 1000;
/** Pull-through matching runs at most once per node per interval. The 50ms
 *  poll retry loop is cheap (queued-job lookup only); full dispatchToNode
 *  matching — dozens of synchronous queries + JSON parses — is throttled.
 *  Event-loop starvation otherwise delays /health, MCP, and lease renewals. */
export const NODE_DISPATCH_THROTTLE_MS = 3_000;
/** Poll retry cadence inside a long-poll: how often leaseNodeJob re-checks
 *  for work while holding a request open. 50ms × N slots × ~6 sync queries
 *  saturated the event loop (~1.7k queries + ~280 WAL commits/sec fleet-wide).
 *  500ms keeps pickup latency sub-second with 10× less churn. */
export const NODE_POLL_RETRY_MS = 500;
export const NODE_POLL_RETRY_MAX_MS = 4_000;
export const nodeHeartbeatSchema = z.object({
  session_id: z.string().min(1).max(64),
  capabilities_version: z.number().int().nonnegative().optional(),
  active_job_id: z.string().max(64).optional(),
  active_job_ids: z.array(z.string().max(64)).max(32).optional(),
  phase: z.enum(['idle', 'polling', 'running']).optional(),
}).strict();
export const nodeHarnessSchema = z.object({
  id: z.string().min(1).max(64),
  version: z.string().max(64).default('unknown'),
  installed: z.boolean().default(false),
  auth_status: z.enum(['ready', 'missing', 'unknown']).default('unknown'),
  /** gh-489: billing class — "per_request" harnesses (pplx) bill per call, so
   *  there is no vendor quota window to observe; dispatcher.billing_daily_caps
   *  is the local spend guard enforced against billing_usage. */
  billing: z.enum(['per_request']).optional(),
  quota: z.object({
    state: z.enum(['available', 'unknown', 'stale', 'exhausted']).default('unknown'),
    observed_at: z.string().optional(),
    /** When the operator says the quota window resets; exhausted entries with
     *  a past resets_at are eligible again (the next attest clears the state). */
    resets_at: z.string().optional(),
  }).strict().default({ state: 'unknown' }),
  /** gh-288: last end-to-end smoke job through this harness's configured
   *  argv. Readiness means proven: a failed smoke (other than quota) blocks
   *  launch routing and is surfaced as a provider issue. */
  smoke: z.object({
    ok: z.boolean(),
    at: z.string().max(64),
    kind: z.enum(['billing', 'rate_limit', 'auth', 'config', 'aborted', 'other']).optional(),
    detail: z.string().max(512).optional(),
    duration_ms: z.number().nonnegative().optional(),
  }).strict().optional(),
}).strict();
export const nodeInventorySchema = z.object({
  protocol_version: z.literal(1).default(1),
  daemon_version: z.string().max(32).optional(),
  build_time: z.string().datetime().nullable().optional(),
  os: z.string().max(32).optional(),
  arch: z.string().max(32).optional(),
  labels: z.array(z.string().max(64)).max(16).default([]),
  supported_operation_kinds: z.array(z.enum(NODE_OPERATION_KINDS)).max(NODE_OPERATION_KINDS.length).default([]),
  approved_workspace_ids: z.array(z.string().max(128)).max(32).default([]),
  max_concurrency: z.number().int().min(1).max(NODE_MAX_CONCURRENCY).default(1),
  current_slots: z.number().int().min(0).max(NODE_MAX_CONCURRENCY).default(0),
  harnesses: z.array(nodeHarnessSchema).max(16).default([]),
  /** Optional feature tokens the daemon supports — lets the server ship newer
   *  spec fields only to daemons that can parse them (e.g. "launch-model-flag"). */
  features: z.array(z.string().max(64)).max(32).default([]),
  /** gh-92: host capacity measurements behind the max_concurrency
   *  recommendation. Diagnostic only; the numeric max_concurrency remains the
   *  authoritative attestation for older control planes. */
  host_profile: z.object({
    cores: z.number().int().min(1),
    totalmem_bytes: z.number().int().nonnegative(),
    freemem_bytes: z.number().int().nonnegative(),
    loadavg1: z.number().nonnegative(),
    cgroup_memory_max_bytes: z.number().int().nonnegative().nullable(),
    cgroup_memory_current_bytes: z.number().int().nonnegative().nullable(),
    effective_totalmem_bytes: z.number().int().nonnegative(),
    effective_freemem_bytes: z.number().int().nonnegative(),
    recommended_concurrency: z.number().int().min(1).max(NODE_MAX_CONCURRENCY),
    concurrency_source: z.enum(["host-profile", "config-pin"]),
  }).strict().optional(),
  /** gh-279: convergence state for the desired-build pin, when one is set. */
  pin_status: pinStatusSchema.optional(),
}).strict();
export const nodeCapabilitiesSchema = z.object({
  session_id: z.string().min(1).max(64),
  version: z.number().int().nonnegative(),
  inventory: nodeInventorySchema,
}).strict();
export function nodePresence(lastSeenAt: unknown, now = Date.now()) {
  const seen = lastSeenAt ? Date.parse(isoTimestamp(lastSeenAt) ?? '') : NaN;
  const age = Number.isFinite(seen) ? now - seen : Number.POSITIVE_INFINITY;
  if (age <= NODE_ONLINE_MS) return 'online';
  if (age <= NODE_STALE_MS) return 'stale';
  return 'offline';
}
export function projectNode(node: any, now = Date.now()) {
  const last_seen_at = isoTimestamp(node.last_seen_at);
  const last_poll_at = isoTimestamp(node.last_poll_at);
  const capabilities_observed_at = isoTimestamp(node.capabilities_observed_at);
  const presence = nodePresence(last_seen_at, now);
  // gh-136: heartbeat alive + poll silent is the wedge shape — surface it as
  // its own signal instead of conflating with generic liveness.
  const pollAge = last_poll_at ? now - Date.parse(last_poll_at) : Number.POSITIVE_INFINITY;
  const seenAge = last_seen_at ? now - Date.parse(last_seen_at) : Number.POSITIVE_INFINITY;
  const poll_liveness = !last_poll_at ? 'unknown'
    : pollAge <= NODE_STALE_MS ? 'polling'
    : seenAge <= NODE_ONLINE_MS ? 'silent'   // heartbeating but not polling — wedge
    : presence;
  const liveness = node.state === 'revoked' ? 'revoked' : node.state === 'draining' ? `draining:${presence}` : presence;
  const capAge = capabilities_observed_at ? now - Date.parse(capabilities_observed_at) : Number.POSITIVE_INFINITY;
  const capabilities_freshness = !capabilities_observed_at ? 'unknown' : capAge <= NODE_STALE_MS ? 'fresh' : 'stale';
  let inventory: any = {};
  try { inventory = typeof node.capabilities_json === 'string' ? JSON.parse(node.capabilities_json || '{}') : (node.capabilities_json ?? {}); }
  catch { inventory = {}; }
  const harnesses = Array.isArray(inventory.harnesses) ? inventory.harnesses.map((h: any) => ({
    id: h.id, version: h.version ?? 'unknown', installed: Boolean(h.installed),
    auth_status: h.auth_status ?? 'unknown', quota: h.quota ?? { state: 'unknown' },
    ...(h.smoke ? { smoke: h.smoke } : {}),
  })) : [];
  return {
    id: node.id, name: node.name, state: node.state, liveness,
    operational_state: nodeOperationalState(node), operational_reason: node.operational_reason ?? null,
    operational_actor: node.operational_actor ?? null, operational_at: isoTimestamp(node.operational_at),
    credential_expires_at: isoTimestamp(node.credential_expires_at),
    credential_expires_in_days: node.credential_expires_at ? Math.round((Date.parse(node.credential_expires_at) - now) / 86400) / 1000 : null,
    last_seen_at, last_heartbeat_age_ms: last_seen_at ? now - Date.parse(last_seen_at) : null,
    last_poll_at, poll_liveness,
    current_job_id: node.current_job_id ?? null,
    capabilities_version: node.capabilities_version ?? 0,
    capabilities_freshness, capabilities_observed_at,
    daemon_version: inventory.daemon_version ?? 'unknown', build_time: inventory.build_time ?? null,
    supported_operation_kinds: inventory.supported_operation_kinds ?? [],
    harnesses,
  };
}
/** gh-288: a recorded smoke failure that is not a quota condition means the
 *  harness is present but cannot run jobs as configured — never route to it.
 *  Quota failures are left to quotaAllows so they clear at reset. */
export function smokeBlocks(harness: { smoke?: { ok?: boolean; kind?: string } } | undefined): boolean {
  const s = harness?.smoke;
  return Boolean(s && s.ok === false && s.kind !== 'billing' && s.kind !== 'rate_limit');
}
/** Quota gate shared by routing and job submission: available/unknown always
 *  pass; exhausted blocks until its resets_at window has passed. */
export function quotaAllows(quota: { state?: string; resets_at?: string } | undefined, now = Date.now()): boolean {
  const state = quota?.state ?? 'unknown';
  if (state === 'available' || state === 'unknown') return true;
  if (state === 'exhausted' && quota?.resets_at) {
    const resets = Date.parse(quota.resets_at);
    return Number.isFinite(resets) && resets <= now;
  }
  return false;
}

export const nodeError = (error = 'unauthorized', status_code = 401): NodeError => ({ error, status_code });
export const boundNodeResult = (value: string) => value
  .replace(/uw_(?:node|worker)_[a-f0-9]+/g, '[redacted]')
  .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, '$1[redacted]')
  .slice(-NODE_RESULT_LIMIT);
export const nodeReceiptDigest = (attemptId: string, status: string, result: string) =>
  nodeHash(`${attemptId}:${status}:${result}`);
export function isoTimestamp(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}
export function publicNodeJob(job: any) {
  if (!job) return null;
  let node_spec = job.node_spec;
  if (typeof node_spec === 'string') {
    try { node_spec = JSON.parse(node_spec); } catch { node_spec = {}; }
  }
  return {
    id: job.id, type: job.type, status: job.status, task_id: job.task_id ?? null,
    agent_id: job.agent_id, target_node_id: job.target_node_id, runner_id: job.runner_id ?? null,
    attempt_id: job.attempt_id ?? null, lease_token: job.lease_token ?? null,
    lease_expires: isoTimestamp(job.lease_expires), session_id: job.session_id ?? null,
    node_spec, result: job.result ?? '', outcome_reason: job.outcome_reason ?? null,
    receipt_digest: job.receipt_digest ?? null, receipt_status: job.receipt_status ?? null,
    retry_of: job.retry_of ?? null, created_at: isoTimestamp(job.created_at),
  };
}
export async function sleepSignal(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) throw Object.assign(new Error('canceled'), { canceled: true });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('canceled'), { canceled: true })); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Node fields needed for capability routing — what submit_node_task selects over. */
export interface NodeCandidate {
  id: string;
  policy_json: string;
  capabilities_json?: string | null;
  capabilities_observed_at?: string | null;
  last_seen_at?: string | null;
}

/** Shared policy+capability gate: may this node run spec?
 *  Mirrors the per-store nodePolicyAllows; kept here so both stores and the
 *  router apply one rule. Launch-agent additionally needs fresh capability
 *  observation plus an installed/auth-ready harness. */
export function nodeSpecAllowed(
  policy: NodePolicy,
  spec: { kind: string; workspace_id?: string; payload?: Record<string, unknown> },
  capabilitiesJson?: string,
  observedAt?: unknown,
  now = Date.now(),
): boolean {
  if (spec.kind === 'configure-node') {
    // gh-151: never auto-routed and never implied by allowed_task_types —
    // only an explicit per-node opt-in plus a daemon that can apply it.
    if (policy.allow_remote_config !== true) return false;
    try {
      const features = JSON.parse(capabilitiesJson || "{}").features;
      return Array.isArray(features) && features.includes(NODE_FEATURE_CONFIGURE);
    } catch { return false; }
  }
  if (spec.kind === 'update') {
    // gh-279: same triple gate as configure-node — per-node opt-in plus a
    // daemon attesting the update feature; never implied by allowed_task_types.
    if (policy.allow_remote_update !== true) return false;
    try {
      const features = JSON.parse(capabilitiesJson || "{}").features;
      return Array.isArray(features) && features.includes(NODE_FEATURE_UPDATE);
    } catch { return false; }
  }
  if (!policy.allowed_task_types.includes(spec.kind as NodePolicy["allowed_task_types"][number])) return false;
  if (spec.workspace_id && !policy.workspace_ids.includes(spec.workspace_id)) return false;
  try {
    const capabilities = JSON.parse(capabilitiesJson || "{}");
    if (spec.kind === 'launch-agent') {
      const harness = capabilities.harnesses?.find((h: any) => h.id === spec.payload?.harness);
      const observed = observedAt ? Date.parse(isoTimestamp(observedAt) ?? '') : NaN;
      if (!Number.isFinite(observed) || now - observed > NODE_STALE_MS || !harness?.installed || harness.auth_status !== 'ready' || smokeBlocks(harness) || !quotaAllows(harness.quota, now)) return false;
    }
    const kinds = capabilities.supported_operation_kinds;
    if (Array.isArray(kinds) && kinds.length && !kinds.includes(spec.kind)) return false;
  } catch { return false; }
  return true;
}

/** Pick the best eligible approved node for spec, or null when none can run it.
 *  Preference: online nodes with a free slot first, then online-busy, then
 *  offline (work queues until they return); deterministic id order breaks ties. */
export function selectNode(candidates: NodeCandidate[], spec: NodeSpec, now = Date.now()): string | null {
  const eligible = candidates.filter(n => {
    try { return nodeSpecAllowed(JSON.parse(n.policy_json), spec, n.capabilities_json ?? "{}", n.capabilities_observed_at, now); }
    catch { return false; }
  });
  if (!eligible.length) return null;
  const rank = (n: NodeCandidate) => {
    const online = nodePresence(n.last_seen_at, now) === 'online' ? 2 : 0;
    let free = 0;
    try {
      const caps = JSON.parse(n.capabilities_json || "{}");
      const max = Number(caps.max_concurrency ?? 1), cur = Number(caps.current_slots ?? 0);
      free = Number.isFinite(max) && Number.isFinite(cur) && cur < max ? 1 : 0;
    } catch { free = 1; }
    return online + free;
  };
  eligible.sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id));
  return eligible[0].id;
}

/** gh-332: daemon-reported failure causes persisted to jobs.outcome_reason, so
 *  healing watches can route a timeout kill (retry at same tier / raise the
 *  budget) differently from a harness crash. Anything else is dropped. */
// gh-327: hook_blocked / hook_skipped / hook_failed come from node pre_exec/post_exec hooks.
// gh-802: lease_lost is reported by a draining daemon that could not finish an in-flight job before shutdown.
export const NODE_OUTCOME_REASONS = ['timeout', 'aborted', 'exit_nonzero', 'spawn_error', 'hook_blocked', 'hook_skipped', 'hook_failed', 'quota_exhausted', 'env_broken', 'permission_refused', 'auth', 'work_failed', 'lease_lost'] as const;
export function nodeOutcomeReason(status: 'done' | 'failed', metadata: Record<string, unknown> | undefined): string | null {
  if (status !== 'failed') return null;
  const r = metadata?.outcome_reason;
  return typeof r === 'string' && (NODE_OUTCOME_REASONS as readonly string[]).includes(r) ? r : null;
}
/** gh-327: outcomes decided by a node hook rather than the harness. */
export const isHookOutcome = (reason: string | null | undefined): boolean => typeof reason === 'string' && reason.startsWith('hook_');
