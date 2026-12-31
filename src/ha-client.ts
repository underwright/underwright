/** gh-266 — HA client failover. Node daemons and enrollments hard-enroll
 *  against one origin, but the fleet survives leader failover: every member
 *  answers /ha/readiness with the current leader's advertised URL and the
 *  full member list, and refuses traffic with a retryable 503. HaClient
 *  keeps an ordered origin list, rotates on transport failure or a
 *  not-leader 503, and jumps straight to a leader_url hint when one is
 *  offered. Identity, sessions, claims and leases live in the shared store,
 *  so nothing re-enrolls — the same credential authorizes the new leader. */

export interface HaClientOptions {
  /** Ordered candidate base origins, e.g. ['https://cp-a:8741', 'https://cp-b:8741']. */
  origins: string[];
  /** Bearer token applied to every request (node credential or admin token). */
  token?: string;
  /** Extra headers on every request (node identity/build headers). */
  headers?: Record<string, string>;
  /** Fetch seam for tests. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout; the node wire default is 35s. */
  timeoutMs?: number;
  /** Upper bound on origin tries per call before the error propagates.
   *  Defaults to 2 full rotations of the origin list. */
  maxAttempts?: number;
  /** Called whenever the working origin changes (failover observability). */
  onOrigin?: (origin: string) => void;
}

export interface HaCallOptions {
  method?: string;
  signal?: AbortSignal;
}

/** Retryable statuses: the member is alive but not serving (503), or a
 *  proxy reports the backend gone (502/504). Everything else — 401, 409,
 *  429, 200 — is a real answer the caller handles. */
const FAILOVER_STATUSES = new Set([502, 503, 504]);

function baseOrigin(value: string): string {
  return new URL(value).origin;
}

/** Learned origins come from member-answered readiness bodies; cap them so a
 *  bad or hostile member list cannot grow the rotation set without bound. */
const MAX_ORIGINS = 8;

export class HaClient {
  private origins: string[];
  private index = 0;
  private token?: string;
  private readonly headers: Record<string, string>;
  private readonly impl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly onOrigin?: (origin: string) => void;

  constructor(opts: HaClientOptions) {
    const seen = new Set<string>();
    this.origins = [];
    for (const o of opts.origins) {
      const origin = baseOrigin(o);
      if (!seen.has(origin)) { seen.add(origin); this.origins.push(origin); }
    }
    if (!this.origins.length) throw new Error("HaClient requires at least one origin");
    this.token = opts.token;
    this.headers = opts.headers ?? {};
    this.impl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 35_000;
    this.maxAttempts = opts.maxAttempts ?? this.origins.length * 2;
    this.onOrigin = opts.onOrigin;
  }

  /** gh-470: swap the bearer token after a credential rotation without
   *  rebuilding the client (origins, headers and failover state survive). */
  setToken(token: string): void {
    this.token = token;
  }

  /** The origin currently being served — for MCP URLs handed to workers. */
  get origin(): string {
    return this.origins[this.index];
  }

  /** Snapshot of the known failover set (learned members included). */
  get knownOrigins(): string[] {
    return [...this.origins];
  }

  private remember(origin: string): number {
    const at = this.origins.indexOf(origin);
    if (at !== -1) return at;
    if (this.origins.length >= MAX_ORIGINS) return -1;
    this.origins.push(origin);
    return this.origins.length - 1;
  }

  private prefer(url: string): void {
    let origin: string;
    try { origin = baseOrigin(url); } catch { return; }
    const next = this.remember(origin);
    if (next !== -1 && next !== this.index) {
      this.index = next;
      this.onOrigin?.(origin);
    }
  }

  private rotate(): void {
    if (this.origins.length < 2) return;
    this.index = (this.index + 1) % this.origins.length;
    this.onOrigin?.(this.origins[this.index]);
  }

  /** A 503 from a member carries the election picture: fold the member list
   *  into our origins and jump to the advertised leader when there is one. */
  private async learn(res: Response): Promise<void> {
    try {
      const body = await res.json() as { leader_url?: string | null; members?: string[] };
      for (const member of body.members ?? []) {
        try { this.remember(baseOrigin(member)); } catch { /* unparseable member entry — ignore */ }
      }
      if (body.leader_url) this.prefer(body.leader_url);
      else this.rotate();
    } catch {
      this.rotate();
    }
  }

  /** POST (or method) against the working origin, failing over across the
   *  origin list until a member answers with a real status. Throws the last
   *  transport error when every origin is unreachable — callers apply their
   *  usual backoff, so a dead fleet retries forever instead of dying. */
  async call(path: string, body: unknown, opts: HaCallOptions = {}): Promise<any> {
    let lastError: unknown;
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
      const origin = this.origins[this.index];
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.impl(origin + path, {
          method: opts.method ?? "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            ...this.headers,
            ...(this.token ? { authorization: "Bearer " + this.token } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        if (FAILOVER_STATUSES.has(res.status)) {
          await this.learn(res);
          lastError = Object.assign(new Error(`origin ${origin} not serving (${res.status})`), { status: res.status, retry_after: Number(res.headers.get("retry-after") ?? 3) });
          continue;
        }
        if (res.status === 204) return { empty: true, status: 204 };
        // gh-379: read retry-after before touching the body — 429/503 replies
        // often have an empty body, and a throwing json() lost the status.
        const retryAfterHeader = Number(res.headers.get("retry-after") ?? 0);
        const text = await res.text();
        if (!text.trim()) return { status: res.status, retry_after: retryAfterHeader };
        let result: any;
        try { result = JSON.parse(text); }
        catch { return { status: res.status, retry_after: retryAfterHeader, error: `unparseable response body (HTTP ${res.status})` }; }
        return { ...result, status: res.status, retry_after: Number(res.headers.get("retry-after") ?? result.retry_after ?? 0) };
      } catch (error) {
        if (opts.signal?.aborted) throw error;
        lastError = error;
        this.rotate();
      } finally {
        clearTimeout(timeout);
        opts.signal?.removeEventListener("abort", onAbort);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "all control-plane origins unreachable"));
  }
}
