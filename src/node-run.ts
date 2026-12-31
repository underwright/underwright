/** Outbound daemon with independent liveness and lease loops, typed execution and durable receipts. */
import { BUILD_INFO } from "./build-info.js";
import { createExecutorRegistry, redact, type ConfigurePlan, type ExecutorConfig, type NodeResult, type UpdatePlan } from './node-executors.js';
import { applyNodeConfig } from './node-config.js';
import { NODE_MAX_CONCURRENCY, NODE_JOB_RENEW_GIVE_UP_MS, NODE_FEATURE_CONFIGURE, NODE_FEATURE_UPDATE } from './node-protocol.js';
import { AttemptJournal, processStart } from './node-journal.js';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { nodeStateDirectory, readNodeCredential, saveNodeCredential, secureDirectory } from "./node-client.js";
import { sleepSignal, nodeAuthBackoffMs, nodeCredentialFingerprint, NODE_CREDENTIAL_RENEW_SECONDS, type NodeCredential } from "./node-protocol.js";
import { initTelemetry } from "./telemetry.js";
import { capacityDecision, clampConcurrency, readyHarnessCount, readHostProfile, type HostProfile } from "./node-capacity.js";
import { buildLeaseLostReport, DEFAULT_DAEMON_DRAIN_MS, expectedTaskBranch, formatHeartbeatSnapshot, probeWorktreeBranchState } from "./lease-lost.js";

export type NodeExecutor = (job: any, signal?: AbortSignal) => Promise<{ status: "done" | "failed"; result: string; metadata?: Record<string, unknown> }>;
export type NodeProbe = () => Promise<unknown> | unknown;
/** gh-279: the node-daemon seam underwright-pro builds on — re-exported so
 *  the injected updater is typed entirely from the public "./node" surface. */
export type { ConfigurePlan, ExecutorConfig, NodeResult, UpdatePlan } from './node-executors.js';
export { verifyPinnedArtifact } from './node-executors.js';

/** gh-651: the lockfile records holder liveness ({pid, started_at,
 *  last_ok_at}) so a second `node run` can tell "another daemon is healthy"
 *  apart from "a wedged zombie is squatting on the lock". Takeover is allowed
 *  when the holder PID is dead, or when its last successful control-plane
 *  contact is older than `staleMs` — that holder's own contact watchdog
 *  exits it shortly after. A live holder whose lock is fresh (or a legacy
 *  bare-PID lock that proves nothing) still refuses. */
export function acquireDaemonLock(dir: string, staleMs = 15 * 60_000) {
  secureDirectory(dir);
  const path = join(dir, "daemon.lock");
  if (existsSync(path)) {
    let holder: { pid?: number; started_at?: string; last_ok_at?: string | null } = {};
    try {
      const raw = readFileSync(path, "utf8").trim();
      holder = raw.startsWith("{") ? JSON.parse(raw) : { pid: Number(raw) };
    } catch { holder = {}; }
    const pid = Number(holder?.pid);
    if (pid && !Number.isNaN(pid)) {
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      if (alive) {
        const lastOk = Date.parse(holder?.last_ok_at ?? "") || NaN;
        const started = Date.parse(holder?.started_at ?? "") || NaN;
        const silentMs = Number.isFinite(lastOk) ? Date.now() - lastOk
          : (holder && "last_ok_at" in holder && holder.last_ok_at == null && Number.isFinite(started)) ? Date.now() - started
          : NaN;
        if (Number.isFinite(silentMs) && silentMs > staleMs)
          console.error(`[underwright-node] taking over daemon.lock from stale holder pid=${pid} silent_ms=${Math.round(silentMs)}`);
        else throw new Error("node daemon already running");
      }
    }
    try { unlinkSync(path); } catch { /* replaced */ }
  }
  const record = { pid: process.pid, started_at: new Date().toISOString(), last_ok_at: null as string | null };
  const fd = openSync(path, "wx", 0o600);
  writeFileSync(fd, JSON.stringify(record));
  closeSync(fd);
  let lastWrite = Date.now();
  return {
    release: () => { try { unlinkSync(path); } catch { /* shutdown */ } },
    noteContact: () => {
      const now = Date.now();
      if (now - lastWrite < 10_000) return;
      lastWrite = now;
      record.last_ok_at = new Date(now).toISOString();
      try { writeFileSync(path, JSON.stringify(record)); } catch { /* advisory */ }
    },
  };
}

async function nodeCall(cred: NodeCredential, path: string, body: unknown, method = "POST", signal?: AbortSignal, fetchImpl: typeof fetch = fetch) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const timeout = setTimeout(() => controller.abort(), 35000);
  try {
  const res = await fetchImpl(cred.url + path, {
    method, redirect: "error",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + cred.token,
      "user-agent": `underwright-node/${BUILD_INFO.version}`,
      "x-underwright-node-id": cred.node_id,
      "x-underwright-node-build": BUILD_INFO.build_time ?? "unstamped",
    },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  if (res.status === 204) return { empty: true, status: 204 };
  // gh-379: read retry-after before touching the body — the server's 429/503
  // responses often have an empty body, and res.json() throwing meant the
  // header (and the status itself) was lost to the caller.
  const retryAfterHeader = Number(res.headers.get("retry-after") ?? 0);
  const text = await res.text();
  if (!text.trim()) return { status: res.status, retry_after: retryAfterHeader };
  let result: any;
  try { result = JSON.parse(text); }
  catch { return { status: res.status, retry_after: retryAfterHeader, error: `unparseable response body (HTTP ${res.status})` }; }
  return { ...result, status: res.status, retry_after: Number(res.headers.get("retry-after") ?? result.retry_after ?? 0) };
  } finally { clearTimeout(timeout); signal?.removeEventListener('abort', onAbort); }
}

/** gh-651: HA failover for node-plane calls. The daemon pins cred.url, which
 *  becomes useless the moment that member loses leadership — fenced standbys
 *  answer every write with a 5xx and the daemon looks alive while producing
 *  nothing (alandesktop's ~2h silent outage). The caller walks the known URL
 *  set (cred.url + cred.urls) on transport errors and >=500 responses, jumps
 *  straight to a `not-leader` body's leader_url when offered, and sticks to
 *  whichever URL serves a <500 response — persisting it to credential.json
 *  so restarts start on the live plane. Every <500 response counts as
 *  control-plane contact for the watchdog and the lockfile's last_ok_at. */
export type PlaneCaller = ((path: string, body: unknown, method?: string, signal?: AbortSignal) => Promise<any>) & { activeUrl: () => string };

export function createPlaneCaller(opts: {
  cred: NodeCredential;
  dir?: string;
  fetchImpl?: typeof fetch;
  onContact?: () => void;
  onFailover?: (from: string, to: string) => void;
}): PlaneCaller {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const known = [...new Set([opts.cred.url, ...(opts.cred.urls ?? [])])];
  let active = 0;
  const persist = () => {
    if (!opts.dir) return;
    opts.cred.url = known[active];
    opts.cred.urls = known.filter((_u, i) => i !== active);
    try { saveNodeCredential(opts.cred, opts.dir); } catch { /* advisory — runtime state still correct */ }
  };
  const call = (async (path: string, body: unknown, method = "POST", signal?: AbortSignal) => {
    let lastResult: any;
    let lastError: unknown;
    for (let attempt = 0; attempt < Math.max(1, known.length); attempt++) {
      const url = known[active];
      let result: any;
      try { result = await nodeCall({ ...opts.cred, url }, path, body, method, signal, fetchImpl); }
      catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
        active = (active + 1) % known.length;
        continue;
      }
      if ((result?.error === 'not-leader' || result?.error === 'not leader') && typeof result.leader_url === 'string' && result.leader_url) {
        const previous = url;
        if (!known.includes(result.leader_url)) known.push(result.leader_url);
        active = known.indexOf(result.leader_url);
        opts.onFailover?.(previous, result.leader_url);
        persist();
        continue;
      }
      if ((Number(result?.status) || 0) >= 500) {
        lastResult = result;
        active = (active + 1) % known.length;
        continue;
      }
      opts.onContact?.();
      persist();
      return result;
    }
    if (lastError !== undefined) throw lastError;
    return lastResult;
  }) as PlaneCaller;
  call.activeUrl = () => known[active];
  return call;
}

export const harmlessExecutor: NodeExecutor = async (job) => ({
  status: "done",
  result: `harmless:${job?.node_spec?.kind ?? "node"}`,
});

export function defaultInventoryProbe(): Record<string, unknown> {
  return {
    protocol_version: 1, daemon_version: BUILD_INFO.version, build_time: BUILD_INFO.build_time, os: platform(), arch: arch(),
    labels: [], supported_operation_kinds: ["run-script", "launch-agent", "provision", "install-harness"],
    approved_workspace_ids: [], max_concurrency: 1, current_slots: 0,
    harnesses: ["claude", "codex", "grok", "agy"].map((id) => ({
      id, version: "unknown", installed: false, auth_status: "unknown", quota: { state: "unknown" },
    })),
  };
}

/** Keep receipt metadata under the protocol's 4096-byte cap: a finish the
 *  server rejects as too large would retry forever. Drop bulky arrays first,
 *  then fall back to scalar fields only. */
export function boundMetadata(meta: Record<string, unknown> | undefined, limit = 4000): Record<string, unknown> | undefined {
  if (!meta || JSON.stringify(meta).length <= limit) return meta;
  const trimmed: Record<string, unknown> = { ...meta, truncated: true };
  for (const k of ["issues", "attestation"]) {
    if (JSON.stringify(trimmed).length <= limit) break;
    if (Array.isArray(trimmed[k])) trimmed[k] = (trimmed[k] as unknown[]).slice(0, 3);
    else if (trimmed[k] && typeof trimmed[k] === "object") {
      const { harnesses: _h, ...rest } = trimmed[k] as Record<string, unknown>;
      trimmed[k] = rest;
    }
  }
  if (JSON.stringify(trimmed).length <= limit) return trimmed;
  return Object.fromEntries(Object.entries(trimmed).filter(([, v]) => v === null || typeof v !== "object").map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 256) : v]));
}

function configSupportedKinds(config: ExecutorConfig): string[] {
  const kinds: string[] = [];
  if (Object.keys(config.scripts ?? {}).length) kinds.push('run-script');
  if (Object.keys(config.harnesses ?? {}).length) kinds.push('launch-agent');
  if (Object.keys(config.repositories ?? {}).length) kinds.push('provision');
  if (Object.keys(config.installers ?? {}).length) kinds.push('install-harness');
  return kinds;
}

export async function runNode(opts: {
  dir?: string;
  signal?: AbortSignal;
  executor?: NodeExecutor;
  config?: ExecutorConfig;
  /** gh-151: where `config` lives on disk. When set, the daemon accepts
   *  configure-node pushes: validated, written atomically here (previous file
   *  kept as .bak), hot-reloaded and re-attested without a restart. */
  configPath?: string;
  /** PATH used to validate/attest pushed configs (tests). */
  pathEnv?: string;
  /** gh-279: injected self-updater — the underwright-pro seam (OSS ships no
   *  updater). When set the daemon attests the "update" feature, applies
   *  update jobs, and converges to the control plane's pinned build when one
   *  is set. A result carrying metadata.update_applied === true ends the
   *  daemon: the receipt is uploaded first, then runNode resolves "restart"
   *  so the caller can exit for a supervised restart onto the new dist. For a
   *  pinned build the plan carries artifact coordinates; the applier must
   *  verify fetched bytes with verifyPinnedArtifact (its signing key is the
   *  applier's own closure config, never part of the plan) before swapping. */
  applyUpdate?: (plan: UpdatePlan) => Promise<NodeResult>;
  renewMs?: number;
  probe?: NodeProbe;
  heartbeatMs?: number;
  capabilitiesMs?: number;
  sleep?: typeof sleepSignal;
  /** gh-651: exit after this much wall time with zero successful
   *  control-plane contact — the service manager restarts us fresh. `0`
   *  disables; env UNDERWRIGHT_NODE_WATCHDOG_MS; default 10 min. */
  contactWatchdogMs?: number;
  /** gh-92: host capacity reader. Injectable so tests can vary cores,
   *  memory pressure, cgroup ceilings, and load deterministically. */
  hostProfile?: () => HostProfile;
  /** gh-802: bounded drain window (ms) on shutdown signal before aborting
   *  in-flight jobs and reporting them as lease_lost. Default 15s; env
   *  UNDERWRIGHT_NODE_DRAIN_MS. `0` reports immediately. */
  drainTimeoutMs?: number;
} = {}): Promise<"restart" | undefined> {
  const dir = opts.dir ?? nodeStateDirectory();
  const cred = readNodeCredential(dir);
  const lock = acquireDaemonLock(dir);
  const release = () => lock.release();
  const sleep = opts.sleep ?? sleepSignal;
  let journal: AttemptJournal;
  try { journal = new AttemptJournal(join(dir, 'attempts')); journal.reconcile(); }
  catch (error) { release(); throw error; }
  // gh-136: daemon-local telemetry — the file that answers "why did the loop die"
  // when the control plane only sees heartbeat stop.
  const tel = initTelemetry({ backend: process.env.UNDERWRIGHT_TELEMETRY ?? "file", file: join(dir, "telemetry.jsonl"), resource: { node: cred.node_id } });
  // config.inventory attests harness readiness; the operational arrays are
  // derived from what the executor registry can actually run.
  // gh-151: the live config is mutable — a configure-node push swaps it in
  // place; every loop reads `config` rather than opts.config.
  let config = opts.config;
  // gh-279: persisted pin-convergence state. Survives the supervised restart
  // after a successful apply (the new process must not re-apply the same pin
  // before its first attestation proves convergence) and rate-limits retries
  // of a pin whose artifact keeps failing verification. Keyed by a fingerprint
  // of the pin contents, so an operator re-pinning (fixed checksum/URL) retries.
  const pinStatePath = join(dir, "pin-state.json");
  type PinState = { fingerprint: string; target: string; phase: "verifying" | "applied" | "failed"; reason?: string; at: string; attempted_at: number };
  let pinState: PinState | undefined;
  try {
    const raw = JSON.parse(readFileSync(pinStatePath, "utf8"));
    if (raw && typeof raw.fingerprint === "string" && typeof raw.target === "string") pinState = raw;
  } catch { pinState = undefined; }
  const recordPinState = (state: PinState) => {
    pinState = state;
    try { writeFileSync(pinStatePath, JSON.stringify(state) + "\n"); }
    catch (error) { console.error("[underwright-node] pin state persist failed:", error); }
  };
  const pinFingerprint = (pin: { version: string; artifact_url?: string; artifact_sha256?: string; artifact_signature?: string }) =>
    [pin.version, pin.artifact_url ?? "", pin.artifact_sha256 ?? "", pin.artifact_signature ?? ""].join("|");
  const pinStatusForInventory = (): { target: string; phase: PinState["phase"]; reason?: string; at: string } | undefined =>
    pinState ? { target: pinState.target, phase: pinState.phase, ...(pinState.reason ? { reason: pinState.reason } : {}), at: pinState.at } : undefined;
  const probe = opts.probe ?? (() => ({ ...defaultInventoryProbe(), ...(config?.inventory as object | undefined) }));
  const hostProfileProbe = opts.hostProfile ?? (() => readHostProfile());
  let lastHostProfile: HostProfile = {
    cores: 1, totalmem_bytes: 0, freemem_bytes: 0, loadavg1: 0,
    cgroup_memory_max_bytes: null, cgroup_memory_current_bytes: null,
    effective_totalmem_bytes: 0, effective_freemem_bytes: 0,
  };
  const readCapacityProfile = () => {
    try { lastHostProfile = hostProfileProbe(); }
    catch (error) { tel.event("capacity.profile_error", { error: error instanceof Error ? error.message : String(error) }); }
    return lastHostProfile;
  };
  readCapacityProfile();
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const capabilitiesMs = opts.capabilitiesMs ?? 60_000;
  const abort = new AbortController();
  const signal = opts.signal ?? abort.signal;
  if (signal.aborted) abort.abort();
  const onAbort = () => abort.abort();
  signal.addEventListener("abort", onAbort);
  let session_id = "";
  let capabilities_version = 0;
  // gh-91/gh-92: worker bookkeeping is per-slot. Slots exist up to the
  // protocol cap, but only slots below this mutable limit poll; capacity
  // re-profiling can therefore lower or restore polling concurrency without
  // killing jobs already running in parked slots.
  let slotLimit = capacityDecision(lastHostProfile, readyHarnessCount(config?.inventory), config?.concurrency).concurrency;
  const capacityWaiters = new Set<() => void>();
  const setSlotLimit = (next: number) => {
    if (next === slotLimit) return;
    const previous = slotLimit;
    slotLimit = next;
    tel.event("capacity.slots", { from: previous, to: next });
    for (const wake of [...capacityWaiters]) wake();
  };
  const waitForCapacityChange = (sig: AbortSignal) => new Promise<void>(resolve => {
    let timer: NodeJS.Timeout | undefined;
    const done = () => {
      if (timer) clearTimeout(timer);
      capacityWaiters.delete(done);
      sig.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, 5000);
    timer.unref?.();
    capacityWaiters.add(done);
    sig.addEventListener("abort", done, { once: true });
  });
  if (opts.config?.concurrency !== undefined && clampConcurrency(opts.config.concurrency) !== opts.config.concurrency) {
    console.error(`[underwright-node] config.concurrency=${opts.config.concurrency} clamped to ${slotLimit}`);
  }
  tel.event("capacity.initial", { slots: slotLimit, source: config?.concurrency !== undefined ? "config-pin" : "host-profile" });
  const activeJobs = new Set<string>();
  const backoff = async (error: any, sig: AbortSignal) => {
    const wait = Math.max(1, Math.min(30, Number(error?.retry_after) || 1 + Math.floor(Math.random() * 3)));
    // gh-333: a session reset cancels this sleep — that is fallout, not a loop
    // fault, so it must not surface as a loop.exit error.
    await sleep(wait * 1000, sig).catch((e) => { if (!sig.aborted) throw e; });
  };
  let sessionFailures = 0;
  let credentialFingerprint = nodeCredentialFingerprint(cred.token);
  // gh-651: every <500 response from the plane (even 4xx — the server heard
  // us) proves contact. It feeds both the lockfile's last_ok_at and the
  // exit-watchdog below; a fenced standby returning 503s does NOT count.
  let lastContact = Date.now();
  const plane = createPlaneCaller({
    cred, dir,
    onContact: () => { lastContact = Date.now(); lock.noteContact(); },
    onFailover: (from, to) => {
      console.error(`[underwright-node] control-plane failover ${from} -> ${to}`);
      tel.event("plane.failover", { from, to });
    },
  });
  const watchdogMs = opts.contactWatchdogMs ?? (Number(process.env.UNDERWRIGHT_NODE_WATCHDOG_MS) || 10 * 60_000);
  const drainTimeoutMs = opts.drainTimeoutMs ?? (process.env.UNDERWRIGHT_NODE_DRAIN_MS !== undefined ? Math.max(0, Number(process.env.UNDERWRIGHT_NODE_DRAIN_MS) || 0) : DEFAULT_DAEMON_DRAIN_MS);
  let lastHeartbeatAt: string | null = null;
  const workspaceRootFor = (job: any): string | undefined => {
    const wsId = job?.node_spec?.workspace_id ?? job?.node_spec?.payload?.workspace_id;
    if (!wsId || !config?.workspaces) return undefined;
    const entry = config.workspaces[wsId];
    return typeof entry === "string" ? entry : entry?.path;
  };
  const watchdog = watchdogMs > 0 ? setInterval(() => {
    const silentMs = Date.now() - lastContact;
    if (silentMs <= watchdogMs) return;
    tel.event("watchdog.contact_lost", { silent_ms: silentMs, threshold_ms: watchdogMs });
    console.error(`[underwright-node] no successful control-plane contact for ${Math.round(silentMs / 1000)}s (watchdog ${Math.round(watchdogMs / 1000)}s) — exiting so the service manager restarts us`);
    process.exit(1);
  }, Math.min(30_000, Math.max(500, Math.floor(watchdogMs / 4)))) : undefined;
  watchdog?.unref();
  try {
    // gh-110: re-session loop. A 401/409 means the server-side session died —
    // abort the current loop set, re-authenticate, and start fresh loops
    // rather than exiting. Previously loops settled fulfilled on abort, so the
    // process exited 0 and Restart=on-failure never fired: nodes stayed dead.
    while (!signal.aborted) {
      const sessionAbort = new AbortController();
      // gh-802: separate poll shutdown from session shutdown so SIGTERM stops
      // leasing new work immediately while giving in-flight jobs a bounded
      // drain window (and reporting unfinished ones as lease_lost before exit).
      const pollAbort = new AbortController();
      const drainChildAbort = new AbortController();
      let draining = false;
      let drainTimedOut = false;
      let drainTimer: NodeJS.Timeout | undefined;
      let hardExitTimer: NodeJS.Timeout | undefined;
      const clearDrainTimers = () => {
        if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined; }
        if (hardExitTimer) { clearTimeout(hardExitTimer); hardExitTimer = undefined; }
      };
      const checkDrainComplete = () => {
        if (draining && activeJobs.size === 0) {
          clearDrainTimers();
          sessionAbort.abort();
        }
      };
      const onSessionAbort = () => {
        clearDrainTimers();
        pollAbort.abort();
        drainChildAbort.abort();
      };
      sessionAbort.signal.addEventListener("abort", onSessionAbort);
      const onShutdown = () => {
        pollAbort.abort();
        if (activeJobs.size === 0) {
          sessionAbort.abort();
          return;
        }
        if (draining) return;
        draining = true;
        tel.event("daemon.drain_start", { active_jobs: [...activeJobs].join(","), active_count: activeJobs.size, timeout_ms: drainTimeoutMs });
        const forceStop = () => {
          drainTimer = undefined;
          if (activeJobs.size === 0) { sessionAbort.abort(); return; }
          drainTimedOut = true;
          tel.event("daemon.drain_timeout", { active_jobs: [...activeJobs].join(","), active_count: activeJobs.size, timeout_ms: drainTimeoutMs });
          drainChildAbort.abort();
          // Safety cap so a hung /finish call cannot trap SIGTERM forever.
          hardExitTimer = setTimeout(() => sessionAbort.abort(), 5_000);
          hardExitTimer.unref?.();
        };
        if (drainTimeoutMs <= 0) forceStop();
        else {
          drainTimer = setTimeout(forceStop, drainTimeoutMs);
          drainTimer.unref?.();
        }
      };
      signal.addEventListener("abort", onShutdown);
      try {
        // gh-470: rotate the credential inside the renewal window — a 30-day
        // hard expiry with no renewal path would drop the node off the fleet.
        // Fires at session start AND on the capabilities tick: sessions are
        // sliding and can outlive the credential, so session-start alone
        // would never run inside the window on a long-lived session.
        const maybeRotate = async () => {
          if (Date.parse(cred.expires_at) - Date.now() >= NODE_CREDENTIAL_RENEW_SECONDS * 1000) return;
          try {
            const rotated = await plane("/nodes/v1/credential/rotate", { version: 1 }, "POST", sessionAbort.signal);
            if (!rotated.error && rotated.token) {
              cred.token = rotated.token;
              cred.expires_at = rotated.expires_at;
              saveNodeCredential(cred, dir);
              credentialFingerprint = nodeCredentialFingerprint(cred.token);
              console.error(`[underwright-node] credential rotated; new expiry ${rotated.expires_at}`);
              tel.event("credential.rotated", { expires_at: rotated.expires_at });
            }
          } catch { /* best-effort — the session attempt below still runs */ }
        };
        await maybeRotate();
        const session = await plane("/nodes/v1/session", { version: 1 }, "POST", sessionAbort.signal);
        if (session.error || !session.session_id) {
          sessionFailures += 1;
          const waitMs = nodeAuthBackoffMs(sessionFailures, Number(session.retry_after) || 0);
          console.error(`[underwright-node] session denied (${session.status ?? "unknown"}); retrying in ${Math.ceil(waitMs / 1000)}s failure=${sessionFailures} node=${cred.node_id} credential=${credentialFingerprint}`);
          tel.event("session.denied", {
            node_id: cred.node_id,
            credential_fingerprint: credentialFingerprint,
            status: session.status ?? null,
            failure_count: sessionFailures,
            retry_after_seconds: Number(session.retry_after) || null,
            wait_ms: waitMs,
          });
          await sleep(waitMs, sessionAbort.signal).catch(() => undefined);
          continue;
        }
        sessionFailures = 0;
        session_id = session.session_id;
        // gh-279: set when an update job applied — the work loop ends the
        // session after uploading the receipt and runNode resolves "restart".
        let restartAfterUpdate = false;
        const execute = async (job: any, childSignal?: AbortSignal, onOutput?: (chunk: string) => void) => {
          if (opts.executor) return opts.executor(job, childSignal);
          if (!config) return { status: 'failed' as const, result: 'executor config required; use node run --config FILE' };
          const registry = createExecutorRegistry(session.policy, {
            ...config,
            specTimeoutSeconds: job.node_spec.timeout_seconds,
            onSpawn: pid => journal.write({
              job_id: job.id, attempt_id: job.attempt_id, phase: 'started', pid, process_start: processStart(pid),
              task_id: job.task_id ?? null, last_heartbeat_at: lastHeartbeatAt, branch: expectedTaskBranch(job.task_id),
            }),
            onOutput,
            applyConfig: opts.configPath ? applyPushedConfig : undefined,
            applyUpdate: opts.applyUpdate,
          });
          let worker: Record<string, string> | undefined;
          if (job.node_spec.kind === 'launch-agent') {
            const issued = await plane(`/nodes/v1/jobs/${job.id}/worker`, { session_id, lease_token: job.lease_token });
            if (issued.error || !issued.token) return { status: 'failed' as const, result: 'worker credential denied' };
            // gh-191: a failovered launch returns its seat env (CODEX_HOME +
            // tried list) — merge it in so the child rotates accounts.
            worker = { UNDERWRIGHT_TOKEN: issued.token, UNDERWRIGHT_MCP_URL: plane.activeUrl() + '/worker/mcp', UNDERWRIGHT_TASK_ID: issued.task_id, UNDERWRIGHT_AGENT_ID: issued.agent_id, UNDERWRIGHT_JOB_ID: issued.job_id, UNDERWRIGHT_ATTEMPT_ID: issued.attempt_id, ...(typeof issued.spec_ref === 'string' && issued.spec_ref ? { UNDERWRIGHT_SPEC_REF: issued.spec_ref.slice(0, 2048) } : {}), ...(issued.env && typeof issued.env === 'object' ? issued.env : {}) };
          }
          return registry.execute({ id: job.id, type: job.node_spec.kind, params: job.node_spec.payload, worker }, childSignal);
        };
        const beat = async () => {
          while (!sessionAbort.signal.aborted) {
            try {
              const active_job_ids = [...activeJobs];
              const phase = activeJobs.size ? "running" : "idle";
              const result = await plane("/nodes/v1/heartbeat", { session_id, capabilities_version, active_job_ids, phase }, "POST", sessionAbort.signal);
              if ([401, 409].includes(result.status)) { tel.event("session.reauth", { source: "heartbeat", status: result.status }); sessionAbort.abort(); return; }
              if ((result.status ?? 200) < 400) lastHeartbeatAt = new Date().toISOString();
              // gh-279: the heartbeat carries the desired-build pin; converge
              // in the background so a slow fetch never stalls liveness.
              if ((result as any).pinned_build) void consumePin((result as any).pinned_build);
            } catch (error) { if (sessionAbort.signal.aborted) return; await backoff(error, sessionAbort.signal); }
            await sleep(heartbeatMs, sessionAbort.signal).catch(() => undefined);
          }
        };
        // One capabilities PUT. Serialized so a configure-node re-attest and
        // the periodic loop never race versions against each other.
        let attesting: Promise<unknown> = Promise.resolve();
        const attestOnce = async (): Promise<{ version: number; status: number; error?: string; inventory: any }> => {
          const probed: any = await Promise.race([
            Promise.resolve(probe()),
            sleep(5_000, sessionAbort.signal).then(() => { throw Object.assign(new Error("probe timeout"), { timeout: true }); }),
          ]);
          // Live numbers always win over whatever the probe advertises (gh-91).
          if (config) {
            probed.supported_operation_kinds = configSupportedKinds(config);
            probed.approved_workspace_ids = Object.keys(config.workspaces ?? {});
          }
          const profile = readCapacityProfile();
          const capacity = capacityDecision(profile, readyHarnessCount(probed), config?.concurrency);
          setSlotLimit(capacity.concurrency);
          const host_profile = { ...profile, recommended_concurrency: capacity.recommended, concurrency_source: capacity.source };
          const features = ["launch-model-flag", "worktree-mcp", ...(opts.configPath ? [NODE_FEATURE_CONFIGURE] : []), ...(opts.applyUpdate ? [NODE_FEATURE_UPDATE] : [])];
          const pin_status = pinStatusForInventory();
          const inventory = { ...probed, daemon_version: BUILD_INFO.version, build_time: BUILD_INFO.build_time, max_concurrency: capacity.concurrency, current_slots: activeJobs.size, host_profile, features, ...(pin_status ? { pin_status } : {}) };
          capabilities_version += 1;
          let outbound: any = inventory;
          const putCapabilities = async () => await plane("/nodes/v1/capabilities", { session_id, version: capabilities_version, inventory: outbound }, "PUT", sessionAbort.signal);
          let result = await putCapabilities();
          // Compat with older control planes whose strict inventory schema
          // predates newer diagnostic fields. Strip cumulatively: a daemon
          // several versions ahead can otherwise ping-pong between smoke,
          // pin_status, and host_profile and never produce a legacy shape.
          // gh-92 compat: a pre-host-profile control plane keeps the legacy
          // numeric max_concurrency but drops the diagnostic object. Try the
          // newest additive field first so a mixed-version server keeps smoke
          // and pin data it does understand.
          if (result.status === 400 && "host_profile" in outbound) {
            capabilities_version += 1;
            const { host_profile: _hostProfile, ...legacy } = outbound as any;
            outbound = legacy;
            result = await putCapabilities();
          }
          // gh-279 compat: servers predating pin_status reject it the same way.
          if (result.status === 400 && "pin_status" in outbound) {
            capabilities_version += 1;
            const { pin_status: _pin, ...legacy } = outbound as any;
            outbound = legacy;
            result = await putCapabilities();
          }
          const hs = () => (outbound as { harnesses?: Array<Record<string, unknown>> }).harnesses;
          if (result.status === 400 && Array.isArray(hs()) && hs()!.some((h) => h && "smoke" in h)) {
            capabilities_version += 1;
            outbound = { ...outbound, harnesses: hs()!.map(({ smoke: _smoke, ...h }) => h) };
            result = await putCapabilities();
          }
          if ([401, 409].includes(result.status)) { tel.event("session.reauth", { source: "capabilities", status: result.status }); sessionAbort.abort(); }
          // Surface silent attestation failures — a schema/policy rejection
          // otherwise retries invisibly forever while heartbeats keep the
          // node looking healthy (the 19h stale-capability incident).
          else if (result.error || (result.status ?? 0) >= 400)
            console.error(`[underwright-node] capabilities PUT v${capabilities_version} rejected (${result.status ?? "?"}): ${result.error ?? "unknown"}`);
          return { version: capabilities_version, status: result.status ?? 200, error: result.error, inventory };
        };
        const attest = () => {
          const run = attesting.then(attestOnce, attestOnce);
          attesting = run.catch(() => undefined);
          return run;
        };
        // gh-279: converge to the control plane's pinned build. Single-flight,
        // gated on the same policy opt-in as update jobs. Success publishes
        // "applied" then ends the session for a supervised restart (the
        // pin-state file stops the new process re-applying); failure publishes
        // "failed" and the daemon keeps serving its current dist.
        const PIN_RETRY_MS = 5 * 60_000;
        let pinApplying = false;
        const consumePin = async (pin: any) => {
          if (pinApplying || !opts.applyUpdate || !pin || typeof pin.version !== "string") return;
          if ((session.policy as any)?.allow_remote_update !== true) return;
          if (pin.version === BUILD_INFO.version) return;
          const fingerprint = pinFingerprint(pin);
          if (pinState?.fingerprint === fingerprint) {
            if (pinState.phase === "applied") return;
            if (pinState.phase === "failed" && Date.now() - pinState.attempted_at < PIN_RETRY_MS) return;
          }
          pinApplying = true;
          try {
            recordPinState({ fingerprint, target: pin.version, phase: "verifying", at: new Date().toISOString(), attempted_at: Date.now() });
            await attest().catch(() => undefined);
            const plan: UpdatePlan = {
              version: pin.version,
              ...(pin.artifact_url ? { artifact_url: pin.artifact_url } : {}),
              ...(pin.artifact_sha256 ? { artifact_sha256: pin.artifact_sha256 } : {}),
              ...(pin.artifact_signature ? { artifact_signature: pin.artifact_signature } : {}),
            };
            const outcome = await opts.applyUpdate(plan).catch((error: unknown) => ({
              status: "failed" as const,
              result: `applier threw: ${error instanceof Error ? error.message : String(error)}`,
              metadata: { update_applied: false },
            }));
            if (outcome.status === "done" && outcome.metadata?.update_applied === true) {
              recordPinState({ fingerprint, target: pin.version, phase: "applied", at: new Date().toISOString(), attempted_at: Date.now() });
              tel.event("pin.applied", { target: pin.version });
              await attest().catch(() => undefined);
              restartAfterUpdate = true;
              sessionAbort.abort();
            } else {
              recordPinState({ fingerprint, target: pin.version, phase: "failed", reason: String(outcome.result ?? "update failed").slice(0, 512), at: new Date().toISOString(), attempted_at: Date.now() });
              tel.event("pin.failed", { target: pin.version, reason: String(outcome.result ?? "").slice(0, 200) });
              await attest().catch(() => undefined);
            }
          } finally { pinApplying = false; }
        };
        // gh-151: persist + hot-reload a pushed config, then re-attest now so
        // the control plane routes to the new capabilities without a restart.
        const applyPushedConfig = async (plan: ConfigurePlan): Promise<NodeResult> => {
          const applied = applyNodeConfig(opts.configPath!, plan.config, opts.pathEnv);
          const base = { pushed_hash: applied.pushed_hash, previous_hash: applied.previous_hash };
          if (!applied.ok) {
            const errors = applied.issues.filter(i => i.level === "error");
            tel.event("config.push", { outcome: "rejected", pushed_hash: applied.pushed_hash, errors: errors.length });
            return { status: "failed", result: `config rejected on host: ${JSON.stringify(errors)}`.slice(0, 8000), metadata: { config_applied: false, ...base, issues: errors.slice(0, 20) } };
          }
          const restart_required: string[] = [];
          config = { ...applied.config!, onSpawn: undefined, applyConfig: undefined };
          let attestation: Record<string, unknown>;
          try {
            const r = await attest();
            attestation = { version: r.version, status: r.status, ...(r.error ? { error: String(r.error).slice(0, 200) } : {}),
              supported_operation_kinds: r.inventory.supported_operation_kinds ?? [],
              harnesses: (r.inventory.harnesses ?? []).map((h: any) => ({ id: h.id, installed: Boolean(h.installed), auth_status: h.auth_status ?? "unknown" })).slice(0, 16) };
          } catch (error) { attestation = { status: 0, error: error instanceof Error ? error.message : String(error) }; }
          tel.event("config.push", { outcome: "applied", config_hash: applied.config_hash, previous_hash: applied.previous_hash });
          console.error(`[underwright-node] applied pushed config ${applied.config_hash!.slice(0, 12)} (was ${applied.previous_hash?.slice(0, 12) ?? "none"}); re-attested v${attestation.version ?? "?"}`);
          const warnings = applied.issues.filter(i => i.level === "warning").length;
          return {
            status: "done",
            result: `config applied ${applied.config_hash} (previous ${applied.previous_hash ?? "none"}); backup ${applied.backup_path ?? "none"}; re-attested v${attestation.version ?? "?"} status ${attestation.status}${warnings ? `; ${warnings} warning(s)` : ""}${restart_required.length ? `; restart required for ${restart_required.join(",")}` : ""}`,
            metadata: { config_applied: true, config_hash: applied.config_hash, ...base, backup_path: applied.backup_path, restart_required, attestation },
          };
        };
        const caps = async () => {
          while (!sessionAbort.signal.aborted) {
            try {
              const r = await attest();
              if ([401, 409].includes(r.status)) return;
              await maybeRotate();
            } catch (error) { if (sessionAbort.signal.aborted) return; await backoff(error, sessionAbort.signal); }
            await sleep(capabilitiesMs, sessionAbort.signal).catch(() => undefined);
          }
        };
        const work = async (slot: number) => {
          // Parked slots must not even enter the stagger path: test/probe
          // harnesses inject immediate sleeps, and a fleet of inactive slots
          // would otherwise busy-loop before discovering they have no capacity.
          if (slot) {
            while (slot >= slotLimit && !pollAbort.signal.aborted) await waitForCapacityChange(pollAbort.signal);
            if (pollAbort.signal.aborted) return;
            // Stagger active slot starts so a fleet restart doesn't stampede
            // the poll endpoint.
            await sleep((slot * 250) + Math.floor(Math.random() * 250), pollAbort.signal).catch(() => undefined);
          }
          // gh-379: consecutive HTTP-error polls back off exponentially
          // (1s doubling, jittered, retry-after honoured). Reset on any
          // healthy response — a held 204 empty re-polls with no added delay.
          let pollFailures = 0;
          while (!pollAbort.signal.aborted) {
            if (slot >= slotLimit) {
              await waitForCapacityChange(pollAbort.signal);
              continue;
            }
            let job: any;
            let held = false;
            try {
              job = await plane("/nodes/v1/poll", { session_id, wait_seconds: 25, held_job_ids: [...activeJobs] }, "POST", pollAbort.signal);
              if ([401, 409].includes(job.status)) { tel.event("session.reauth", { source: "poll", slot, status: job.status }); sessionAbort.abort(); return; }
              // Error responses (500 store stalls, 429 load-shedding, 400,
              // 503) have no job id — treating them as empty polls hot-spun
              // the fleet at ~10 polls/s/slot exactly when the plane was
              // already failing (442k polls/day storms).
              if ((job.status ?? 0) >= 400) {
                pollFailures += 1;
                const waitMs = nodeAuthBackoffMs(pollFailures, Number(job.retry_after) || 0);
                tel.event("node.poll", { slot, outcome: "error", status: job.status, failures: pollFailures, wait_ms: waitMs });
                await sleep(waitMs, pollAbort.signal).catch(() => undefined);
                continue;
              }
              pollFailures = 0;
              if (job.empty || job.status === 204 || !job.id) {
                tel.event("node.poll", { slot, outcome: job.match?.disabled ? "dispatch_disabled" : "empty", ...(job.match ?? {}) });
                continue;
              }
              tel.event("node.poll", { slot, outcome: "job", job_id: job.id, task_id: job.task_id });
              if (activeJobs.has(job.id)) continue; // duplicate delivery; another slot holds it
              activeJobs.add(job.id);
              held = true;
              const wsRoot = workspaceRootFor(job);
              let record = journal.read(job.id, job.attempt_id);
              let finished = record?.outcome;
              if (!record && signal.aborted) {
                // Shutdown arrived right as /poll returned a lease — report
                // lease_lost immediately instead of starting a child.
                const branch = probeWorktreeBranchState(wsRoot, job.id, job.task_id);
                const report = buildLeaseLostReport({
                  jobId: job.id, taskId: job.task_id, nodeId: cred.node_id,
                  lastHeartbeatAt: lastHeartbeatAt ?? new Date().toISOString(),
                  branch, source: "daemon_shutdown",
                });
                finished = { status: "failed", result: report.result, metadata: { ...report.metadata, outcome_reason: "lease_lost", daemon_shutdown: true } };
                record = { job_id: job.id, attempt_id: job.attempt_id, phase: "finished", outcome: finished, task_id: job.task_id ?? null, last_heartbeat_at: lastHeartbeatAt, branch: branch.name };
                journal.write(record);
              } else if (!record) {
                record = { job_id: job.id, attempt_id: job.attempt_id, phase: 'started', task_id: job.task_id ?? null, last_heartbeat_at: lastHeartbeatAt, branch: expectedTaskBranch(job.task_id) };
                journal.write(record);
                const childAbort = new AbortController();
                const stopChild = () => childAbort.abort();
                drainChildAbort.signal.addEventListener('abort', stopChild, { once: true });
                if (drainChildAbort.signal.aborted) childAbort.abort();
                let expires = Date.parse(job.lease_expires);
                // gh-802: rolling redacted output tail pushed on lease renewals
                // so a hard crash (SIGKILL) still leaves heartbeat + branch +
                // output context on the job row for the sweeper and retry.
                let liveOutput = "";
                const onOutput = (chunk: string) => {
                  liveOutput = redact(liveOutput + chunk).slice(-16_000);
                };
                // gh-192: the deadline is a give-up valve past the LAST
                // SERVER-CONFIRMED expiry, not the current one — a stalled
                // server makes renews fail transiently, and the sweeper's
                // live-claimed grace keeps the lease recoverable while the
                // heartbeat keeps naming this job. Only silence longer than
                // NODE_JOB_RENEW_GIVE_UP_MS means the lease is truly gone.
                let renewSilentSince: number | undefined;
                let renewRejected = false;
                let renewing = false;
                const timer = setInterval(() => {
                  if (renewSilentSince !== undefined && Date.now() - renewSilentSince > NODE_JOB_RENEW_GIVE_UP_MS) childAbort.abort();
                  if (renewing || childAbort.signal.aborted) return;
                  renewing = true;
                  const branch = wsRoot && job.task_id ? probeWorktreeBranchState(wsRoot, job.id, job.task_id) : undefined;
                  const snapshot = formatHeartbeatSnapshot({
                    at: lastHeartbeatAt ?? new Date().toISOString(),
                    branch,
                    output: liveOutput,
                    maxBytes: 16_000,
                  });
                  void plane(`/nodes/v1/jobs/${job.id}/renew`, { session_id, lease_token: job.lease_token, result: snapshot }, 'POST', AbortSignal.timeout(Math.max(1000, Math.min(10000, expires - Date.now()))))
                    .then(r => {
                      // Definitive auth/ownership rejection (401/403/409) kills
                      // the child — the lease is gone or ours no longer. Anything
                      // else (5xx/429/empty) is transient server trouble; keep
                      // running and retry on the next tick.
                      if ([401, 403, 409].includes(r.status)) { renewRejected = true; tel.event("session.reauth", { source: "renew", status: r.status, job_id: job.id }); childAbort.abort(); }
                      else if (!r.error && r.lease_expires) { expires = Date.parse(r.lease_expires); renewSilentSince = undefined; }
                      else renewSilentSince ??= Date.now();
                    })
                    .catch(() => { renewSilentSince ??= Date.now(); })
                    .finally(() => { renewing = false; });
                }, opts.renewMs ?? 10000);
                const expiryTimer = setInterval(() => { if (renewSilentSince !== undefined && Date.now() - renewSilentSince > NODE_JOB_RENEW_GIVE_UP_MS) childAbort.abort(); }, 100);
                const execSpan = tel.span("job.execute", { job_id: job.id, task_id: job.task_id, attempt_id: job.attempt_id, slot });
                try {
                  finished = await execute(job, childAbort.signal, onOutput);
                  // gh-802: if the daemon's bounded shutdown drain interrupted
                  // this job before completion, report lease_lost with branch
                  // and heartbeat state so the server requeues without a strike.
                  if (drainTimedOut && !renewRejected && childAbort.signal.aborted) {
                    const branch = probeWorktreeBranchState(wsRoot, job.id, job.task_id);
                    const report = buildLeaseLostReport({
                      jobId: job.id, taskId: job.task_id, nodeId: cred.node_id,
                      lastHeartbeatAt: lastHeartbeatAt ?? new Date().toISOString(),
                      existingResult: redact(finished.result || liveOutput).slice(-16_000),
                      branch, source: "daemon_shutdown",
                    });
                    finished = { status: 'failed', result: report.result, metadata: { ...report.metadata, outcome_reason: 'lease_lost', daemon_shutdown: true } };
                  } else {
                    // gh-332: keep executor metadata (outcome_reason: timeout/…) — it
                    // was dropped here, so timeout kills looked like crashes.
                    finished = { status: childAbort.signal.aborted ? 'failed' : finished.status, result: redact(finished.result).slice(-64000), ...(finished.metadata ? { metadata: finished.metadata } : {}) };
                  }
                  execSpan.end(finished.status === 'done' ? 'ok' : 'error', undefined, { outcome: finished.status });
                } catch (error) { execSpan.end("error", error); finished = { status: 'failed', result: 'executor failed/outcome_unknown' }; }
                finally { clearInterval(timer); clearInterval(expiryTimer); drainChildAbort.signal.removeEventListener('abort', stopChild); }
                journal.write({ ...record, phase: 'finished', outcome: finished, last_heartbeat_at: lastHeartbeatAt });
              }
              if (!finished) {
                const branch = probeWorktreeBranchState(wsRoot, job.id, job.task_id);
                const report = buildLeaseLostReport({
                  jobId: job.id, taskId: job.task_id, nodeId: cred.node_id,
                  lastHeartbeatAt: record?.last_heartbeat_at ?? lastHeartbeatAt,
                  existingResult: 'restart/outcome_unknown; automatic replay refused',
                  branch, source: "daemon_shutdown",
                });
                finished = { status: 'failed', result: report.result, metadata: { ...report.metadata, outcome_reason: 'lease_lost', daemon_restart_uncertain: true } };
              }
              const receipt = await plane(`/nodes/v1/jobs/${job.id}/finish`, {
                session_id, lease_token: job.lease_token, status: finished.status, result: finished.result,
                result_metadata: boundMetadata(finished.metadata),
              });
              if (receipt.error) { if ([401, 409].includes(receipt.status)) { tel.event("session.reauth", { source: "finish", status: receipt.status, job_id: job.id }); sessionAbort.abort(); } else throw new Error('finish failed'); }
              // gh-279: the applied update already swapped the dist and its
              // receipt is safely on the control plane — exit so the
              // supervisor restarts the daemon on the new build. The next
              // attestation's daemon_version/build_time closes the loop.
              else if (finished?.metadata?.update_applied === true) { restartAfterUpdate = true; sessionAbort.abort(); return; }
            } catch (error) {
              if (pollAbort.signal.aborted || sessionAbort.signal.aborted) return;
              await backoff(error, pollAbort.signal);
            } finally {
              if (held) {
                activeJobs.delete(job?.id);
                checkDrainComplete();
              }
            }
          }
        };
        const loops = [beat, caps, ...Array.from({ length: NODE_MAX_CONCURRENCY }, (_v, i) => () => work(i))]
          .map(async (loop, li) => { try { await loop(); } catch (error) { tel.event("loop.exit", { loop: li, error: error instanceof Error ? error.message : String(error) }); sessionAbort.abort(); throw error; } });
        const settled = await Promise.allSettled(loops);
        const failure = settled.find(r => r.status === 'rejected');
        // A rejection with neither abort fired is a real fault — propagate it.
        if (failure?.status === 'rejected' && !signal.aborted && !sessionAbort.signal.aborted) throw failure.reason;
        if (restartAfterUpdate) return 'restart';
        if (!signal.aborted) {
          console.error("[underwright-node] session ended; re-authenticating");
          await sleep(1000, signal).catch(() => undefined);
        }
      } finally {
        clearDrainTimers();
        signal.removeEventListener("abort", onShutdown);
        sessionAbort.signal.removeEventListener("abort", onSessionAbort);
        sessionAbort.abort();
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    abort.abort();
    if (watchdog) clearInterval(watchdog);
    release();
  }
}
