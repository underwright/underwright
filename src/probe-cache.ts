/**
 * gh-300: governed probing. Every subprocess/stat probe against a harness
 * goes through this module so the fleet pays a bounded probe cost:
 * - results cached per (probe key, env fingerprint) with a TTL;
 * - failures backoff exponentially with jitter instead of hot-retrying;
 * - async probes single-flight per key and share a global concurrency cap;
 * - per-probe timeout bounds each spawn;
 * - probes are deferred under host pressure and never block the caller's
 *   response path (callers get the stale cache or a "deferred" answer);
 * - telemetry counts probes, hits, misses, failures, timeouts, defers.
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { delimiter, join } from "node:path";

export const PROBE_TTL_MS = 60_000;          // positive results live a minute
export const PROBE_FAIL_TTL_MS = 5_000;      // failures re-probe quickly at first…
export const PROBE_BACKOFF_MAX_MS = 15 * 60_000; // …capped at 15m between retries
export const PROBE_TIMEOUT_MS = 10_000;
export const PROBE_CONCURRENCY = 2;
/** Shed probes when 1m load per cpu exceeds this, or free memory drops below. */
export const LOAD_SHED_LOAD_PER_CPU = 4;
export const LOAD_SHED_MIN_FREE_FRACTION = 0.05;

interface CacheEntry {
  value: unknown;
  expires_at: number;
  /** consecutive failures — drives the backoff window for the next miss. */
  failures: number;
  next_probe_at: number;
}

export interface ProbeTelemetry {
  probes: number; hits: number; misses: number; failures: number;
  timeouts: number; deferred: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<unknown>>();
let active = 0;
const waiters: Array<() => void> = [];

const stats: ProbeTelemetry = { probes: 0, hits: 0, misses: 0, failures: 0, timeouts: 0, deferred: 0 };
export function probeTelemetry(): ProbeTelemetry { return { ...stats }; }
/** Test hook: drop all cached results and counters. */
export function resetProbeCache() {
  cache.clear(); inflight.clear();
  stats.probes = stats.hits = stats.misses = stats.failures = stats.timeouts = stats.deferred = 0;
}

export interface ProbeGate {
  now?: () => number;
  /** Injectable for tests; defaults read the live host. */
  loadavg?: () => number[];
  freemem?: () => number;
  totalmem?: () => number;
}

function underPressure(g: ProbeGate = {}): boolean {
  const load = (g.loadavg ?? loadavg)()[0] ?? 0;
  const perCpu = load / Math.max(1, cpus().length);
  if (perCpu > LOAD_SHED_LOAD_PER_CPU) return true;
  const free = (g.freemem ?? freemem)();
  const total = (g.totalmem ?? totalmem)();
  return total > 0 && free / total < LOAD_SHED_MIN_FREE_FRACTION;
}

function backoffMs(failures: number): number {
  const base = PROBE_FAIL_TTL_MS * 2 ** Math.min(failures, 8);
  const jitter = base * 0.2 * (Math.random() * 2 - 1); // ±20%
  return Math.min(PROBE_BACKOFF_MAX_MS, Math.max(500, base + jitter));
}

function cached(key: string, now: number): CacheEntry | undefined {
  const e = cache.get(key);
  if (e && e.expires_at > now) { stats.hits += 1; return e; }
  return undefined;
}

function backoffActive(key: string, now: number): CacheEntry | undefined {
  const e = cache.get(key);
  // A prior failure holds its (stale or absent) value while the backoff
  // window stands — callers get the last answer or undefined, never a spawn.
  if (e && e.failures > 0 && e.next_probe_at > now) return e;
  return undefined;
}

function record(key: string, ok: boolean, value: unknown, now: number) {
  const prior = cache.get(key);
  const failures = ok ? 0 : (prior?.failures ?? 0) + 1;
  const ttl = ok ? PROBE_TTL_MS : PROBE_FAIL_TTL_MS;
  cache.set(key, {
    value,
    failures,
    expires_at: now + ttl,
    next_probe_at: ok ? now + ttl : now + backoffMs(failures),
  });
  stats.probes += 1;
  stats.misses += 1;
  if (!ok) stats.failures += 1;
}

/** Resolve `executable` on `pathEnv`, with the governance layer: results and
 *  misses are cached per (exe, PATH fingerprint); while the host is under
 *  pressure or a miss is inside its backoff window, the last answer stands. */
export function governedWhich(executable: string, pathEnv = process.env.PATH ?? "", gate: ProbeGate = {}): string | null {
  const now = (gate.now ?? Date.now)();
  const key = `which:${pathEnv}:${executable}`;
  const hit = cached(key, now);
  if (hit) return hit.value as string | null;
  const held = backoffActive(key, now);
  if (held) return held.value as string | null;
  if (underPressure(gate) && cache.has(key)) { stats.deferred += 1; return (cache.get(key)!.value ?? null) as string | null; }
  let found: string | null = null;
  if (executable.includes("/")) found = existsSync(executable) ? executable : null;
  else {
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      const full = join(dir, executable);
      try { if (statSync(full).isFile()) { found = full; break; } } catch { /* keep scanning */ }
    }
  }
  record(key, found !== null, found, now);
  return found;
}

export interface SpawnProbeOpts extends ProbeGate {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** PATH fingerprint for the cache key; defaults to the live PATH so probes
   *  stay hermetic across environments that change PATH. */
  pathEnv?: string;
}

/** `spawnSync exe args` → did it exit 0? Cached like governedWhich plus a
 *  per-spawn timeout; timeouts count as failures and feed the backoff. */
export function governedSpawnOk(executable: string, args: string[] = [], opts: SpawnProbeOpts = {}): boolean {
  const now = (opts.now ?? Date.now)();
  const key = `spawn:${opts.pathEnv ?? process.env.PATH ?? ""}:${executable}:${args.join(" ")}`;
  const hit = cached(key, now);
  if (hit) return hit.value as boolean;
  const held = backoffActive(key, now);
  if (held) return held.value as boolean;
  if (underPressure(opts) && cache.has(key)) { stats.deferred += 1; return Boolean(cache.get(key)!.value); }
  let ok = false;
  let timedOut = false;
  try {
    const env = opts.env ?? (opts.pathEnv !== undefined ? { ...process.env, PATH: opts.pathEnv } : undefined);
    const res = spawnSync(executable, args, {
      stdio: "ignore", timeout: opts.timeoutMs ?? PROBE_TIMEOUT_MS,
      ...(env ? { env } : {}),
    });
    ok = res.status === 0;
    timedOut = res.signal === "SIGTERM" && !ok;
  } catch { ok = false; }
  if (timedOut) stats.timeouts += 1;
  record(key, ok, ok, now);
  return ok;
}

const acquire = async (): Promise<void> => {
  if (active < PROBE_CONCURRENCY) { active += 1; return; }
  await new Promise<void>((resolve) => waiters.push(resolve));
  active += 1;
};
const release = () => { active -= 1; waiters.shift()?.(); };

/** Single-flighted, concurrency-capped async probe. Identical keys share one
 *  in-flight run; under load the probe is deferred to the stale cache value
 *  (or `undefined` when nothing has ever run). */
export async function governedProbe<T>(key: string, fn: () => Promise<T>, gate: ProbeGate = {}): Promise<T | undefined> {
  const now = (gate.now ?? Date.now)();
  const k = `async:${key}`;
  const hit = cached(k, now);
  if (hit) return hit.value as T;
  const held = backoffActive(k, now);
  if (held) return held.value as T;
  if (underPressure(gate) && cache.has(k)) { stats.deferred += 1; return cache.get(k)!.value as T; }
  const pending = inflight.get(k);
  if (pending) return pending as Promise<T>;
  const run = (async () => {
    await acquire();
    try {
      const value = await fn();
      record(k, true, value, (gate.now ?? Date.now)());
      return value;
    } catch (error) {
      record(k, false, cache.get(k)?.value, (gate.now ?? Date.now)());
      throw error;
    } finally { release(); inflight.delete(k); }
  })();
  inflight.set(k, run);
  return run;
}
