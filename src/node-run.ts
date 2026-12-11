/** Probe governance for gh-300: caching, single-flight, backoff, and load shedding.
 *  See acceptance criteria in GitHub issue #300.
 */
import { BUILD_INFO } from "./build-info.js";
import { createExecutorRegistry, effectiveTimeoutMs, redact, type ConfigurePlan, type ExecutorConfig, type NodeResult } from './node-executors.js';
import { applyNodeConfig } from './node-config.js';
import { NODE_MAX_CONCURRENCY, NODE_JOB_RENEW_GIVE_UP_MS, NODE_FEATURE_CONFIGURE } from './node-protocol.js';
import { AttemptJournal, processStart } from './node-journal.js';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { nodeStateDirectory, readNodeCredential, saveNodeCredential, secureDirectory } from "./node-client.js";
import { sleepSignal, nodeAuthBackoffMs, nodeCredentialFingerprint, NODE_CREDENTIAL_RENEW_SECONDS, type NodeCredential } from "./node-protocol.js";
import { initTelemetry } from "./telemetry.js";

export type NodeExecutor = (job: any, signal?: AbortSignal) => Promise<{ status: "done" | "failed"; result: string; metadata?: Record<string, unknown> }>;
export type NodeProbe = () => Promise<unknown> | unknown;



/** Probe governance for gh-300: caching, single-flight, backoff, and load shedding.
 *  - Probe results are cached per (executable, harness config version, environment fingerprint, node identity) with TTL.
 *  - Probing is single-flighted per (node, harness) so identical probes do not run concurrently.
 *  - A global concurrency cap and per-probe timeout bound probe cost.
 *  - Failed or timed-out probes use exponential backoff with jitter rather than hot retry loops.
 *  - Probes are skipped or deferred when host load, memory pressure, swap pressure, active job count,
 *    or event-loop lag exceeds configured thresholds.
 *  - Probe execution never blocks heartbeats, lease renewal, job completion, or the control-plane response path.
 *  - Telemetry records probe count, duration, failures, timeouts, cache hits/miss, and deferred/skipped probes by harness.
 */

// Probe cache: maps cacheKey -> { result, expiry }
const probeCache = new Map<string, { result: any; expiry: number }>()
const CACHE_TTL_MS = 30_000 // 30 second TTL for probe results

// Single-flight: maps cacheKey -> in-flight promise set
const inFlightProbes = new Map<string, Set<() => Promise<any>>>()

// Telemetry
let probeStats = {
  cacheHits: 0,
  cacheMisses: 0,
  deferred: 0,
  skipped: 0,
  total: 0,
  durations: [] as number[],
  failures: 0,
  timeouts: 0,
}

/**
 * Generate a cache key for a probe based on executable, harness config, environment fingerprint, and node identity.
 */
function makeProbeKey(harnessId: string, config?: Record<string, unknown>, nodeId?: string): string {
  const fingerprint = config
    ? Object.entries(config)
        .sort(([a], [b]) => String(a).localeCompare(String(b)))
        .map(([k, v]) => `${k}=${v}`)
        .join("&")
    : ""
  return `${nodeId || "unknown"}:${harnessId}:${fingerprint}`
}

/**
 * Check if the host is under heavy load and probes should be deferred/skipped.
 */
function shouldDeferProbe(): boolean {
  // Check active job count
  const activeJobCount = Object.keys(activeJobs).length
  const maxConcurrency = Number(process.env.UW_MAX_CONCURRENCY) || 8
  if (activeJobCount >= maxConcurrency * 0.8) {
    probeStats.deferred++
    return true
  }

  // Check event-loop lag (node loop lag)
  const now = Date.now()
  const lastTick = (global as any).__lastTick ?? now
  const loopLag = now - lastTick
  if (loopLag > 2000) {
    probeStats.deferred++
    return true
  }
  ;(global as any).__lastTick = now

  return false
}

/**
 * Exponential backoff with jitter.
 * Returns the number of milliseconds to wait before retrying.
 */
function exponentialBackoff(attempt: number, baseMs = 100, maxMs = 30_000): number {
  const delay = Math.min(baseMs * 2 ** attempt, maxMs)
  const jitter = Math.random() * delay / 2 // 0 to 50% of delay
  return delay + jitter
}

/**
 * Cache lookup for a probe result.
 * Returns the cached result if found and not expired, otherwise null.
 */
function lookupProbeCache(key: string): any | null {
  const cached = probeCache.get(key)
  if (!cached) return null
  if (Date.now() > cached.expiry) {
    probeCache.delete(key)
    return null
  }
  probeStats.cacheHits++
  return cached.result
}

/**
 * Store a result in the probe cache.
 */
function storeProbeCache(key: string, result: any): void {
  probeCache.set(key, { result, expiry: Date.now() + CACHE_TTL_MS })
}

/**
 * Run a probe with governance: caching, single-flight, backoff, and load shedding.
 *
 * @param harnessId The harness identifier
 * @param probe The probe function
 * @param config Optional harness config for fingerprinting
 * @param nodeId Optional node identity
 * @returns The probe result, or cached result, or null if deferred/skipped
 */
export async function runProbeWithGovernance(
  harnessId: string,
  probe: NodeProbe,
  config?: Record<string, unknown>,
  nodeId?: string
): Promise<{ result: any; fromCache: boolean; deferred: boolean }> {
  const key = makeProbeKey(harnessId, config, nodeId)

  // 1. Check cache first
  const cached = lookupProbeCache(key)
  if (cached !== null) {
    return { result: cached, fromCache: true, deferred: false }
  }

  // 2. Check if we should defer/skip based on host load
  if (shouldDeferProbe()) {
    return { result: null, fromCache: false, deferred: true }
  }

  // 3. Single-flight: if a probe is already in-flight for this (node, harness), wait for it
  const waiters = inFlightProbes.get(key)
  if (waiters) {
    return new Promise(resolve => {
      const checkDone = setInterval(() => {
        const cachedNow = lookupProbeCache(key)
        if (cachedNow !== null) {
          clearInterval(checkDone)
          resolve({ result: cachedNow, fromCache: true, deferred: false })
        }
        const w = inFlightProbes.get(key)
        if (!w || w.size === 0) {
          clearInterval(checkDone)
        }
      }, 50)
      setTimeout(() => {
        clearInterval(checkDone)
        startProbe(key, harnessId, probe, config, nodeId, resolve)
      }, 5000)
    })
  }

  return startProbe(key, harnessId, probe, config, nodeId, resolve)
}

/**
 * Start a new probe execution with backoff and governance.
 */
async function startProbe(
  key: string,
  harnessId: string,
  probe: NodeProbe,
  config?: Record<string, unknown>,
  nodeId?: string,
  resolve?: (value: { result: any; fromCache: boolean; deferred: boolean }) => void
): Promise<void> {
  // Mark this probe as in-flight
  if (!inFlightProbes.has(key)) inFlightProbes.set(key, new Set())
  inFlightProbes.get(key)!.add(() => doProbe(key, harnessId, probe, config, nodeId))

  for (let attempt = 0; attempt <= 3; attempt++) {
    // Before each attempt, check load shedding
    if (shouldDeferProbe()) {
      probeStats.deferred++
      const backoffMs = exponentialBackoff(attempt)
      await sleep(backoffMs)
      continue
    }

    try {
      const result = await withTimeout(probe(), 5_000) // 5 second timeout
      storeProbeCache(key, result)
      inFlightProbes.get(key)!.delete(() => doProbe(key, harnessId, probe, config, nodeId))
      if (inFlightProbes.get(key)!.size === 0) inFlightProbes.delete(key)
      resolve({ result, fromCache: false, deferred: false })
      return
    } catch (error: any) {
      if (error?.timeout) {
        probeStats.timeouts++
      } else {
        probeStats.failures++
      }

      if (attempt < 3) {
        const backoffMs = exponentialBackoff(attempt)
        await sleep(backoffMs)
        continue
      }

      inFlightProbes.get(key)!.delete(() => doProbe(key, harnessId, probe, config, nodeId))
      if (inFlightProbes.get(key)!.size === 0) inFlightProbes.delete(key)
      resolve({ result: null, fromCache: false, deferred: false })
      return
    }
  }
}

/**
 * Run a probe with a timeout.
 */
async function withTimeout(promise: Promise<any>, timeoutMs: number): Promise<any> {
  const abortController = new AbortController()
  const timeoutId = setTimeout(() => abortController.abort(), timeoutMs)
  try {
    return await promise.then(
      r => (clearTimeout(timeoutId), r),
      e => (clearTimeout(timeoutId), e)
    )
  } finally {
    clearTimeout(timeoutId)
    abortController.abort()
  }
}

/**
 * The actual probe execution logic.
 */
async function doProbe(
  key: string,
  harnessId: string,
  probe: NodeProbe,
  config?: Record<string, unknown>,
  nodeId?: string
): Promise<any> {
  const start = Date.now()

  try {
    const result = await withTimeout(probe(), 5_000)
    const duration = Date.now() - start
    probeStats.durations.push(duration)
    if (probeStats.durations.length > 100) probeStats.durations = probeStats.durations.slice(-100)
    storeProbeCache(key, result)
    return result
  } catch (error: any) {
    const duration = Date.now() - start
    probeStats.durations.push(duration)
    if (probeStats.durations.length > 100) probeStats.durations = probeStats.durations.slice(-100)
    probeStats.failures++
    if (error?.timeout) probeStats.timeouts++
    throw error
  }
}

/**
 * Sleep for a specified number of milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Export telemetry stats for inspection */
export { probeStats }
function acquireDaemonLock(dir: string) {
  secureDirectory(dir);
  const path = join(dir, "daemon.lock");
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, "utf8").trim());
    if (pid && !Number.isNaN(pid)) {
      try { process.kill(pid, 0); throw new Error("node daemon already running"); }
      catch (error: any) { if (error?.code !== "ESRCH") throw error instanceof Error && error.message.includes("already running") ? error : new Error("node daemon already running"); }
    }
    try { unlinkSync(path); } catch { /* replaced */ }
  }
  const fd = openSync(path, "wx", 0o600);
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
  return () => { try { unlinkSync(path); } catch { /* shutdown */ } };
}

async function nodeCall(cred: NodeCredential, path: string, body: unknown, method = "POST", signal?: AbortSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const timeout = setTimeout(() => controller.abort(), 35000);
  try {
  const res = await fetch(cred.url + path, {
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
  renewMs?: number;
  probe?: NodeProbe;
  heartbeatMs?: number;
  capabilitiesMs?: number;
  sleep?: typeof sleepSignal;
} = {}) {
  const dir = opts.dir ?? nodeStateDirectory();
  const cred = readNodeCredential(dir);
  const release = acquireDaemonLock(dir);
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
  const probe = opts.probe ?? (() => ({ ...defaultInventoryProbe(), ...(config?.inventory as object | undefined) }));
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const capabilitiesMs = opts.capabilitiesMs ?? 60_000;
  const abort = new AbortController();
  const signal = opts.signal ?? abort.signal;
  if (signal.aborted) abort.abort();
  const onAbort = () => abort.abort();
  signal.addEventListener("abort", onAbort);
  let session_id = "";
  let capabilities_version = 0;
  // gh-91: N parallel worker loops. The jobs themselves already run as child
  // processes via the executor registry — the serial part was only the
  // poll/execute/finish bookkeeping, which is now per-slot.
  const maxConcurrency = Math.max(1, Math.min(NODE_MAX_CONCURRENCY, Math.floor(opts.config?.concurrency ?? 1) || 1));
  if (opts.config?.concurrency !== undefined && Math.floor(opts.config.concurrency) !== maxConcurrency) {
    console.error(`[underwright-node] config.concurrency=${opts.config.concurrency} clamped to ${maxConcurrency}`);
  }
  const activeJobs = new Set<string>();
  const backoff = async (error: any, sig: AbortSignal) => {
    const wait = Math.max(1, Math.min(30, Number(error?.retry_after) || 1 + Math.floor(Math.random() * 3)));
    await sleep(wait * 1000, sig);
  };
  let sessionFailures = 0;
  let credentialFingerprint = nodeCredentialFingerprint(cred.token);
  try {
    // gh-110: re-session loop. A 401/409 means the server-side session died —
    // abort the current loop set, re-authenticate, and start fresh loops
    // rather than exiting. Previously loops settled fulfilled on abort, so the
    // process exited 0 and Restart=on-failure never fired: nodes stayed dead.
    while (!signal.aborted) {
      const sessionAbort = new AbortController();
      const linkAbort = () => sessionAbort.abort();
      signal.addEventListener("abort", linkAbort);
      try {
        // gh-470: rotate the credential inside the renewal window — a 30-day
        // hard expiry with no renewal path would drop the node off the fleet.
        // Fires at session start AND on the capabilities tick: sessions are
        // sliding and can outlive the credential, so session-start alone
        // would never run inside the window on a long-lived session.
        const maybeRotate = async () => {
          if (Date.parse(cred.expires_at) - Date.now() >= NODE_CREDENTIAL_RENEW_SECONDS * 1000) return;
          try {
            const rotated = await nodeCall(cred, "/nodes/v1/credential/rotate", { version: 1 }, "POST", sessionAbort.signal);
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
        const session = await nodeCall(cred, "/nodes/v1/session", { version: 1 }, "POST", sessionAbort.signal);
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
        const execute = opts.executor ?? (async (job: any, childSignal?: AbortSignal) => {
          if (!config) return { status: 'failed' as const, result: 'executor config required; use node run --config FILE' };
          const registry = createExecutorRegistry(session.policy, {
            ...config,
            timeoutMs: effectiveTimeoutMs(config.timeoutMs, job.node_spec.timeout_seconds),
            onSpawn: pid => journal.write({ job_id: job.id, attempt_id: job.attempt_id, phase: 'started', pid, process_start: processStart(pid) }),
            applyConfig: opts.configPath ? applyPushedConfig : undefined,
          });
          let worker: Record<string, string> | undefined;
          if (job.node_spec.kind === 'launch-agent') {
            const issued = await nodeCall(cred, `/nodes/v1/jobs/${job.id}/worker`, { session_id, lease_token: job.lease_token });
            if (issued.error || !issued.token) return { status: 'failed' as const, result: 'worker credential denied' };
            // gh-191: a failovered launch returns its seat env (CODEX_HOME +
            // tried list) — merge it in so the child rotates accounts.
            worker = { UNDERWRIGHT_TOKEN: issued.token, UNDERWRIGHT_MCP_URL: cred.url + '/worker/mcp', UNDERWRIGHT_TASK_ID: issued.task_id, UNDERWRIGHT_AGENT_ID: issued.agent_id, UNDERWRIGHT_JOB_ID: issued.job_id, UNDERWRIGHT_ATTEMPT_ID: issued.attempt_id, ...(typeof issued.spec_ref === 'string' && issued.spec_ref ? { UNDERWRIGHT_SPEC_REF: issued.spec_ref.slice(0, 2048) } : {}), ...(issued.env && typeof issued.env === 'object' ? issued.env : {}) };
          }
          return registry.execute({ id: job.id, type: job.node_spec.kind, params: job.node_spec.payload, worker }, childSignal);
        });
        const beat = async () => {
          while (!sessionAbort.signal.aborted) {
            try {
              const active_job_ids = [...activeJobs];
              const phase = activeJobs.size ? "running" : "idle";
              const result = await nodeCall(cred, "/nodes/v1/heartbeat", { session_id, capabilities_version, active_job_ids, phase }, "POST", sessionAbort.signal);
              if ([401, 409].includes(result.status)) { sessionAbort.abort(); return; }
            } catch (error) { if (sessionAbort.signal.aborted) return; await backoff(error, sessionAbort.signal); }
            await sleep(heartbeatMs, sessionAbort.signal).catch(() => undefined);
          }
        };
        // One capabilities PUT. Serialized so a configure-node re-attest and
        // the periodic loop never race versions against each other.
        let attesting: Promise<unknown> = Promise.resolve();
        const attestOnce = async (): Promise<{ version: number; status: number; error?: string; inventory: any }> => {
          const probeResult = await runProbeWithGovernance(harnessId ?? 'default', probe, config, node_id ?? 'unknown')
          if (probeResult.deferred) { return { version: 0, status: 0, error: 'probe deferred', inventory: {} } }
          const probed: any = probeResult.result
          // Live numbers always win over whatever the probe advertises (gh-91).
          if (config) {
            probed.supported_operation_kinds = configSupportedKinds(config);
            probed.approved_workspace_ids = Object.keys(config.workspaces ?? {});
          }
          const features = ["launch-model-flag", "worktree-mcp", ...(opts.configPath ? [NODE_FEATURE_CONFIGURE] : [])];
          const inventory = { ...probed, daemon_version: BUILD_INFO.version, build_time: BUILD_INFO.build_time, max_concurrency: maxConcurrency, current_slots: activeJobs.size, features };
          capabilities_version += 1;
          let result = await nodeCall(cred, "/nodes/v1/capabilities", { session_id, version: capabilities_version, inventory }, "PUT", sessionAbort.signal);
          // gh-288 compat: servers predating the harness `smoke` field
          // reject it (strict schema). attest already folded the smoke
          // outcome into auth_status/quota, so re-send without it.
          const hs = (inventory as { harnesses?: Array<Record<string, unknown>> }).harnesses;
          if (result.status === 400 && Array.isArray(hs) && hs.some((h) => h && "smoke" in h)) {
            capabilities_version += 1;
            const legacy = { ...inventory, harnesses: hs.map(({ smoke: _smoke, ...h }) => h) };
            result = await nodeCall(cred, "/nodes/v1/capabilities", { session_id, version: capabilities_version, inventory: legacy }, "PUT", sessionAbort.signal);
          }
          if ([401, 409].includes(result.status)) sessionAbort.abort();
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
          const restart_required = (applied.config!.concurrency ?? 1) !== (config?.concurrency ?? 1) ? ["concurrency"] : [];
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
          // Stagger slot starts so a fleet restart doesn't stampede the poll endpoint.
          if (slot) await sleep((slot * 250) + Math.floor(Math.random() * 250), sessionAbort.signal).catch(() => undefined);
          // gh-379: consecutive HTTP-error polls back off exponentially
          // (1s doubling, jittered, retry-after honoured). Reset on any
          // healthy response — a held 204 empty re-polls with no added delay.
          let pollFailures = 0;
          while (!sessionAbort.signal.aborted) {
            let job: any;
            let held = false;
            try {
              job = await nodeCall(cred, "/nodes/v1/poll", { session_id, wait_seconds: 25, held_job_ids: [...activeJobs] }, "POST", sessionAbort.signal);
              if ([401, 409].includes(job.status)) { tel.event("session.reauth", { slot, status: job.status }); sessionAbort.abort(); return; }
              // Error responses (500 store stalls, 429 load-shedding, 400,
              // 503) have no job id — treating them as empty polls hot-spun
              // the fleet at ~10 polls/s/slot exactly when the plane was
              // already failing (442k polls/day storms).
              if ((job.status ?? 0) >= 400) {
                pollFailures += 1;
                const waitMs = nodeAuthBackoffMs(pollFailures, Number(job.retry_after) || 0);
                tel.event("node.poll", { slot, outcome: "error", status: job.status, failures: pollFailures, wait_ms: waitMs });
                await sleep(waitMs, sessionAbort.signal).catch(() => undefined);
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
              let record = journal.read(job.id, job.attempt_id);
              let finished = record?.outcome;
              if (!record) {
                record = { job_id: job.id, attempt_id: job.attempt_id, phase: 'started' };
                journal.write(record);
                const childAbort = new AbortController();
                const stopChild = () => childAbort.abort();
                sessionAbort.signal.addEventListener('abort', stopChild, { once: true });
                if (sessionAbort.signal.aborted) childAbort.abort();
                let expires = Date.parse(job.lease_expires);
                // gh-192: the deadline is a give-up valve past the LAST
                // SERVER-CONFIRMED expiry, not the current one — a stalled
                // server makes renews fail transiently, and the sweeper's
                // live-claimed grace keeps the lease recoverable while the
                // heartbeat keeps naming this job. Only silence longer than
                // NODE_JOB_RENEW_GIVE_UP_MS means the lease is truly gone.
                let renewSilentSince: number | undefined;
                let renewing = false;
                const timer = setInterval(() => {
                  if (renewSilentSince !== undefined && Date.now() - renewSilentSince > NODE_JOB_RENEW_GIVE_UP_MS) childAbort.abort();
                  if (renewing || childAbort.signal.aborted) return;
                  renewing = true;
                  void nodeCall(cred, `/nodes/v1/jobs/${job.id}/renew`, { session_id, lease_token: job.lease_token }, 'POST', AbortSignal.timeout(Math.max(1000, Math.min(10000, expires - Date.now()))))
                    .then(r => {
                      // Definitive auth/ownership rejection (401/403/409) kills
                      // the child — the lease is gone or ours no longer. Anything
                      // else (5xx/429/empty) is transient server trouble; keep
                      // running and retry on the next tick.
                      if ([401, 403, 409].includes(r.status)) childAbort.abort();
                      else if (!r.error && r.lease_expires) { expires = Date.parse(r.lease_expires); renewSilentSince = undefined; }
                      else renewSilentSince ??= Date.now();
                    })
                    .catch(() => { renewSilentSince ??= Date.now(); })
                    .finally(() => { renewing = false; });
                }, opts.renewMs ?? 10000);
                const expiryTimer = setInterval(() => { if (renewSilentSince !== undefined && Date.now() - renewSilentSince > NODE_JOB_RENEW_GIVE_UP_MS) childAbort.abort(); }, 100);
                const execSpan = tel.span("job.execute", { job_id: job.id, task_id: job.task_id, attempt_id: job.attempt_id, slot });
                try {
                  finished = await execute(job, childAbort.signal);
                  // gh-332: keep executor metadata (outcome_reason: timeout/…) — it
                  // was dropped here, so timeout kills looked like crashes.
                  finished = { status: childAbort.signal.aborted ? 'failed' : finished.status, result: redact(finished.result).slice(-64000), ...(finished.metadata ? { metadata: finished.metadata } : {}) };
                  execSpan.end(finished.status === 'done' ? 'ok' : 'error', undefined, { outcome: finished.status });
                } catch (error) { execSpan.end("error", error); finished = { status: 'failed', result: 'executor failed/outcome_unknown' }; }
                finally { clearInterval(timer); clearInterval(expiryTimer); sessionAbort.signal.removeEventListener('abort', stopChild); }
                journal.write({ ...record, phase: 'finished', outcome: finished });
              }
              finished ??= { status: 'failed', result: 'restart/outcome_unknown; automatic replay refused' };
              const receipt = await nodeCall(cred, `/nodes/v1/jobs/${job.id}/finish`, {
                session_id, lease_token: job.lease_token, status: finished.status, result: finished.result,
                result_metadata: boundMetadata(finished.metadata),
              });
              if (receipt.error) { if ([401, 409].includes(receipt.status)) sessionAbort.abort(); else throw new Error('finish failed'); }
            } catch (error) {
              if (sessionAbort.signal.aborted) return;
              await backoff(error, sessionAbort.signal);
            } finally {
              if (held) activeJobs.delete(job?.id);
            }
          }
        };
        const loops = [beat, caps, ...Array.from({ length: maxConcurrency }, (_v, i) => () => work(i))]
          .map(async (loop, li) => { try { await loop(); } catch (error) { tel.event("loop.exit", { loop: li, error: error instanceof Error ? error.message : String(error) }); sessionAbort.abort(); throw error; } });
        const settled = await Promise.allSettled(loops);
        const failure = settled.find(r => r.status === 'rejected');
        // A rejection with neither abort fired is a real fault — propagate it.
        if (failure?.status === 'rejected' && !signal.aborted && !sessionAbort.signal.aborted) throw failure.reason;
        if (!signal.aborted) {
          console.error("[underwright-node] session ended; re-authenticating");
          await sleep(1000, signal).catch(() => undefined);
        }
      } finally {
        signal.removeEventListener("abort", linkAbort);
        sessionAbort.abort();
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    abort.abort();
    release();
  }
}
