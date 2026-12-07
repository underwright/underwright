/** Client-side Metewright capacity adapter.
 *
 * The adapter is deliberately small and one-way configurable: Metewright owns
 * capacity facts/freshness; Underwright owns dispatch policy. The poll loop
 * runs only on the shared control plane and stores a bounded in-memory view so
 * synchronous SQLite dispatch never performs network I/O in its hot path. */
import { loadPolicy, type Policy } from "./policy.js";
import { seatNameOf } from "./seats.js";

export interface MetewrightSeatRule {
  provider?: string;
  account?: string | null;
  seat: string;
}

export interface MetewrightCapacityConfig {
  enabled: boolean;
  /** Fleet status/observation endpoint. Null when unconfigured: the push
   *  path (ingested seat_states rows) can still gate dispatch. */
  url: string | null;
  read_token_env: string;
  write_token_env: string;
  timeout_ms: number;
  refresh_seconds: number;
  cache_max_age_ms: number;
  /** Freshness budget for pushed seat_state evidence: rows older than this
   *  never gate (explicit degraded mode). */
  stale_after_minutes: number;
  seats: Record<string, MetewrightSeatRule[]>;
}

export interface MetewrightStatusRow {
  identity: { provider: string; account: string | null; seat: string };
  state: string;
  reset_at: string | null;
  latest_observed_at: string | null;
  freshness?: { fresh?: boolean; stale_after?: string };
}

export interface MetewrightAdapterState {
  enabled: boolean;
  reachable: boolean;
  degraded_reason: string | null;
  fetched_at: string | null;
  last_error_at: string | null;
  seats: Record<string, MetewrightStatusRow>;
}

export interface MetewrightQuotaEntry {
  state: "available" | "exhausted";
  resets_at?: string;
  observed_at: string;
}

const EMPTY_STATE: MetewrightAdapterState = {
  enabled: false,
  reachable: false,
  degraded_reason: "not_configured",
  fetched_at: null,
  last_error_at: null,
  seats: {},
};

let adapterState: MetewrightAdapterState = { ...EMPTY_STATE };

const identityKey = (provider: string, account: string | null | undefined, seat: string) =>
  `${provider}\u0000${account ?? ""}\u0000${seat}`;

function seatRule(raw: unknown): MetewrightSeatRule | null {
  if (typeof raw === "string" && raw.trim()) return { seat: seatNameOf(raw.trim()) };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.seat !== "string" || !value.seat.trim()) return null;
  return {
    ...(typeof value.provider === "string" && value.provider.trim() ? { provider: value.provider.trim() } : {}),
    account: typeof value.account === "string" && value.account.trim() ? value.account.trim() : null,
    seat: seatNameOf(value.seat.trim()),
  };
}

/** Parse policy `capacity.metewright`. Tokens are environment-variable names,
 *  never token values; a missing/disabled block returns null. */
export function getMetewrightCapacityConfig(policy: Policy = loadPolicy()): MetewrightCapacityConfig | null {
  const raw = (policy as unknown as { capacity?: { metewright?: unknown } }).capacity?.metewright;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.enabled !== true) return null;
  const urlRaw = typeof value.url === "string" ? value.url.trim().replace(/\/+$/, "") : "";
  const url = /^https?:\/\//.test(urlRaw) ? urlRaw : null;
  const seats: Record<string, MetewrightSeatRule[]> = {};
  const rawSeats = value.seats;
  if (rawSeats && typeof rawSeats === "object" && !Array.isArray(rawSeats)) {
    for (const [harness, list] of Object.entries(rawSeats as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const parsed = list.map(seatRule).filter((item): item is MetewrightSeatRule => !!item);
      if (parsed.length) seats[harness] = parsed;
    }
  }
  const timeout = Number(value.timeout_ms);
  const refresh = Number(value.refresh_seconds);
  const cacheAge = Number(value.cache_max_age_ms);
  const staleAfter = Number(value.stale_after_minutes);
  return {
    enabled: true,
    url,
    read_token_env: typeof value.read_token_env === "string" && value.read_token_env ? value.read_token_env : "METEWRIGHT_READ_TOKEN",
    write_token_env: typeof value.write_token_env === "string" && value.write_token_env ? value.write_token_env : "METEWRIGHT_WRITE_TOKEN",
    timeout_ms: Number.isFinite(timeout) && timeout >= 100 ? Math.min(Math.floor(timeout), 10_000) : 750,
    refresh_seconds: Number.isFinite(refresh) && refresh >= 5 ? Math.min(Math.floor(refresh), 3600) : 30,
    cache_max_age_ms: Number.isFinite(cacheAge) && cacheAge >= 5_000 ? Math.min(Math.floor(cacheAge), 3_600_000) : 90_000,
    stale_after_minutes: Number.isFinite(staleAfter) && staleAfter > 0 ? Math.min(Math.floor(staleAfter), 1_440) : 30,
    seats,
  };
}

export function metewrightAdapterState(): MetewrightAdapterState {
  return { ...adapterState, seats: { ...adapterState.seats } };
}

/** Replace the cached fleet status rows. Exposed separately from polling so
 *  tests and embedders can validate the pure translation without a server. */
export function updateMetewrightStatus(document: unknown, fetchedAt = new Date().toISOString()): MetewrightAdapterState {
  if ((document as { schema_version?: unknown } | null)?.schema_version !== "metewright.status.v1") {
    throw new Error("Metewright status document has unsupported schema_version");
  }
  const rows = (document as { seats?: unknown } | null)?.seats;
  if (!Array.isArray(rows)) throw new Error("Metewright status document missing seats array");
  const seats: Record<string, MetewrightStatusRow> = {};
  for (const raw of rows) {
    const row = raw as MetewrightStatusRow;
    const identity = row?.identity;
    if (!identity?.provider || !identity.seat || typeof row.state !== "string") continue;
    seats[identityKey(identity.provider, identity.account ?? null, identity.seat)] = {
      identity: { provider: identity.provider, account: identity.account ?? null, seat: identity.seat },
      state: row.state,
      reset_at: typeof row.reset_at === "string" ? row.reset_at : null,
      latest_observed_at: typeof row.latest_observed_at === "string" ? row.latest_observed_at : null,
      freshness: row.freshness && typeof row.freshness === "object" ? row.freshness : {},
    };
  }
  adapterState = {
    enabled: true,
    reachable: true,
    degraded_reason: null,
    fetched_at: fetchedAt,
    last_error_at: null,
    seats,
  };
  return metewrightAdapterState();
}

export function resetMetewrightAdapter(): void {
  adapterState = { ...EMPTY_STATE };
}

function markMetewrightUnreachable(reason: string): MetewrightAdapterState {
  adapterState = {
    ...adapterState,
    enabled: true,
    reachable: false,
    degraded_reason: reason.slice(0, 240),
    last_error_at: new Date().toISOString(),
  };
  return metewrightAdapterState();
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

function bearerHeaders(token: string | undefined): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** Poll the fleet status endpoint once. `/v1/status` is intentionally the
 *  per-provider/seat status feed; no node names or credentials are sent. */
export async function pollMetewrightOnce(
  config: MetewrightCapacityConfig | null = getMetewrightCapacityConfig(),
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: FetchLike = fetch,
): Promise<MetewrightAdapterState> {
  if (!config || !config.url) return metewrightAdapterState();
  const before = adapterState;
  try {
    const response = await fetchImpl(`${config.url}/v1/status`, {
      headers: bearerHeaders(env[config.read_token_env]),
      signal: AbortSignal.timeout(config.timeout_ms),
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
    const next = updateMetewrightStatus(await response.json());
    if (!before.reachable) console.error("[underwright] Metewright capacity adapter connected");
    return next;
  } catch (error) {
    const next = markMetewrightUnreachable(error instanceof Error ? error.message : String(error));
    if (before.reachable || before.degraded_reason !== next.degraded_reason) {
      console.error(`[underwright] Metewright capacity adapter degraded: ${next.degraded_reason}; dispatch is using local readiness/quota fallback`);
    }
    return next;
  }
}

/** Start the control-plane polling loop. The timer is unref'd and errors stay
 *  in adapter state: Metewright is never allowed to become a dispatch hard-stop. */
export function startMetewrightAdapter(config: MetewrightCapacityConfig | null = getMetewrightCapacityConfig()) {
  if (!config || !config.url) return async () => {};
  let stopped = false;
  let inFlight: Promise<unknown> = Promise.resolve();
  const poll = () => {
    inFlight = pollMetewrightOnce(config).catch(() => undefined);
    return inFlight;
  };
  void poll();
  const timer = setInterval(() => { if (!stopped) void poll(); }, config.refresh_seconds * 1000);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await inFlight.catch(() => undefined);
  };
}

const rowFresh = (row: MetewrightStatusRow, now: number): boolean => {
  const staleAfter = row.freshness?.stale_after ? Date.parse(row.freshness.stale_after) : NaN;
  return Number.isFinite(staleAfter) && staleAfter > now;
};

function rowsForHarness(config: MetewrightCapacityConfig, state: MetewrightAdapterState, harness: string): MetewrightStatusRow[] {
  const all = Object.values(state.seats);
  const rules = config.seats[harness] ?? [];
  if (!rules.length) return all.filter(row => row.identity.provider === harness);
  const rows: MetewrightStatusRow[] = [];
  for (const rule of rules) {
    const provider = rule.provider ?? harness;
    const exact = state.seats[identityKey(provider, rule.account ?? null, rule.seat)];
    if (exact) rows.push(exact);
  }
  return rows;
}

/** Aggregate current Metewright rows into the coarse quota gate Underwright
 *  already understands. Any fresh positive seat proves the harness consumable;
 *  otherwise every fresh row must be blocking before the harness is treated as
 *  exhausted. Mixed blocking+unknown evidence is unknown, not a hard stop.
 *  Unknown/stale rows produce no overlay and therefore explicit degraded-mode
 *  fallback to existing readiness/quota behavior. */
export function metewrightQuotaOverlay(
  config: MetewrightCapacityConfig | null = getMetewrightCapacityConfig(),
  now = Date.now(),
  state: MetewrightAdapterState = adapterState,
): Map<string, MetewrightQuotaEntry> {
  const out = new Map<string, MetewrightQuotaEntry>();
  if (!config || !state.enabled || !state.reachable || !state.fetched_at) return out;
  const fetched = Date.parse(state.fetched_at);
  if (!Number.isFinite(fetched) || now - fetched > config.cache_max_age_ms) return out;
  const harnesses = new Set([...Object.keys(config.seats), ...Object.values(state.seats).map(row => row.identity.provider)]);
  for (const harness of harnesses) {
    const rows = rowsForHarness(config, state, harness).filter(row => {
      if (!rowFresh(row, now)) return false;
      // Metewright derivation retires constrained/exhausted evidence when its
      // reset has passed. Apply the same rule defensively to replayed rows so
      // reset passage reopens the gate instead of erasing the reset timestamp
      // and becoming an indefinite block.
      if ((row.state === "exhausted" || row.state === "constrained") && row.reset_at && Date.parse(row.reset_at) <= now) return false;
      return true;
    });
    if (!rows.length) continue;
    const observed = rows.map(row => row.latest_observed_at).filter((value): value is string => !!value).sort().at(-1) ?? state.fetched_at;
    const positive = rows.some(row => row.state === "available" || row.state === "constrained");
    if (positive) {
      out.set(harness, { state: "available", observed_at: observed });
      continue;
    }
    const blocking = rows.filter(row => row.state === "exhausted" || row.state === "expired" || row.state === "disabled");
    if (!blocking.length || blocking.length !== rows.length) continue;
    const resets = blocking
      .map(row => row.reset_at)
      .filter((value): value is string => !!value)
      .filter(value => Date.parse(value) > now)
      .sort()[0];
    out.set(harness, { state: "exhausted", ...(resets ? { resets_at: resets } : {}), observed_at: observed });
  }
  return out;
}

/** Overlay fresh Metewright capacity state onto node-attested capabilities.
 *  Fresh positive evidence may clear an older exhausted compatibility mark;
 *  fresh negative evidence always closes the gate. Unknown/stale adapter data
 *  changes nothing, preserving the documented degraded mode. */
export function mergeMetewrightQuota(
  capabilitiesJson: string,
  config: MetewrightCapacityConfig | null = getMetewrightCapacityConfig(),
  now = Date.now(),
  state: MetewrightAdapterState = adapterState,
): string {
  const overlay = metewrightQuotaOverlay(config, now, state);
  if (!overlay.size) return capabilitiesJson;
  try {
    const caps = JSON.parse(capabilitiesJson || "{}");
    if (!Array.isArray(caps.harnesses)) return capabilitiesJson;
    let changed = false;
    for (const harness of caps.harnesses) {
      const capacity = harness?.id ? overlay.get(harness.id) : undefined;
      if (!capacity) continue;
      const current = harness.quota ?? {};
      if (capacity.state === "exhausted") {
        harness.quota = {
          ...current,
          state: "exhausted",
          ...(capacity.resets_at ? { resets_at: capacity.resets_at } : {}),
          observed_at: capacity.observed_at,
        };
        if (!capacity.resets_at) delete harness.quota.resets_at;
        changed = true;
        continue;
      }
      const currentObserved = typeof current.observed_at === "string" ? Date.parse(current.observed_at) : NaN;
      const evidenceObserved = Date.parse(capacity.observed_at);
      if (current.state === "exhausted" && Number.isFinite(currentObserved) && Number.isFinite(evidenceObserved) && currentObserved >= evidenceObserved) {
        continue; // a newer local failure has not yet reached Metewright
      }
      harness.quota = { ...current, state: "available", observed_at: capacity.observed_at };
      delete harness.quota.resets_at;
      changed = true;
    }
    return changed ? JSON.stringify(caps) : capabilitiesJson;
  } catch {
    return capabilitiesJson;
  }
}

export type MetewrightFailureClass =
  | "quota_exhausted"
  | "rate_limited"
  | "billing_or_credits"
  | "auth_expired"
  | "misconfigured"
  | "provider_error"
  | "aborted_or_timeout"
  | "unknown";

/** Split Underwright's coarse buckets before export. In particular a provider
 *  HTTP 429/rate ceiling is not automatically subscription quota exhaustion. */
export function metewrightFailureClass(result: string | null | undefined, kind: string | null | undefined): MetewrightFailureClass {
  const text = result ?? "";
  if (kind === "billing") return "billing_or_credits";
  if (kind === "auth") return "auth_expired";
  if (kind === "config") return "misconfigured";
  if (kind === "aborted") return "aborted_or_timeout";
  if (kind === "rate_limit") {
    if (/hit your .*limit|usage.?limit|quota.?exceeded|subscription|\b[0-9]+\s*[- ]?hour\s+limit|weekly\s+limit|monthly\s+limit/i.test(text)) return "quota_exhausted";
    return "rate_limited";
  }
  if (/\b5\d\d\b|provider (error|failure)|internal server error|bad gateway|service unavailable/i.test(text)) return "provider_error";
  return "unknown";
}

/** Canonical sanitized failure signature. Agent stderr can echo prompts,
 *  transcripts, source, or diffs even after credential redaction, so raw
 *  result text never crosses the Metewright boundary. Only a fixed allowlist
 *  of provider-error signatures is exported. */
export function redactFailureExcerpt(result: string | null | undefined): string {
  const text = String(result ?? "");
  const signatures: Array<[RegExp, string]> = [
    [/hit your\s+[^\n]{0,80}?limit|usage.?limit|quota.?exceeded|insufficient_quota|usageLimitExceeded/i, "usage-or-quota-limit"],
    [/\bHTTP\s+429\b|too many requests|rate.?limit/i, "http-429-or-rate-limit"],
    [/out of credits|payment|billing/i, "billing-or-credits"],
    [/\b401\b|unauthorized|invalid (api )?key|authentication failed/i, "authentication-failure"],
    [/unknown option|missing .*package|command not found|permission (was |is )?denied|requires? (your )?approval/i, "configuration-or-permission-error"],
    [/aborted|timed out|outcome_unknown/i, "aborted-or-timeout"],
    [/\b5\d\d\b|provider (error|failure)|internal server error|bad gateway|service unavailable/i, "provider-error"],
  ];
  for (const [pattern, signature] of signatures) if (pattern.test(text)) return signature;
  return "";
}

export interface MetewrightFailureInput {
  provider: string;
  seat?: string | null;
  node?: string | null;
  result: string | null;
  kind: string | null;
  reset_at?: string | null;
  job_id: string;
  attempt_id?: string | null;
  observed_at?: string;
}

function seatIdentity(config: MetewrightCapacityConfig, provider: string, seat: string | null | undefined) {
  const normalized = seat ? seatNameOf(seat) : null;
  const rules = config.seats[provider] ?? [];
  const matched = normalized ? rules.find(rule => rule.seat === normalized) : undefined;
  const single = !normalized && rules.length === 1 ? rules[0] : undefined;
  const selected = matched ?? single;
  return {
    provider: selected?.provider ?? provider,
    account: selected?.account ?? null,
    seat: selected?.seat ?? normalized ?? "unmapped",
  };
}

/** Build a schema-shaped v1 failure observation. `unit` and `window` are null
 *  because this is failure evidence, not a measurement window. */
export function buildMetewrightFailureObservation(
  input: MetewrightFailureInput,
  config: MetewrightCapacityConfig,
  now = Date.now(),
): Record<string, unknown> {
  const identity = seatIdentity(config, input.provider, input.seat);
  const observedAt = input.observed_at ?? new Date(now).toISOString();
  const observedMs = Date.parse(observedAt);
  const resetAt = input.reset_at && Date.parse(input.reset_at) > observedMs ? input.reset_at : null;
  const staleMs = resetAt ? Math.max(3_600_000, Date.parse(resetAt) - observedMs + 300_000) : 3_600_000;
  const failureClass = metewrightFailureClass(input.result, input.kind);
  const attempt = input.attempt_id || "final";
  return {
    schema_version: "metewright.observation.v1",
    observation_id: `obs-uw-${input.job_id}-${attempt}`.replace(/[^A-Za-z0-9_.:-]/g, "-"),
    idempotency_key: `underwright/failure/${input.job_id}/${attempt}`,
    identity: {
      ...identity,
      observer: { node: input.node ?? null, harness: input.provider },
    },
    provenance: {
      kind: "observed-failure",
      source: "underwright-adapter",
      detail: `sanitized execution failure classification for job ${input.job_id}`,
    },
    observed_at: observedAt,
    stale_after: new Date(observedMs + staleMs).toISOString(),
    signal: {
      type: "failure_observation",
      unit: null,
      window: null,
      facts: {
        class: failureClass,
        reset_at: resetAt,
        redacted_excerpt: redactFailureExcerpt(input.result),
      },
    },
  };
}

/** Post one failure observation. Returns a result object instead of throwing:
 *  feedback is important, but Metewright outage must never mutate completion
 *  semantics or block the orchestrator. */
export async function postMetewrightFailure(
  input: MetewrightFailureInput,
  config: MetewrightCapacityConfig | null = getMetewrightCapacityConfig(),
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: FetchLike = fetch,
): Promise<{ posted: boolean; status?: number; error?: string }> {
  if (!config || !config.url) return { posted: false, error: "not_configured" };
  // `other` is the local wastebasket for ordinary task/executor failures.
  // Without a provider/capacity classification there is no useful capacity
  // fact to export, and an unknown observation could otherwise mask fresher
  // positive evidence in Metewright's derivation.
  if (metewrightFailureClass(input.result, input.kind) === "unknown") return { posted: false, error: "no_capacity_classification" };
  try {
    const observation = buildMetewrightFailureObservation(input, config);
    const response = await fetchImpl(`${config.url}/v1/observations`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearerHeaders(env[config.write_token_env]) },
      body: JSON.stringify(observation),
      signal: AbortSignal.timeout(config.timeout_ms),
    });
    if (!response.ok) return { posted: false, status: response.status, error: `status ${response.status}` };
    return { posted: true, status: response.status };
  } catch (error) {
    return { posted: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function isoTimestampOrUndefined(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function reportMetewrightFailureAsync(input: MetewrightFailureInput): void {
  void postMetewrightFailure(input).then(result => {
    if (!result.posted && result.error !== "not_configured" && result.error !== "no_capacity_classification") {
      console.error(`[underwright] Metewright failure observation not posted for ${input.job_id}: ${result.error ?? result.status}`);
    }
  }).catch(() => undefined);
}
