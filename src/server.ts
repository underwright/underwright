import { BUILD_INFO } from "./build-info.js";
import { resolveStoreSelection } from "./store-select.js";
import { assertPolicyConfigured, policyStatus } from "./policy.js";
import { createWorkerServer } from './node-worker.js';
import { handleNodeHttp } from "./node-http.js";
import { nodePolicySchema, nodeSpecSchema } from "./node-protocol.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createHttpServer } from "node:http";
import { z } from "zod";
import { openStore } from "./store.js";
import { PgStore } from "./pstore.js";
import type { IStore } from "./istore.js";
import { indexWorkspace } from "./codeindex.js";
import { intakeDigest } from "./intake.js";
import { startLeaseSweeper, startOutboxDelivery } from "./sweeper.js";
import { startHelperHarvest } from "./helper-harvest.js";
import { startStarvationMonitor } from "./starvation.js";
import { startGithubSyncScheduler, type SyncIssues } from "./sync-scheduler.js";
import { startScheduler, type ScheduleHook } from "./scheduler.js";
import { handleDashboardRequest, dashboardAuth, sessionCookie, renderLoginForm, SESSION_COOKIE, type FleetContext } from "./dashboard.js";
import { handleGithubWebhookHttp, isGithubWebhookRequest, webhookSecretFromEnv } from "./webhook.js";
import { initTelemetry, telemetry } from "./telemetry.js";
import { startLoopWatch } from "./loopwatch.js";
import { guardedListener } from "./http-guard.js";
import { installPgRejectionGuard, withPgOperation } from "./pg-ops.js";
import { normalizeOutboxQuery, parseEventsQuery } from "./outbox.js";
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { foldHeadSha, HEAD_SHA_RE } from "./review-sha.js";
import { getAutonomyPolicy } from "./autonomy.js";
import { HaController, isFencedError, roleUrl, type HaReadiness } from "./ha.js";

/** Adapters wired by the entrypoint (cli.ts / pro serve) — the depcruise
 *  github-adapter-only rule keeps server.ts from importing github.ts. */
export interface ServeDeps {
  githubSync?: {
    issues?: SyncIssues;
    prs?: (store: IStore, repo: string) => Promise<unknown>;
    /** ADR-0017: post a signed decision mirror comment to the linked GitHub issue/PR. */
    mirrorDecision?: (store: IStore, decision: any) => Promise<{ mirrored: boolean; url?: string; target?: string; error?: string }>;
  };
  /** gh-64: named hooks for policy `schedule` actions (e.g. a `groom` override). */
  scheduleHooks?: Record<string, ScheduleHook>;
  /** gh-574: extra HTTP routes registered by plugins (e.g. pro's
   *  /v1/observations ship ingest). Exact path match, query ignored;
   *  matched before the dashboard/404 fallthrough. */
  extraRoutes?: ExtraRoute[];
}

export interface ExtraRoute {
  path: string;
  handler: (store: IStore, req: IncomingMessage, res: ServerResponse, token: string | undefined) => Promise<void> | void;
}

// gh-574: the plugin surface pro builds on — capacity-plane registration +
// the policy types providers parse. Also available as underwright/capacity.
export { registerCapacityProvider, registerJobFailureReporter, localCapacityProvider, resolveCapacityProvider, isoTimestampOrUndefined } from "./capacity.js";
export type { CapacityProvider, CapacityProviderFactory, CapacitySnapshot, CapacityQuery, JobFailureReport, JobFailureReporter, JobFailureReporterStore } from "./capacity.js";
export { loadPolicy } from "./policy.js";
export type { Policy } from "./policy.js";

const isDashboardPath = (path: string | undefined): boolean => {
  const p = (path ?? "").split("?")[0];
  return p === "/" || /^\/(board|task|inbox|tasks|messages|chat|login|logout|fleet|autonomy)(\/|$)/.test(p);
};

/** gh-656: read a urlencoded /login body, capped small — null when oversized. */
async function readLoginForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 8 * 1024) return null;
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

export { formatFleetStatus } from "./fleet-status.js";
// cli.ts reaches the store through this module so the edge stays cli → server → store.
export { openStore };

const text = (data: unknown) => ({
  content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});

export function createServer(store: IStore, adminConfigured = Boolean(process.env.UNDERWRIGHT_TOKEN), deps: ServeDeps = {}) {
  const server = new McpServer(
    { name: "underwright", version: BUILD_INFO.version },
    { instructions: `Underwright is the shared control plane for agentic development on this workspace.
Rules of engagement:
1. Before writing shared code, call search_context — reuse helpers that exist.
2. Claim a task before working on it; renew the lease on long work.
3. Coordinate through artifacts posted to tasks, never through side channels.
4. Done requires evidence: report_evidence citing the task's acceptance criteria before complete_task.
5. Prefer submit_job for long-running work (tests, builds) over running it in-context.
6. Work the board until idle. After complete_task or release_task, read inbox. A message "your next task: <id>" is your assignment — claim it if you do not hold it, then repeat until no next task arrives.
7. Anti-escalation: before asking a human, search_context for helpers, check artifacts and handoffs on the task, and try the alternate harness CLI. If still blocked, post_artifact with kind "blocked" recording what was tried, send_message to the human, release_task, then read inbox and take the next dispatcher assignment. Do not go idle and do not stop silently.` }
  );

  const admin = async (work: () => unknown) => adminConfigured
    ? text(await work()) : text({ error: "Configure UNDERWRIGHT_TOKEN before administering nodes" });
  server.tool("list_nodes", "List enrolled nodes (administrator only).", {},
    async () => admin(() => store.listNodes()));
  server.tool("list_node_enrollments", "List bounded pending/recent enrollment metadata; codes are shown only on the device.", {},
    async () => admin(() => store.listNodeEnrollments()));
  server.tool("approve_node_enrollment", "Approve the code compared on the enrolling device; configure explicit node policy.", {
    enrollment_id: z.string().max(64), code: z.string().max(64), policy: nodePolicySchema,
  }, async a => admin(() => store.approveNodeEnrollment(a.enrollment_id, a.code, a.policy, "admin")));
  server.tool("reject_node_enrollment", "Reject a pending enrollment.", { enrollment_id: z.string().max(64) },
    async a => admin(() => store.rejectNodeEnrollment(a.enrollment_id, "admin")));
  server.tool("mint_node_enroll_token", "Mint a single-node enrollment token (administrator only). The token is returned once; give it to the worker as `underwright node enroll <url> <token>` or UW_ENROLL. Approval grants `policy`.", {
    label: z.string().min(1).max(128), policy: nodePolicySchema.optional(), ttl_seconds: z.number().int().min(300).max(30 * 86400).optional(),
  }, async a => admin(() => store.mintNodeEnrollToken(a, "admin")));
  server.tool("list_node_enroll_tokens", "List enrollment tokens with their worker state (unused/pending/approved/polling/revoked). Secrets are never listed.", {},
    async () => admin(() => store.listNodeEnrollTokens()));
  server.tool("revoke_node_enroll_token", "Revoke an enrollment token and, if its node was approved, the node itself.", { token_id: z.string().max(64) },
    async a => admin(() => store.revokeNodeEnrollToken(a.token_id, "admin")));
  server.tool("revoke_node", "Revoke every credential and session for one node.", { node_id: z.string().max(64) },
    async a => admin(() => store.revokeNode(a.node_id, "admin")));
  server.tool("github_sync", "Import GitHub issues as gh-* tasks and close stale ones — same as `underwright github sync`, but through the board so fenced/HA stores can be synced over HTTP.", {
    repo: z.string().max(128),
  }, async a => admin(() => deps.githubSync?.issues ? deps.githubSync.issues(store, a.repo) : { error: "github adapter not wired by this entrypoint" }));
  server.tool("github_sync_prs", "Sync linked PR state into task evidence — `underwright github sync-prs` over HTTP.", {
    repo: z.string().max(128),
  }, async a => admin(() => deps.githubSync?.prs ? deps.githubSync.prs(store, a.repo) : { error: "github adapter not wired by this entrypoint" }));

  server.tool("autonomy_status", "Show effective board-level autonomy policy (mode, merge gates, risk exceptions, digest) and pause/freeze state for a repo (or all paused scopes).", {
    repo: z.string().max(128).optional(),
  }, async a => {
    const { loadPolicy } = await import("./policy.js");
    const policy = loadPolicy();
    const states = await store.listAutonomyStates();
    if (a.repo) {
      const effective = getAutonomyPolicy(a.repo, policy);
      const repoState = states.find((s: any) => s.scope === a.repo) ?? null;
      const fleet = states.find((s: any) => s.scope === "fleet") ?? null;
      return text({ repo: a.repo, effective, paused: { fleet, repo: repoState }, states });
    }
    return text({ states, note: "pass repo to see effective resolved policy + digest" });
  });

  server.tool("set_autonomy_pause", "Pause or resume board-level autonomy fleet-wide or for one repo. Audit-logged. Reflected promptly in merge/dispatch behavior.", {
    scope: z.string().min(1).max(128).describe("'fleet' for fleet-wide, or a repo slug like owner/name"),
    paused: z.boolean(),
    actor: z.string().min(1).max(128),
    reason: z.string().max(500).optional(),
  }, async a => admin(async () => {
    const state = await store.setAutonomyState(a.scope, a.paused, a.actor, a.reason);
    return { ok: true, state };
  }));
  server.tool("set_node_policy", "Replace an approved node's policy (administrator only). Set allow_remote_config:true to let submit_node_task push configure-node configs to it; allow_remote_update:true for update jobs.", {
    node_id: z.string().max(64), policy: nodePolicySchema,
  }, async a => admin(() => store.setNodePolicy(a.node_id, a.policy, "admin")));
  // gh-755: fleet operations. Pause/drain stop new leases; neither kills running work.
  server.tool("fleet_status", "One fleet snapshot (administrator only): per node the heartbeat, operational state, active/queued jobs, workspaces, harness auth/quota, capacity, and which repos it can work on or the exact blocker (missing_workspace, missing_harness_auth, quota_exhausted, paused, ...).", {},
    async () => admin(() => store.fleetStatus()));
  const nodeOp = { node: z.string().min(1).max(128).describe("node id, or its name when unique"), actor: z.string().trim().min(1).max(128).optional().describe("who is doing this, for the audit event (default admin)") };
  const why = z.string().trim().min(1).max(512).describe("recorded in the audit event and shown on the node");
  server.tool("pause_node", "Take a node out of rotation (administrator only): no new leases or dispatch. The daemon stays enrolled and visible, queued jobs wait, running jobs finish. Undo with resume_node.", { ...nodeOp, reason: why },
    async a => admin(() => store.setNodeOperationalState(a.node, { state: "paused", actor: a.actor ?? "admin", reason: a.reason })));
  server.tool("drain_node", "Drain a node before maintenance (administrator only): no new work, running jobs finish. fleet_status reports drained:true once nothing is running.", { ...nodeOp, reason: why },
    async a => admin(() => store.setNodeOperationalState(a.node, { state: "draining", actor: a.actor ?? "admin", reason: a.reason })));
  server.tool("resume_node", "Return a paused or draining node to rotation (administrator only).", { ...nodeOp, reason: why.optional() },
    async a => admin(() => store.setNodeOperationalState(a.node, { state: "running", actor: a.actor ?? "admin", reason: a.reason })));
  server.tool("set_pinned_build", "Pin the fleet-wide desired daemon build (administrator only). Nodes with allow_remote_update consume the pin on heartbeat, verify the artifact (checksum/signature) before swapping, and publish convergence; a failing node keeps its current build and keeps serving. Audited as pin_set.", {
    version: z.string().max(64),
    artifact_url: z.string().url().max(2048).optional(),
    artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    artifact_signature: z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/).optional(),
  }, async a => admin(() => store.setPinnedBuild({ ...a, actor: "admin" })));
  server.tool("get_pinned_build", "Read the fleet desired-build pin and per-node convergence — attested daemon_version vs pin, plus each node's published pin_status (administrator only).", {},
    async () => admin(() => store.getPinnedBuild()));
  server.tool("submit_node_task", "Queue a node-targeted job. Omit target_node_id to route to the best eligible approved node. configure-node and update kinds are admin-only and always need an explicit target_node_id. Legacy next_job consumers never receive these leases.", {
    target_node_id: z.string().min(1).max(64).optional(),
    node_spec: nodeSpecSchema,
    task_id: z.string().max(64).optional(),
    dedupe_key: z.string().min(1).max(128).optional(),
    retry_of: z.string().max(64).optional(),
  }, async a => admin(() => store.submitNodeTask({ ...a, agent_id: "admin" })));

  server.tool("board", "Show the task board: all tasks, who holds each claim, job counts.", {},
    async () => text(await store.board()));

  server.tool("digest", "Summarize board delta since a timestamp (standup digest) and optionally send the summary to an agent's mailbox.", {
    since: z.string().optional().describe("ISO8601 timestamp or relative window like 24h, 30m (default: 24h ago)"),
    to_agent: z.string().optional().describe("if set, send the formatted digest summary to this agent's mailbox"),
    from_agent: z.string().optional().describe("sender agent id when to_agent is set (default: underwright)"),
  }, async (a) => text(await store.digest(a)));

  server.tool("intake_digest", "Intake-lane visibility: untriaged tasks (open, missing estimate or ac_ids, or an executability DoR miss: workspace_unmapped, no_eligible_node, blocker_not_ready) and fossilized tasks (claimed/in_review/blocked, no evidence, no live claim, idle > stale_hours). Unsynced GitHub issues need the CLI: underwright digest --intake --repo O/N.", {
    stale_hours: z.number().positive().optional().describe("idle threshold for fossilized tasks (default 24)"),
  }, async (a) => text(await intakeDigest(store, { stale_hours: a.stale_hours })));

  server.tool("create_task", "Create a task on the board. Reference the spec and list its acceptance criterion ids.", {
    title: z.string(),
    description: z.string().optional(),
    spec_ref: z.string().optional().describe("path or URI of the governing spec"),
    blocked_by: z.array(z.string()).optional().describe("deps that must finish first — task ids, #N, owner/repo#N, or GitHub issue/PR URLs resolve to task ids; [] clears"),
    ac_ids: z.array(z.string()).optional().describe("acceptance criterion ids this task must prove"),
    priority: z.number().int().min(0).max(4).optional(),
    ownership: z.object({ paths: z.array(z.string()).optional(), symbols: z.array(z.string()).optional() }).optional()
      .describe("file globs / symbols this task owns"),
    type: z.enum(["feature", "bug", "deploy", "architecture", "docs", "tdd", "triage", "review"]).optional()
      .describe("task type — drives Definition-of-Done requirements at completion"),
    review_of: z.string().optional()
      .describe("subject task id. Sets type review and links the review. Code reviews wait until the subject is done. Architecture subjects are design reviews and are not blocked on the subject."),
    review_kind: z.enum(["code", "design"]).optional()
      .describe("code waits on the subject; design does not. Defaults from the subject type."),
    severity: z.enum(["low", "normal", "high", "critical"]).optional(),
    estimate: z.enum(["S", "M", "L"]).optional().describe("effort in agent-sessions"),
    cluster: z.string().optional()
      .describe("batching key for shared-branch clustering (gh-85); github sync sets it from cluster:<name> labels"),
    template: z.string().optional()
      .describe("task template id — expands AC scaffold, type, and a DoR checklist (builtin: feature/bug/architecture/tdd, or policy-defined)"),
    created_by: z.string().optional(),
  }, async (a) => text(await store.createTask(a)));

  server.tool("list_templates", "List task templates (builtin + policy-defined) that seed a task's AC scaffold, type, and DoR checklist.", {},
    async () => text(await store.listTemplates()));

  server.tool("update_task", "Update task fields — the triage action. Set type, severity, estimate, ac_ids before a task is claimable.", {
    task_id: z.string(),
    actor: z.string().describe("who is making the change"),
    title: z.string().optional(),
    description: z.string().optional(),
    spec_ref: z.string().optional(),
    blocked_by: z.array(z.string()).optional().describe("deps that must finish first — task ids, #N, owner/repo#N, or GitHub issue/PR URLs resolve to task ids; [] clears"),
    ac_ids: z.array(z.string()).optional(),
    type: z.enum(["feature", "bug", "deploy", "architecture", "docs", "tdd", "triage", "review"]).optional(),
    severity: z.enum(["low", "normal", "high", "critical"]).optional(),
    estimate: z.enum(["S", "M", "L"]).optional(),
    priority: z.number().int().min(0).max(4).optional(),
    cluster: z.string().optional().describe("batching key for shared-branch clustering (gh-85); \"\" clears it"),
  }, async (a) => {
    const { task_id, actor, ...patch } = a;
    return text(await store.updateTask(task_id, patch, actor ?? "unknown"));
  });

  server.tool("reopen_task", "Return a stored-blocked task to open (gh-571). Refused unless the task is blocked and every blocked_by dependency is finished; logs a status:open audit event and posts a note. Use after the cause of a blocked artifact is resolved.", {
    task_id: z.string(),
    actor: z.string().describe("who is reopening the task"),
    reason: z.string().optional().describe("why the block no longer applies — recorded in the audit event and note"),
  }, async (a) => text(await store.reopenTask(a.task_id, a.actor ?? "unknown", a.reason)));

  server.tool("list_tasks", "List tasks, optionally filtered by status.", {
    status: z.enum(["open", "claimed", "in_review", "done", "blocked"]).optional(),
  }, async ({ status }) => text(await store.listTasks(status)));

  server.tool("get_task", "Get a task with its claim state and full detail.", {
    task_id: z.string(),
  }, async ({ task_id }) => text(await store.getTask(task_id) ?? { error: "not found" }));

  server.tool("task_usage", "Summed token/cost usage across a task's finished jobs (all attempts).", {
    task_id: z.string(),
  }, async ({ task_id }) => text(await store.taskUsage(task_id)));

  server.tool("claim_task", "Atomically claim a task with a lease. Fails if another agent holds an unexpired claim.", {
    task_id: z.string(),
    agent_id: z.string().describe("stable identity for this agent/session"),
    ttl_seconds: z.number().int().optional().describe("lease duration, default 1800"),
    scope: z.object({ paths: z.array(z.string()).optional(), symbols: z.array(z.string()).optional() }).optional()
      .describe("subset of the task's ownership you're claiming"),
  }, async (a) => text(await store.claimTask(a.task_id, a.agent_id, a.ttl_seconds, a.scope)));

  server.tool("release_task", "Release your claim, returning the task to open.", {
    task_id: z.string(), agent_id: z.string(),
  }, async ({ task_id, agent_id }) => text(await store.releaseTask(task_id, agent_id)));

  server.tool("renew_lease", "Extend your claim's lease.", {
    task_id: z.string(), agent_id: z.string(), ttl_seconds: z.number().int().optional(),
  }, async (a) => text(await store.renewLease(a.task_id, a.agent_id, a.ttl_seconds)));

  server.tool("claim_resources", "Lock files/folders/entities so no other agent duplicates your intermediate work. Call check_locks first for batch conflict check.", {
    resources: z.array(z.string()).describe("file globs, folders, or entity refs e.g. 'src/db/**'"),
    agent_id: z.string(),
    task_id: z.string().optional(),
    ttl_seconds: z.number().int().optional(),
  }, async (a) => text(await store.claimResources(a.resources, a.agent_id, a.task_id, a.ttl_seconds)));

  server.tool("release_resources", "Release your resource locks.", {
    resources: z.array(z.string()),
    agent_id: z.string(),
  }, async (a) => text(await store.releaseResources(a.resources, a.agent_id)));

  server.tool("check_locks", "Check whether resources are locked by other agents. Returns only active conflicts — call before touching shared files.", {
    resources: z.array(z.string()),
  }, async (a) => text(await store.checkLocks(a.resources)));

  server.tool("send_message", "Send a direct message to another agent (e.g. blocked-on, handoff request). Keep it structured and short.", {
    to: z.string(), from: z.string(), body: z.string(), task_id: z.string().optional(),
  }, async (a) => text(await store.sendMessage(a.to, a.from, a.body, a.task_id)));

  server.tool("inbox", "Read your messages. Returns unread by default and marks them read.", {
    agent_id: z.string(), unread_only: z.boolean().optional(),
  }, async (a) => text(await store.inbox(a.agent_id, a.unread_only ?? true)));

  server.tool("watch_task", "Subscribe to a task — the control plane messages you when its status or jobs change. This is how agents de-register instead of polling.", {
    agent_id: z.string(), task_id: z.string(),
  }, async (a) => text(await store.watchTask(a.agent_id, a.task_id)));

  server.tool("post_artifact", "Post a durable artifact (spec, design, handoff, note, review, blocked) — the only inter-agent communication channel. kind blocked records an escalation after self-recovery fails.", {
    task_id: z.string().optional(),
    agent_id: z.string(),
    kind: z.enum(["spec", "design", "handoff", "note", "review", "blocked"]),
    title: z.string().optional(),
    content: z.string(),
  }, async (a) => text(await store.postArtifact(a)));

  server.tool("record_progress", "Append an event to the task's progress ledger — the thin coordination record the control plane reads for status, watch signals, and resume context. Write at each transition; keep summary one line, put evidence/next actions in details. Retrying with the same operation_id is safe.", {
    task_id: z.string(),
    agent_id: z.string(),
    status: z.enum(["started", "progress", "blocked", "done", "cancelled"]),
    summary: z.string().min(1).max(500),
    details: z.string().max(20000).optional(),
    operation_id: z.string().max(64).optional().describe("idempotency key — reuse to retry a write safely"),
  }, async (a) => text(await store.recordProgress(a)));

  server.tool("import_speckit", "Import Spec Kit markdown (constitution/spec/plan/tasks) as spec artifacts and link extracted ac_ids to task.ac_ids.", {
    path: z.string().optional().describe("path to a Spec Kit directory (.specify/specs) or markdown file"),
    task_id: z.string().optional().describe("existing task id to attach artifacts and link extracted ac_ids to"),
    agent_id: z.string(),
    create_tasks: z.boolean().optional().describe("when true, create board tasks from tasks.md items with linked ac_ids"),
    documents: z.array(z.object({
      doc_type: z.enum(["constitution", "spec", "plan", "tasks"]).optional(),
      title: z.string().optional(),
      content: z.string(),
    })).optional().describe("inline Spec Kit markdown documents"),
  }, async (a) => text(await store.importSpecKit(a)));

  server.tool("search_context", "Search shared knowledge: helpers, specs, handoffs, prior decisions. Call before writing new shared code.", {
    query: z.string(),
    kinds: z.array(z.enum(["helper", "artifact", "evidence", "symbol"])).optional(),
  }, async ({ query, kinds }) => text(await store.searchContext(query, kinds)));

  const codeStore = () => {
    const c = store as any;
    if (typeof c.searchSymbols !== "function") throw new Error("code index is only available on the SQLite store");
    return c;
  };

  server.tool("index_code", "Build or refresh the tree-sitter code index for a directory. Incremental: only files whose content changed are reparsed.", {
    root: z.string().optional().describe("directory to index (default: server working directory)"),
    agent_id: z.string().optional(),
  }, async ({ root, agent_id }) => text(await indexWorkspace(codeStore(), root ?? process.cwd(), agent_id ?? "indexer")));

  server.tool("search_symbols", "Find symbol definitions (functions, classes, methods, types…) by name in the code index.", {
    query: z.string(),
    kind: z.enum(["function", "class", "method", "interface", "type", "enum", "variable"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }, async ({ query, kind, limit }) => text(codeStore().searchSymbols(query, kind, limit)));

  server.tool("find_references", "List where a symbol name is referenced (calls, new, type uses, imports) in the code index.", {
    name: z.string(),
  }, async ({ name }) => text(codeStore().findReferences(name)));

  server.tool("blast_radius", "Transitive callers/users of a symbol: what could break if it changes. Name-based over-approximation.", {
    name: z.string(),
    depth: z.number().int().min(1).max(10).optional(),
  }, async ({ name, depth }) => text(codeStore().blastRadius(name, depth)));

  server.tool("register_helper", "Publish a reusable helper (utility, pattern, config, fixture) so other agents reuse it instead of duplicating. Include `content` (the source) so get_helper can serve it; identical content already in the library is rejected (content-hash dedupe) and returns duplicate_of.", {
    agent_id: z.string(),
    path: z.string(),
    symbol: z.string().optional(),
    kind: z.enum(["util", "pattern", "config", "fixture"]),
    summary: z.string(),
    content: z.string().max(65536).optional().describe("helper source; stored and served by get_helper"),
    usage: z.string().max(8000).optional().describe("how to call it: example invocation, args, caveats"),
    language: z.string().max(32).optional(),
    status: z.enum(["candidate", "curated"]).optional().describe("default candidate; curated means reviewed"),
  }, async (a) => text(await store.registerHelper(a)));

  server.tool("get_helper", "Fetch a helper's source + metadata from the reuse library by id (or path + symbol). Returns status (candidate|curated) and a stable module specifier (underwright:helper/<id>). Deprecated helpers are refused unless include_deprecated.", {
    id: z.string().optional(),
    path: z.string().optional(),
    symbol: z.string().optional(),
    include_deprecated: z.boolean().optional(),
  }, async (a) => text(await store.getHelper(a)));

  server.tool("list_helpers", "List reuse-library helpers (metadata only, no source). Excludes deprecated unless status=deprecated.", {
    status: z.enum(["candidate", "curated", "deprecated"]).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }, async (a) => text(await store.listHelpers(a)));

  server.tool("curate_helper", "Move a helper through its lifecycle: candidate → curated (reviewed, safe to reuse) → deprecated (never served as fresh).", {
    id: z.string(),
    status: z.enum(["candidate", "curated", "deprecated"]),
    agent_id: z.string(),
    reason: z.string().max(2000).optional(),
  }, async (a) => text(await store.curateHelper(a)));

  server.tool("harvest_helpers", "Propose candidate helpers from a job's changed files (scripts/**, utils/**, helpers/**, validators). Duplicates by content hash are reported, not re-registered.", {
    agent_id: z.string(),
    job_id: z.string().optional(),
    task_id: z.string().optional(),
    files: z.array(z.object({ path: z.string(), content: z.string().max(65536) })).max(100),
  }, async (a) => text(await store.harvestHelpers(a)));

  server.tool("report_evidence", "Attach proof of work to a task: a test run, CI check, review, or coverage result, citing which acceptance criteria it proves. Coverage output is parsed into structured lines/statements/branches/functions percentages.", {
    task_id: z.string(),
    agent_id: z.string(),
    kind: z.enum(["test_run", "ci_check", "review", "coverage", "deploy", "contract_test", "security_scan", "smoke_test", "mutation"]),
    command: z.string().optional(),
    exit_code: z.number().int().optional(),
    output: z.string().optional().describe("raw output; for kind=coverage pass the vitest text table or coverage-summary.json"),
    ac_ids: z.array(z.string()).optional(),
    head_sha: z.string().regex(HEAD_SHA_RE).optional().describe("for kind=review: the PR head commit you reviewed — the automerge gate only accepts reviews of the current head"),
  }, async (a) => text(await store.reportEvidence(foldHeadSha(a))));

  server.tool("complete_task", "Mark a task done. Refuses unless every declared acceptance criterion has cited evidence.", {
    task_id: z.string(), agent_id: z.string(),
  }, async ({ task_id, agent_id }) => text(await store.completeTask(task_id, agent_id)));

  server.tool("ask_decision", "Create a pending human-decision record on a task (ADR-0017). Options are structured; mark one recommended and optionally set an expiry/default so gates never proceed silently.", {
    task_id: z.string(),
    question: z.string().min(1),
    options: z.array(z.object({
      id: z.string().min(1),
      label: z.string().min(1),
      recommended: z.boolean().optional(),
      details: z.string().optional(),
    })).min(2),
    recommended: z.string().optional().describe("option id the agent recommends"),
    expires_at: z.string().optional().describe("ISO timestamp; on expiry the default applies (never silent proceed)"),
    default_option: z.string().optional().describe("option id applied automatically on expiry"),
    gate: z.string().optional().describe("gate kind; use 'decision_gate' to block lifecycle transitions until decided"),
    supersedes: z.string().optional().describe("prior decision id this replaces (history stays append-only)"),
    decider: z.string().optional().describe("expected decider identity; when set, record_decision refuses any other decider"),
    created_by: z.string().min(1),
  }, async (a) => text(await store.askDecision(a)));

  server.tool("list_pending_decisions", "List pending human decisions, optionally scoped to a task. Answers 'what is waiting on a human?'.", {
    task_id: z.string().optional(),
  }, async ({ task_id }) => text(await store.listPendingDecisions(task_id)));

  server.tool("record_decision", "Record the chosen option for a decision. Refuses unknown options and refuses expired non-default choices. Writes audit; mirrors to the linked GitHub issue/PR when configured.", {
    decision_id: z.string(),
    chosen_option: z.string().optional(),
    chosen: z.string().optional().describe("alias for chosen_option"),
    decider: z.string().min(1),
    source: z.string().optional().describe("required when recorded_by is agent, e.g. 'chat, 2026-12-24'"),
    recorded_by: z.enum(["human", "agent"]),
    actor: z.string().optional(),
  }, async (a) => {
    const chosen_option = a.chosen_option ?? a.chosen;
    if (!chosen_option) return text({ error: "chosen_option (or chosen) is required" });
    const res: any = await store.recordDecision({ ...a, chosen_option });
    if (res && !res.error && deps?.githubSync?.mirrorDecision) {
      try {
        const mirror = await deps.githubSync.mirrorDecision(store, res);
        if (mirror?.mirrored) {
          // mirrorDecisionToGithub persists the durable row through markDecisionMirrored;
          // reflect the same metadata in this MCP response.
          if (mirror.url) res.github_comment_url = mirror.url;
          res.github_target = mirror.target;
          res.mirrored = true;
        } else {
          res.mirrored = false;
          if (mirror?.error) res.mirror_error = mirror.error;
        }
      } catch (e: any) {
        res.mirrored = false;
        res.mirror_error = e?.message ?? String(e);
      }
    }
    return text(res);
  });

  server.tool("submit_job", "Submit long-running work (test/build/deploy/review) to the job queue and continue other work. Don't poll in-context — check job_status later or let the runner callback.", {
    agent_id: z.string(),
    task_id: z.string().optional(),
    type: z.enum(["test", "build", "deploy", "review", "agent"]),
    command: z.string().min(1).optional(),
    host: z.string().min(1).optional(),
    target_agent_id: z.string().min(1).optional(),
    agent: z.object({
      executable: z.string().min(1),
      args: z.array(z.string()),
      prompt: z.string().min(1),
      harness: z.string().min(1).optional().describe("harness name for the omnigent backend; defaults to the executable basename"),
      backend: z.enum(["raw", "omnigent"]).optional().describe("omnigent launches via `omni run`; raw (default) runs the CLI directly"),
      server: z.string().min(1).optional().describe("remote omnigent server URL (`omni run --server`)"),
    }).optional(),
  }, async (a) => text(await store.submitJob(a)));

  server.tool("next_job", "Atomically lease the next eligible job. Supply the runner identity and host; retain lease_token for heartbeats and completion.", {
    agent_id: z.string().min(1), host: z.string().min(1),
    ttl_seconds: z.number().int().min(5).max(3600).optional(),
  }, async (a) => text(await store.nextJob(a.agent_id, a.host, a.ttl_seconds)));

  server.tool("renew_job", "Renew an owned job lease and upload a bounded live output snapshot.", {
    job_id: z.string(), agent_id: z.string(), lease_token: z.string(),
    ttl_seconds: z.number().int().min(5).max(3600).optional(), result: z.string().optional(),
  }, async (a) => text(await store.renewJob(a.job_id, a.agent_id, a.lease_token, a.ttl_seconds, a.result)));

  server.tool("finish_job", "Finish a job only while holding its current lease. Stale or foreign runners are rejected.", {
    job_id: z.string(), agent_id: z.string(), lease_token: z.string(),
    status: z.enum(["done", "failed"]), result: z.string(),
  }, async (a) => text(await store.finishJob(a.job_id, a.status, a.result, a.agent_id, a.lease_token)));

  server.tool("job_status", "Check a submitted job's status and result.", {
    job_id: z.string(),
  }, async ({ job_id }) => text(await store.getJob(job_id) ?? { error: "not found" }));

  server.tool("audit_log", "Recent control-plane events (who did what, when).", {
    limit: z.number().int().optional(),
  }, async ({ limit }) => text(await store.auditLog(limit)));

  return { server, store };
}

export async function serve(dbPath: string, deps: ServeDeps = {}) {
  const { server, store } = createServer(await openStore(dbPath), Boolean(process.env.UNDERWRIGHT_TOKEN), deps);
  const stopSweeper = startLeaseSweeper(store);
  const stopSync = deps.githubSync?.issues ? startGithubSyncScheduler(store, deps.githubSync.issues) : async () => {};
  const stopAll = async () => { await stopSync(); await stopSweeper(); };
  const onEnd = () => { void server.close(); };
  server.server.onclose = () => {
    process.stdin.off("end", onEnd);
    void stopAll().then(() => store.close()).catch(error => console.error("[underwright] shutdown failed:", error));
  };
  process.stdin.once("end", onEnd);
  try {
    await server.connect(new StdioServerTransport());
  } catch (error) {
    process.stdin.off("end", onEnd);
    await stopAll();
    await store.close();
    throw error;
  }
  return server;
}

function bearerMatches(header: string | undefined, token: string): boolean {
  const a = Buffer.from(header ?? ""); const b = Buffer.from(`Bearer ${token}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** gh-326 pull cursor: GET /events?after=<id>&types=<csv>&limit=<n>. Bearer
 *  UNDERWRIGHT_TOKEN when configured (scoped node/worker tokens are refused
 *  upstream). Returns strictly ascending events and `next_after`; consumers
 *  persist next_after and resend it — at-least-once, no server-side state. */
export async function handleEventsHttp(store: IStore, req: IncomingMessage, res: ServerResponse, token: string | undefined) {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify(body));
  if (token && !bearerMatches(req.headers.authorization, token)) {
    json(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" }); return;
  }
  if (req.method !== "GET") { json(405, { error: "method not allowed" }, { allow: "GET" }); return; }
  let query;
  try { query = normalizeOutboxQuery(parseEventsQuery(new URL(req.url ?? "/", "http://underwright.local").searchParams)); }
  catch (error: any) { json(400, { error: String(error?.message ?? error) }); return; }
  try {
    const page = await store.listOutboxEvents(query);
    json(200, { ...page, has_more: page.events.length === query.limit });
  } catch (error: any) {
    if (error instanceof RangeError) { json(400, { error: error.message }); return; }
    console.error("[underwright] /events failed:", error);
    json(500, { error: "events query failed" });
  }
}

/** Shared control plane over HTTP — agents on any machine connect to /mcp.
 *  Bearer auth required when UNDERWRIGHT_TOKEN is set. /health stays open.
 *  POST /github/webhook stays open and authenticates with the HMAC secret. */
/** gh-657: what the fleet pane needs from the request — never a secret. */
function fleetContext(req: IncomingMessage, token: string | undefined): FleetContext {
  const proto = String(req.headers["x-forwarded-proto"] ?? ((req.socket as { encrypted?: boolean }).encrypted ? "https" : "http")).split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost").split(",")[0].trim();
  let origin = process.env.UNDERWRIGHT_PUBLIC_URL?.replace(/\/+$/, "");
  if (!origin) { try { origin = new URL(`${proto === "https" ? "https" : "http"}://${host}`).origin; } catch { origin = undefined; } }
  return {
    origin, adminConfigured: Boolean(token),
    image: process.env.UNDERWRIGHT_WORKER_IMAGE || undefined,
    githubConnected: Boolean(process.env.UNDERWRIGHT_GITHUB_WEBHOOK_SECRET || process.env.GITHUB_WEBHOOK_SECRET || process.env.GITHUB_APP_ID || process.env.GH_TOKEN || process.env.GITHUB_TOKEN),
  };
}

export async function serveHttp(dbPath: string, host: string, port: number, token?: string, deps: ServeDeps = {}) {
  // gh-283: refuse to start on an explicitly configured but missing policy —
  // DEFAULT_POLICY disables dispatch and the outage looks like idle polls.
  const policy = assertPolicyConfigured();
  const store = await openStore(dbPath);
  if (!policy.loaded) {
    console.error(`[underwright] WARNING: control plane starting without a policy file — ${policy.warning}`);
    await store.log("policy", policy.path, "policy_missing", "server", policy);
  }
  const telemetryFile = dbPath.replace(/\.[^.]+$/, "") + "-telemetry.jsonl";
  return serveHttpStore(store, host, port, token, telemetryFile, deps, { loops: true });
}

interface ServeStoreOptions {
  /** HA mode: readiness probe gating every surface except /health and
   *  /ha/readiness. Non-ready instances answer 503 with a leader hint. */
  readiness?: () => HaReadiness;
  /** Start the control-plane loops immediately (default). serveHa passes
   *  false and ties them to leadership transitions instead. */
  loops?: boolean;
  /** Extra shutdown work before the store closes (stop election, loops). */
  onClose?: () => Promise<void> | void;
}

function gatedReply(res: ServerResponse, ready: HaReadiness) {
  const headers: Record<string, string> = {
    "content-type": "application/json", "cache-control": "no-store", "retry-after": "3",
  };
  if (ready.leader_url) headers["x-underwright-leader"] = ready.leader_url;
  res.writeHead(503, headers).end(JSON.stringify({ error: "not leader", retry_after: 3, ...ready }));
}

/** Every control-plane background loop. serveHttp runs them for the life of
 *  the process; serveHa starts and stops them with leadership so a standby
 *  never double-delivers webhooks, schedules or sweeps. */
function startControlPlaneLoops(store: IStore, deps: ServeDeps) {
  const stopSweeper = startLeaseSweeper(store);
  // gh-275: starvation alerting runs only on the shared control plane, not
  // per-agent stdio servers.
  const stopStarvation = startStarvationMonitor(store);
  // gh-326: outbox webhook delivery is likewise control-plane only, so
  // stdio processes never race on subscriber cursors.
  const stopOutbox = startOutboxDelivery(store);
  const stopLoopWatch = startLoopWatch(Number(process.env.UNDERWRIGHT_LOOP_STALL_MS ?? 2000), Number(process.env.UNDERWRIGHT_LOOP_CHECK_MS ?? 5000));
  const stopSync = deps.githubSync?.issues ? startGithubSyncScheduler(store, deps.githubSync.issues) : async () => {};
  // gh-64: declarative policy `schedule` cadences fire from inside the shared
  // control plane (like starvation, not per-agent stdio servers).
  const stopSchedule = startScheduler(store, { hooks: deps.scheduleHooks });
  // gh-558: harvest helper candidates from completed jobs, no human prompt.
  const stopHarvest = startHelperHarvest(store);
  return async () => { await stopHarvest(); await stopSchedule(); await stopSync(); stopLoopWatch(); await stopStarvation(); await stopOutbox(); await stopSweeper(); };
}

/** gh-266 — the loops belong to the lease holder. Repeated `active` events
 *  must not start a second set, and demotion or shutdown stops them exactly
 *  once even if both fire. */
export function leadershipLoopGate(start: () => () => Promise<void>) {
  let stop: (() => Promise<void>) | null = null;
  const halt = async () => {
    if (!stop) return;
    const stopping = stop;
    stop = null;
    await stopping().catch(error => console.error("[underwright] loop stop failed:", error));
  };
  return {
    async onState(state: string) {
      if (state === "active") {
        if (!stop) stop = start();
        return;
      }
      await halt();
    },
    close: halt,
    get running() { return stop !== null; },
  };
}

async function serveHttpStore(store: IStore, host: string, port: number, token: string | undefined, telemetryFile: string, deps: ServeDeps = {}, opts: ServeStoreOptions = {}) {
  // gh-136: control-plane telemetry — UNDERWRIGHT_TELEMETRY=file|stdout|off,
  // UNDERWRIGHT_TELEMETRY_FILE overrides the default JSONL path beside the DB.
  initTelemetry({ file: process.env.UNDERWRIGHT_TELEMETRY_FILE ?? telemetryFile });
  // gh-737: a transient PG rejection that escapes every handler is logged
  // and survived instead of exiting the leader.
  installPgRejectionGuard();
  const stopLoops = opts.loops === false ? null : startControlPlaneLoops(store, deps);
  const readiness = opts.readiness;
  let nodeRequests = 0;
  const http = createHttpServer(guardedListener(async (req, res) => {
    // HA gate: only the elected leader serves the fleet. Standbys answer
    // /ha/readiness and /health, and refuse everything else with a
    // retryable 503 carrying the leader's advertised URL.
    const ready = readiness?.();
    if (ready && !ready.ready) {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
        return;
      }
      if (req.url === "/ha/readiness") {
        const headers: Record<string, string> = {
          "content-type": "application/json", "cache-control": "no-store", "retry-after": "3",
        };
        if (ready.leader_url) headers["x-underwright-leader"] = ready.leader_url;
        res.writeHead(503, headers).end(JSON.stringify(ready));
        return;
      }
      gatedReply(res, ready);
      return;
    }
    if (req.url === "/ha/readiness" && ready) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(ready));
      return;
    }
    const reqStart = Date.now();
    res.on("finish", () => {
      const ms = Date.now() - reqStart;
      if (ms > 3000) console.error(`[underwright] slow request: ${req.method} ${req.url} ${ms}ms`);
      // per-request latency into telemetry — this is what "detect it as it
      // happens" needs; journal grep only finds the >3s tail after the fact.
      telemetry().metric("http.request_ms", ms, { method: req.method ?? "", path: (req.url ?? "").split("?")[0], status: res.statusCode });
    });
    if (req.url?.startsWith("/nodes/")) {
      if (nodeRequests >= 32) { res.writeHead(429, { "retry-after": "3" }).end(); return; }
      nodeRequests++;
      try { await withPgOperation("node", () => handleNodeHttp(store, req, res, Boolean(token))); }
      catch (error) {
        if (isFencedError(error) && !res.headersSent) {
          res.writeHead(503, { "content-type": "application/json", "retry-after": "3" })
            .end(JSON.stringify({ error: "not leader", retry_after: 3 }));
        } else if (!res.headersSent) res.writeHead(500).end('{"error":"node request failed"}');
      }
      finally { nodeRequests--; }
      return;
    }
    if (req.url === '/worker/mcp') {
      const workerToken = req.headers.authorization?.match(/^Bearer (uw_worker_[a-f0-9]{64})$/)?.[1];
      // gh-651: same fenced-write handling as the node plane — a standby
      // serving worker traffic hands back not-leader + leader_url instead of
      // an unhandled 500 so clients can follow the live plane.
      let auth: any;
      try { auth = workerToken ? await withPgOperation("worker-write", () => store.workerTool(workerToken, 'board', {})) : { error: 'unauthorized' }; }
      catch (error) {
        const emsg = error instanceof Error ? error.message : String(error);
        if (/\bfenced\b|not the leader|not an HA member/i.test(emsg)) {
          let leader_url: string | undefined;
          try { leader_url = await (store as typeof store & { leaderHint?: () => Promise<string | undefined> }).leaderHint?.(); }
          catch { leader_url = undefined; }
          res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: 'not-leader', ...(leader_url ? { leader_url } : {}) }));
          return;
        }
        throw error;
      }
      if (auth.error) { res.writeHead(401).end(); return; }
      const server = createWorkerServer(store, workerToken!, auth.scope === 'groom' ? 'groom' : 'task');
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }
    // Explicitly refuse scoped credentials even in legacy no-auth mode and query fallback.
    let supplied: string | null;
    try { supplied = new URL(req.url ?? "/", "http://underwright.local").searchParams.get("token"); }
    catch { res.writeHead(400).end(); return; }
    if (/^Bearer uw_(node|worker|enroll)_/.test(req.headers.authorization ?? "") || /^uw_(node|worker|enroll)_/.test(supplied ?? "")) {
      res.writeHead(401).end('{"error":"scoped credential cannot access admin surface"}'); return;
    }
    if (isGithubWebhookRequest(req.url)) {
      try {
        await handleGithubWebhookHttp(store, req, res, webhookSecretFromEnv());
      } catch (error) {
        console.error("[underwright] webhook failed:", error);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" }).end('{"error":"webhook handler failed"}');
        }
      }
      return;
    }
    if (req.url === "/events" || req.url?.startsWith("/events?")) {
      await handleEventsHttp(store, req, res, token);
      return;
    }
    // gh-574: plugin-registered routes (e.g. pro's /v1/observations) match
    // on the exact path before the dashboard/404 fallthrough.
    if (deps.extraRoutes?.length) {
      const routePath = req.url?.split("?")[0];
      const route = deps.extraRoutes.find(r => r.path === routePath);
      if (route) { await route.handler(store, req, res, token); return; }
    }
    if (token && req.url === "/mcp") {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401, { "www-authenticate": "Bearer" }).end('{"error":"unauthorized"}');
        return;
      }
    }
    if (req.url === "/mcp") {
      // Stateless mode: fresh transport + server per request — all shared
      // state lives in the store, so any agent can call any tool anytime.
      const { server } = createServer(store, Boolean(token), deps);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ...BUILD_INFO, policy: policyStatus(), store: storeStatus() }));
      return;
    }
    // Interactive dashboard: reads and form-posted mutations share the
    // dashboard token rule (bearer header or ?token= when a token exists).
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://underwright.local");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (isDashboardPath(url.pathname)) {
      if (url.pathname === "/logout") {
        res.writeHead(303, { location: "/board", "set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` }).end();
        return;
      }
      let auth = dashboardAuth(token, req.headers, url);
      if (url.pathname === "/login") {
        // gh-656: /login is the one dashboard path served ahead of the token gate.
        // Any already-valid credential (bearer, ?token=, cookie) keeps the old
        // token→cookie exchange; otherwise GET renders a form and POST checks it.
        let attempted = url.searchParams.has("token");
        if (!auth.ok && req.method === "POST") {
          const form = await readLoginForm(req);
          if (form === null) { res.writeHead(413).end(); return; }
          const submitted = form.get("token") ?? "";
          attempted = true;
          if (submitted) auth = dashboardAuth(token, { authorization: `Bearer ${submitted}` }, url);
        }
        if (!auth.ok) {
          const status = attempted ? 401 : 200;
          res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
            .end(renderLoginForm(attempted ? "Invalid token." : undefined));
          return;
        }
        // Trade the token for a session cookie so phone bookmarks/QR links stay token-free afterwards.
        const secure = req.headers["x-forwarded-proto"] === "https" || Boolean((req.socket as { encrypted?: boolean }).encrypted);
        const headers: Record<string, string> = { location: "/board", "cache-control": "no-store" };
        if (token) headers["set-cookie"] = sessionCookie(token, secure);
        res.writeHead(303, headers).end();
        return;
      }
      if (!auth.ok) {
        res.writeHead(401, { "www-authenticate": "Bearer" }).end('{"error":"unauthorized"}');
        return;
      }
      const isFleet = url.pathname === "/fleet" || url.pathname.startsWith("/fleet/");
      if (isFleet && auth.via === "query" && token) {
        // gh-657: the fleet pane never renders the admin token into links;
        // trade ?token= for the derived session cookie and drop it from the URL.
        const secure = req.headers["x-forwarded-proto"] === "https" || Boolean((req.socket as { encrypted?: boolean }).encrypted);
        res.writeHead(303, { location: "/fleet", "cache-control": "no-store", "set-cookie": sessionCookie(token, secure) }).end();
        return;
      }
      let body = new URLSearchParams();
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks).toString("utf8");
        if (raw.length > 512 * 1024) { res.writeHead(413).end(); return; }
        body = new URLSearchParams(raw);
      }
      let result;
      try {
        result = await handleDashboardRequest(store, req.method ?? "GET", url, body, token && !isFleet ? url.searchParams.get("token") ?? undefined : undefined, undefined, isFleet ? fleetContext(req, token) : {});
      } catch (error) {
        console.error("[underwright] dashboard request failed:", error);
        res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "dashboard error" }));
        return;
      }
      if (result.redirect) {
        res.writeHead(303, { location: result.redirect }).end();
        return;
      }
      if (result.error) {
        res.writeHead(result.status ?? 400, { "content-type": "application/json" }).end(JSON.stringify({ error: result.error }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-underwright-dashboard": "interactive" }).end(result.html);
      return;
    }
    res.writeHead(404).end();
  }));
  http.requestTimeout = 40000;
  http.headersTimeout = 10000;
  http.maxConnections = 128;
  const shutdown = async () => {
    try {
      if (stopLoops) await stopLoops();
      if (opts.onClose) await opts.onClose();
      await store.close();
    } catch (error) { console.error("[underwright] shutdown failed:", error); }
  };
  http.once("close", () => void shutdown());
  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(port, host, () => {
        http.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await shutdown();
    throw error;
  }
  const bound = http.address();
  const boundPort = typeof bound === "object" && bound ? bound.port : port;
  console.error(`[underwright] MCP over HTTP at http://${host}:${boundPort}/mcp (stateless${token ? ", bearer-auth" : ", NO AUTH — set UNDERWRIGHT_TOKEN for shared use"}); GitHub webhook POST /github/webhook`);
  return http;
}

export interface ServeHaOptions {
  domainId: string;
  /** This instance's member id (matches `underwright ha init --instances`). */
  instanceId: string;
  /** Admin/superuser Postgres URL — used only for leader election. */
  adminUrl: string;
  /** Shared password of the per-instance uw_cp_<domain>_<instance> serving roles. */
  rolePassword: string;
  host: string;
  port: number;
  token?: string;
  /** Public base URL of this instance — published for standby redirects. */
  advertiseUrl?: string;
  ttlMs?: number;
  heartbeatMs?: number;
  admissionMarginMs?: number;
  /** Entrypoint adapters (github sync, schedule hooks) for the MCP surface. */
  deps?: ServeDeps;
  /** Test seam: inject a pre-built controller. */
  controller?: HaController;
  /** Test seam: inject a pre-connected store. */
  store?: IStore;
}

/** gh-266 — HA control plane (Pro topology): fenced active/passive over the
 *  shared Postgres store. Election runs through HaController; the serving
 *  store connects as this instance's uw_cp_<domain>_<instance> role so the fencing
 *  triggers reject writes the moment this instance is no longer the leader.
 *  The lease sweeper runs only while active; /ha/readiness reports election
 *  state (503 while standby) and advertises the leader's URL for client
 *  failover. */
export async function serveHa(opts: ServeHaOptions) {
  if (!opts.advertiseUrl) opts = { ...opts, advertiseUrl: `http://${opts.host}:${opts.port}` };
  const store = opts.store ?? await PgStore.connect(roleUrl(opts.adminUrl, opts.domainId, opts.instanceId, opts.rolePassword));
  const deps = opts.deps ?? {};
  const loops = leadershipLoopGate(() => startControlPlaneLoops(store, deps));
  const controller = opts.controller ?? new HaController({
    domainId: opts.domainId,
    instanceId: opts.instanceId,
    adminUrl: opts.adminUrl,
    rolePassword: opts.rolePassword,
    advertiseUrl: opts.advertiseUrl,
    ttlMs: opts.ttlMs,
    heartbeatMs: opts.heartbeatMs,
    admissionMarginMs: opts.admissionMarginMs,
    onStateChange: state => { void loops.onState(state); },
  });
  const telemetryFile = `underwright-${opts.domainId}-${opts.instanceId}-telemetry.jsonl`;
  let http;
  try {
    http = await serveHttpStore(store, opts.host, opts.port, opts.token, telemetryFile, deps, {
      loops: false,
      readiness: () => controller.readiness(),
      onClose: async () => {
        await loops.close();
        await controller.stop();
      },
    });
  } catch (error) {
    if (!opts.store) await store.close();
    throw error;
  }
  try {
    await controller.start();
  } catch (error) {
    http.close();
    throw error;
  }
  console.error(`[underwright] HA domain=${opts.domainId} instance=${opts.instanceId} state=${controller.state} advertise=${opts.advertiseUrl}`);
  return http;
}

/** /health store self-report (gh-274): backend, whether it was declared via
 *  UNDERWRIGHT_STORE, and a credential-free location. */
function storeStatus() {
  const sel = resolveStoreSelection(process.env, process.env.UNDERWRIGHT_DB ?? "underwright.db");
  return sel.ok ? { backend: sel.backend, declared: sel.declared, location: sel.location } : { error: sel.error };
}
