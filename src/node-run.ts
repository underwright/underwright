/** Outbound daemon with independent liveness and lease loops, typed execution and durable receipts. */
import { createExecutorRegistry, redact, type ExecutorConfig } from './node-executors.js';
import { NODE_MAX_CONCURRENCY, NODE_JOB_RENEW_GIVE_UP_MS } from './node-protocol.js';
import { AttemptJournal, processStart } from './node-journal.js';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { join } from "node:path";
import { nodeOrigins, nodeStateDirectory, readNodeCredential, secureDirectory } from "./node-client.js";
import { FAILOVER_STATUSES, OriginPool, isOriginFailure } from "./node-origins.js";
import { sleepSignal, type NodeCredential } from "./node-protocol.js";
import { initTelemetry } from "./telemetry.js";

export type NodeExecutor = (job: any, signal?: AbortSignal) => Promise<{ status: "done" | "failed"; result: string }>;
export type NodeProbe = () => Promise<unknown> | unknown;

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

/**
 * One request to the pool's current origin. gh-271: an unreachable origin
 * (refused/reset/timeout) or a 502/503/504 answer rotates the pool to the next
 * origin and carries `retry_ms` so the caller's backoff waits the pool's
 * jittered delay. A thrown error is always retryable — never fatal to the daemon.
 */
async function nodeCall(pool: OriginPool, cred: NodeCredential, path: string, body: unknown, method = "POST", signal?: AbortSignal) {
  const origin = pool.current();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const timeout = setTimeout(() => controller.abort(), 35000);
  try {
    let res: Response;
    try {
      res = await fetch(origin + path, {
        method, redirect: "error",
        headers: { "content-type": "application/json", authorization: "Bearer " + cred.token },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (!isOriginFailure(error, signal)) throw error;
      throw Object.assign(new Error(`control plane ${origin} unreachable`), { origin_failure: true, origin, retry_ms: pool.fail(origin), cause: error });
    }
    if (FAILOVER_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => undefined);
      return { error: `control plane ${origin} not ready`, status: res.status, origin_failure: true, retry_ms: pool.fail(origin) };
    }
    pool.ok(origin);
    if (res.status === 204) return { empty: true, status: 204 };
    let result: any;
    try { result = await res.json(); } catch { result = { error: `non-JSON response from ${origin}` }; }
    return { ...result, status: res.status, retry_after: Number(res.headers.get("retry-after") ?? result.retry_after ?? 0) };
  } finally { clearTimeout(timeout); signal?.removeEventListener('abort', onAbort); }
}

export const harmlessExecutor: NodeExecutor = async (job) => ({
  status: "done",
  result: `harmless:${job?.node_spec?.kind ?? "node"}`,
});

export function defaultInventoryProbe(): Record<string, unknown> {
  return {
    protocol_version: 1, daemon_version: "0.1.0", os: platform(), arch: arch(),
    labels: [], supported_operation_kinds: ["run-script", "launch-agent", "provision", "install-harness"],
    approved_workspace_ids: [], max_concurrency: 1, current_slots: 0,
    harnesses: ["claude", "codex", "grok", "agy"].map((id) => ({
      id, version: "unknown", installed: false, auth_status: "unknown", quota: { state: "unknown" },
    })),
  };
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
  renewMs?: number;
  probe?: NodeProbe;
  heartbeatMs?: number;
  capabilitiesMs?: number;
  sleep?: typeof sleepSignal;
  /** gh-271: origin list override (CLI --url / UNDERWRIGHT_NODE_URLS); defaults to the credential's list. */
  origins?: string | readonly string[];
  random?: () => number;
} = {}) {
  const dir = opts.dir ?? nodeStateDirectory();
  const cred = readNodeCredential(dir);
  const pool = new OriginPool(nodeOrigins(cred, opts.origins), {
    random: opts.random,
    onRotate: ({ from, to, failures, allDown, delayMs }) => {
      if (pool.origins.length > 1) console.error(`[underwright-node] control plane ${from} unavailable; rotating to ${to}`);
      if (allDown) console.error(`[underwright-node] all ${pool.origins.length} control-plane origin(s) unavailable (${failures} consecutive failures); retrying in ${Math.round(delayMs / 100) / 10}s — staying up`);
    },
  });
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
  const probe = opts.probe ?? (() => ({ ...defaultInventoryProbe(), ...(opts.config?.inventory as object | undefined) }));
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
    if (Number.isFinite(error?.retry_ms) && error.retry_ms > 0) { await sleep(error.retry_ms, sig); return; }
    const wait = Math.max(1, Math.min(30, Number(error?.retry_after) || 1 + Math.floor(Math.random() * 3)));
    await sleep(wait * 1000, sig);
  };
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
        // gh-271: an unreachable control plane must not escape runNode — that
        // exit is what crash-looped every daemon when the leader died.
        let session: any;
        try { session = await nodeCall(pool, cred, "/nodes/v1/session", { version: 1 }, "POST", sessionAbort.signal); }
        catch (error) {
          if (signal.aborted) break;
          tel.event("session.unreachable", { origin: (error as any)?.origin, failures: pool.failureCount });
          await backoff(error, sessionAbort.signal).catch(() => undefined);
          continue;
        }
        if (session.error || !session.session_id) {
          if (!session.origin_failure) console.error(`[underwright-node] session denied (${session.status ?? "unknown"}); retrying`);
          await backoff(session, sessionAbort.signal).catch(() => undefined);
          continue;
        }
        session_id = session.session_id;
        const execute = opts.executor ?? (async (job: any, childSignal?: AbortSignal) => {
          if (!opts.config) return { status: 'failed' as const, result: 'executor config required; use node run --config FILE' };
          const registry = createExecutorRegistry(session.policy, {
            ...opts.config,
            timeoutMs: Math.min(opts.config.timeoutMs ?? 600000, (job.node_spec.timeout_seconds ?? 600) * 1000),
            onSpawn: pid => journal.write({ job_id: job.id, attempt_id: job.attempt_id, phase: 'started', pid, process_start: processStart(pid) }),
          });
          let worker: Record<string, string> | undefined;
          if (job.node_spec.kind === 'launch-agent') {
            const issued = await nodeCall(pool, cred, `/nodes/v1/jobs/${job.id}/worker`, { session_id, lease_token: job.lease_token });
            if (issued.error || !issued.token) return { status: 'failed' as const, result: 'worker credential denied' };
            // gh-191: a failovered launch returns its seat env (CODEX_HOME +
            // tried list) — merge it in so the child rotates accounts.
            worker = { UNDERWRIGHT_TOKEN: issued.token, UNDERWRIGHT_MCP_URL: pool.current() + '/worker/mcp', UNDERWRIGHT_TASK_ID: issued.task_id, UNDERWRIGHT_AGENT_ID: issued.agent_id, UNDERWRIGHT_JOB_ID: issued.job_id, UNDERWRIGHT_ATTEMPT_ID: issued.attempt_id, ...(issued.env && typeof issued.env === 'object' ? issued.env : {}) };
          }
          return registry.execute({ id: job.id, type: job.node_spec.kind, params: job.node_spec.payload, worker }, childSignal);
        });
        const beat = async () => {
          while (!sessionAbort.signal.aborted) {
            try {
              const active_job_ids = [...activeJobs];
              const phase = activeJobs.size ? "running" : "idle";
              const result = await nodeCall(pool, cred, "/nodes/v1/heartbeat", { session_id, capabilities_version, active_job_ids, phase }, "POST", sessionAbort.signal);
              if ([401, 409].includes(result.status)) { sessionAbort.abort(); return; }
            } catch (error) { if (sessionAbort.signal.aborted) return; await backoff(error, sessionAbort.signal); }
            await sleep(heartbeatMs, sessionAbort.signal).catch(() => undefined);
          }
        };
        const caps = async () => {
          while (!sessionAbort.signal.aborted) {
            try {
              const probed: any = await Promise.race([
                Promise.resolve(probe()),
                sleep(5_000, sessionAbort.signal).then(() => { throw Object.assign(new Error("probe timeout"), { timeout: true }); }),
              ]);
              // Live numbers always win over whatever the probe advertises (gh-91).
              if (opts.config) {
                probed.supported_operation_kinds = configSupportedKinds(opts.config);
                probed.approved_workspace_ids = Object.keys(opts.config.workspaces ?? {});
              }
              const inventory = { ...probed, max_concurrency: maxConcurrency, current_slots: activeJobs.size, features: ["launch-model-flag", "worktree-mcp"] };
              capabilities_version += 1;
              const result = await nodeCall(pool, cred, "/nodes/v1/capabilities", { session_id, version: capabilities_version, inventory }, "PUT", sessionAbort.signal);
              if ([401, 409].includes(result.status)) { sessionAbort.abort(); return; }
              // Surface silent attestation failures — a schema/policy rejection
              // otherwise retries invisibly forever while heartbeats keep the
              // node looking healthy (the 19h stale-capability incident).
              if (result.error || (result.status ?? 0) >= 400)
                console.error(`[underwright-node] capabilities PUT v${capabilities_version} rejected (${result.status ?? "?"}): ${result.error ?? "unknown"}`);
            } catch (error) { if (sessionAbort.signal.aborted) return; await backoff(error, sessionAbort.signal); }
            await sleep(capabilitiesMs, sessionAbort.signal).catch(() => undefined);
          }
        };
        const work = async (slot: number) => {
          // Stagger slot starts so a fleet restart doesn't stampede the poll endpoint.
          if (slot) await sleep((slot * 250) + Math.floor(Math.random() * 250), sessionAbort.signal).catch(() => undefined);
          while (!sessionAbort.signal.aborted) {
            let job: any;
            let held = false;
            try {
              job = await nodeCall(pool, cred, "/nodes/v1/poll", { session_id, wait_seconds: 25, held_job_ids: [...activeJobs] }, "POST", sessionAbort.signal);
              if ([401, 409].includes(job.status)) { tel.event("session.reauth", { slot, status: job.status }); sessionAbort.abort(); return; }
              if (job.empty || job.status === 204 || !job.id) {
                tel.event("node.poll", { slot, outcome: "empty", ...(job.match ?? {}) });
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
                  void nodeCall(pool, cred, `/nodes/v1/jobs/${job.id}/renew`, { session_id, lease_token: job.lease_token }, 'POST', AbortSignal.timeout(Math.max(1000, Math.min(10000, expires - Date.now()))))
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
                  finished = { status: childAbort.signal.aborted ? 'failed' : finished.status, result: redact(finished.result).slice(-64000) };
                  execSpan.end(finished.status === 'done' ? 'ok' : 'error', undefined, { outcome: finished.status });
                } catch (error) { execSpan.end("error", error); finished = { status: 'failed', result: 'executor failed/outcome_unknown' }; }
                finally { clearInterval(timer); clearInterval(expiryTimer); sessionAbort.signal.removeEventListener('abort', stopChild); }
                journal.write({ ...record, phase: 'finished', outcome: finished });
              }
              finished ??= { status: 'failed', result: 'restart/outcome_unknown; automatic replay refused' };
              const receipt = await nodeCall(pool, cred, `/nodes/v1/jobs/${job.id}/finish`, {
                session_id, lease_token: job.lease_token, status: finished.status, result: finished.result,
                result_metadata: finished.metadata,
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
