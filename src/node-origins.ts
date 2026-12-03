/**
 * gh-271: ordered control-plane origin list with rotate-on-failure.
 *
 * This is the generic OSS seam only (ADR-0015 / #277): a node knows an ordered
 * list of origins that share one store, and moves to the next one when the
 * current origin is unreachable or answers 502/503/504 (standby / not ready).
 * Leader lookup and redirect logic is out of scope here; it belongs in
 * underwright-pro.
 */

/** Hard cap on configured origins; keeps a typo'd list from becoming a scan. */
export const NODE_MAX_ORIGINS = 8;
/** Statuses that mean "this origin cannot serve right now; try another". */
export const FAILOVER_STATUSES = new Set([502, 503, 504]);
/** Ceiling for the all-origins-down backoff. */
export const ORIGIN_BACKOFF_MAX_MS = 30_000;

/** Split a comma/space-separated origin list or array of them into raw entries. */
export function splitOrigins(value: string | readonly string[] | undefined): string[] {
  const parts = (Array.isArray(value) ? value : [value ?? ""]).flatMap((v) => String(v).split(/[\s,]+/));
  return parts.map((p) => p.trim()).filter(Boolean);
}

/**
 * Validate and normalize an ordered origin list. `normalize` is the single
 * per-origin check (nodeOrigin in node-client). Duplicates collapse, order is kept.
 */
export function parseOrigins(value: string | readonly string[] | undefined, normalize: (v: string) => string): string[] {
  const out: string[] = [];
  for (const raw of splitOrigins(value)) {
    const origin = normalize(raw);
    if (!out.includes(origin)) out.push(origin);
  }
  if (!out.length) throw new Error("at least one control-plane origin is required");
  if (out.length > NODE_MAX_ORIGINS) throw new Error(`at most ${NODE_MAX_ORIGINS} control-plane origins are supported`);
  return out;
}

/** True when a fetch failure is the origin's fault (refused, reset, DNS, timeout), not a caller abort. */
export function isOriginFailure(error: unknown, callerSignal?: AbortSignal): boolean {
  return error != null && !callerSignal?.aborted;
}

export interface OriginPoolOptions {
  random?: () => number;
  /** Called when the pool rotates; used for logging. */
  onRotate?: (info: { from: string; to: string; failures: number; allDown: boolean; delayMs: number }) => void;
}

/**
 * Round-robin over an ordered origin list. Every daemon loop shares one pool,
 * so a failure reported against an origin the pool already left is ignored —
 * N loops failing on the same dead origin rotate once, not N times.
 */
export class OriginPool {
  readonly origins: readonly string[];
  private index = 0;
  private failures = 0;
  private readonly random: () => number;
  private readonly onRotate?: OriginPoolOptions["onRotate"];

  constructor(origins: readonly string[], opts: OriginPoolOptions = {}) {
    if (!origins.length) throw new Error("origin pool needs at least one origin");
    this.origins = [...origins];
    this.random = opts.random ?? Math.random;
    this.onRotate = opts.onRotate;
  }

  current(): string { return this.origins[this.index]; }

  /** Consecutive origin failures since the last success. */
  get failureCount(): number { return this.failures; }

  /** A request to `origin` succeeded: it becomes sticky and the backoff resets. */
  ok(origin: string): void {
    if (origin === this.current()) this.failures = 0;
  }

  /**
   * A request to `origin` failed. Rotates to the next origin when `origin` is
   * still current and returns how long the caller should wait before retrying.
   * While untried origins remain in this cycle the wait is a short jitter;
   * once every origin has failed it backs off exponentially (with jitter) up
   * to ORIGIN_BACKOFF_MAX_MS. The pool never gives up: callers keep retrying.
   */
  fail(origin: string): number {
    if (origin === this.current()) {
      const from = origin;
      this.failures += 1;
      this.index = (this.index + 1) % this.origins.length;
      const delayMs = this.delayMs();
      this.onRotate?.({ from, to: this.current(), failures: this.failures, allDown: this.failures >= this.origins.length, delayMs });
      return delayMs;
    }
    return this.delayMs();
  }

  /** Wait before the next attempt given the current failure streak. */
  delayMs(): number {
    if (this.failures === 0) return 0;
    const n = this.origins.length;
    if (this.failures < n) return 100 + Math.floor(this.random() * 400);
    const cycle = Math.floor(this.failures / n); // >= 1
    const cap = Math.min(ORIGIN_BACKOFF_MAX_MS, 1000 * 2 ** (cycle - 1));
    return Math.max(250, Math.floor(cap * (0.5 + this.random() * 0.5)));
  }
}
