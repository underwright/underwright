/** gh-556/gh-574: CapacityProvider — the single seam through which dispatch,
 *  the quota gate, and node seat inventory obtain capacity answers.
 *
 *  The OSS build ships `local` — a provider reading only underwright's own
 *  job-result evidence (provider_quota + billing daily caps + seat roster).
 *  The Metewright capacity plane moved to underwright-pro (ADR-0015):
 *  pro registers its provider via `registerCapacityProvider` before policy
 *  load; an unregistered id fails closed at resolution, never silently
 *  falling back to a different capacity plane.
 *
 *  Facts always carry provenance + freshness. Implementations receive a
 *  snapshot of already-queried rows so the interface stays pure and both
 *  stores (SQLite/Postgres) share one capacity code path; SQL remains a
 *  store concern.
 */
import type { Policy } from "./policy.js";
import { capacityProviderId, loadPolicy, registerCapacityProviderId } from "./policy.js";
import { mergeObservedQuota } from "./node-dispatch.js";

export type CapacityState =
  | "available"
  | "constrained"
  | "exhausted"
  | "expired"
  | "disabled"
  | "unknown";

export type SeatAvailabilityLevel = "usable" | "constrained" | "unknown";

/** Every fact says where it came from and how fresh/confident it is. */
export interface CapacityProvenance {
  /** Provider implementation id (`metewright` | `local`). */
  provider: string;
  /** Concrete evidence channel, e.g. `metewright.status`, `seat_states`,
   *  `provider_quota`, `billing_caps`. */
  source: string;
  observed_at: string | null;
  fresh: boolean;
  confidence: number;
}

export interface SeatAvailability {
  provider: string;
  account: string | null;
  seat: string;
  /** Raw capacity vocabulary (superset of the coarse availability). */
  state: CapacityState;
  /** Coarse answer dispatch wants: usable / constrained / unknown. */
  availability: SeatAvailabilityLevel;
  provenance: CapacityProvenance;
}

export interface QuotaWindow {
  provider: string;
  account: string | null;
  seat: string;
  window_key: string;
  /** Units left when a limit is known; null when only a percentage is known. */
  remaining: number | null;
  limit: number | null;
  percent_used: number | null;
  reset_at: string | null;
  provenance: CapacityProvenance;
}

/** gh-412 allocation-id join contract: the stable id that dispatch, execution,
 *  usage reporting, and outcome analysis all key on. */
export interface AllocationLease {
  allocation_id: string;
  task_id: string;
  provider: string;
  account: string | null;
  seat: string;
  provenance: CapacityProvenance;
}

/** Row views supplied by a store. Capacity code never touches SQL directly. */
export interface CapacitySeatRow {
  provider: string;
  account: string;
  seat: string;
  node?: string;
  state: string;
  observed_at: string;
  /** gh-566: projected return-to-rotation time for a down seat — a dead seat
   *  past its ETA reads as retired evidence and stops gating. */
  returns_at?: string | null;
}
export interface CapacityWindowRow {
  provider: string;
  account: string;
  seat: string;
  node?: string;
  window_key: string;
  percent_used: number | null;
  reset_at: string | null;
  observed_at: string;
}
export interface CapacityProviderQuotaRow {
  provider: string;
  state: string;
  resets_at: string | null;
  observed_at: string | null;
}
export interface CapacityBillingCapRow {
  harness: string;
  resets_at: string;
  observed_at?: string | null;
}

/** gh-600: one stored forecast row (seat_forecasts). */
export interface CapacityForecastRow {
  provider: string;
  account: string;
  seat: string;
  node?: string;
  window_key: string;
  /** `metewright` (pushed `forecast` signal) or `derived` (local, from two
   *  successive quota_usage reads of the same window). */
  source: string;
  burn_rate_per_hour: number | null;
  projected_exhausted_at: string | null;
  confidence: number | null;
  observed_at: string;
}

/** gh-600: forward-looking capacity for one seat window. */
export interface SeatForecast {
  provider: string;
  account: string | null;
  seat: string;
  window_key: string;
  /** Percent-of-window per hour (0-100 scale). */
  burn_rate_per_hour: number | null;
  /** When the window is projected to hit 100% — null when no exhaustion is
   *  projected before the window resets (or burn is flat). */
  projected_exhausted_at: string | null;
  /** 0..1 estimator confidence (normalized from metewright vocabulary). */
  confidence: number;
  provenance: CapacityProvenance;
}

export interface CapacitySnapshot {
  now: number;
  /** Pushed seat observations (metewright ship → seat_states). */
  seats: CapacitySeatRow[];
  /** Per-seat quota windows (metewright ship → seat_quota_windows). */
  windows: CapacityWindowRow[];
  /** Local job-result exhaustion marks (provider or provider:seat keys). */
  providerQuota: CapacityProviderQuotaRow[];
  /** Harnesses at/over their daily invocation cap → exhausted until reset. */
  billingCaps: CapacityBillingCapRow[];
  /** gh-566: Metewright's per-seat return ETAs — join the quota windows'
   *  reset pool so a gated provider's overlay entry carries the ETA. */
  returnEstimates: { provider: string; returns_at: string | null }[];
  /** Full seat roster per harness from policy `watch.seats`/`watch.codex_seats`. */
  roster: Record<string, string[]>;
  /** gh-600: per-seat forecasts (seat_forecasts). Optional so snapshots
   *  built by older callers stay valid — absent reads as "no forecast",
   *  which degrades dispatch to current-state matching. */
  forecasts?: CapacityForecastRow[];
}

/** Coarse per-harness gate entry. Only exhausted entries close the gate;
 *  remote positive evidence is applied by `applyToCapabilities`. */
export interface QuotaOverlayEntry {
  state: "exhausted";
  resets_at: string | null;
  observed_at?: string | null;
}

export interface CapacityQuery {
  provider: string;
  account?: string | null;
  seat?: string | null;
}

export interface CapacityProvider {
  readonly id: string;
  /** usable / constrained / unknown + confidence for one seat. */
  seatAvailability(snapshot: CapacitySnapshot, query: CapacityQuery): SeatAvailability;
  /** Observed quota windows for a seat with remaining units + reset times. */
  quotaWindows(snapshot: CapacitySnapshot, query: CapacityQuery): QuotaWindow[];
  /** Allocation-id join contract for a task↔seat placement (per gh-412). */
  allocationLease(task: { id: string }, seat: CapacityQuery): AllocationLease;
  /** Coarse exhausted-harness map the dispatch quota gate consumes. */
  quotaOverlay(snapshot: CapacitySnapshot): Map<string, QuotaOverlayEntry>;
  /** Apply this provider's capacity evidence onto an attested capabilities doc. */
  applyToCapabilities(capabilitiesJson: string, snapshot: CapacitySnapshot): string;
  /** gh-566: earliest future return-to-rotation ETA per gated provider, or an
   *  empty map when the provider carries no ETA evidence. Optional — the
   *  local provider has no ETA source. */
  returnEtas?(snapshot: CapacitySnapshot, now: number): Map<string, string>;
  /** gh-600: per-seat-window forecasts (burn rate, projected exhaustion,
   *  confidence). Optional — when absent, dispatch reads the store's own
   *  seat_forecasts rows via `forecastsFor`. A provider may return [] to
   *  opt out of forecast-informed dispatch entirely. */
  seatForecasts?(snapshot: CapacitySnapshot, query: CapacityQuery): SeatForecast[];
}

const FRESH_WINDOW_MS = 30 * 60_000;
const SEAT_KEY_RE = /^(.+):([^:/]+)$/;

const isoOrNull = (value: unknown): string | null => {
  if (value == null || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

/** Pure provider-construction toolkit — exported for registered plugin
 *  providers (ADR-0015: underwright-pro's metewright plane builds on these;
 *  deep dist imports stay forbidden). */
export const parseMs = (value: unknown): number => {
  if (value == null || value === "") return NaN;
  return value instanceof Date ? value.getTime() : Date.parse(String(value));
};

export function freshness(observedAt: string | null | undefined, now: number, windowMs = FRESH_WINDOW_MS): boolean {
  const ms = parseMs(observedAt);
  return Number.isFinite(ms) && now - ms <= windowMs;
}

export function provenance(
  id: string,
  source: string,
  observedAt: string | null | undefined,
  now: number,
  confidence: number,
  fresh = freshness(observedAt, now),
): CapacityProvenance {
  return { provider: id, source, observed_at: isoOrNull(observedAt), fresh, confidence: fresh ? confidence : Math.min(confidence, 0.2) };
}

export function coarseAvailability(state: string): SeatAvailabilityLevel {
  if (state === "available") return "usable";
  if (state === "constrained") return "constrained";
  return "unknown";
}

export function asState(value: unknown): CapacityState {
  return (typeof value === "string" ? value : "unknown") as CapacityState;
}

export const matchesIdentity = (row: { provider: string; account?: string | null; seat?: string | null }, q: CapacityQuery): boolean =>
  row.provider === q.provider &&
  (q.account == null || row.account === q.account) &&
  (q.seat == null || row.seat === q.seat);

/** Full seat roster per harness from policy `watch.seats` / `watch.codex_seats`. */
export function capacityRoster(policy: Policy): Record<string, string[]> {
  const roster: Record<string, string[]> = {};
  const watch = (policy as { watch?: { seats?: Record<string, unknown>; codex_seats?: unknown } }).watch;
  if (watch?.seats && typeof watch.seats === "object") {
    for (const [harness, list] of Object.entries(watch.seats)) {
      if (Array.isArray(list)) {
        const seats = list.filter((s): s is string => typeof s === "string" && !!s.trim());
        if (seats.length) roster[harness] = seats;
      }
    }
  }
  if (!roster.codex && Array.isArray(watch?.codex_seats)) {
    const seats = watch.codex_seats.filter((s): s is string => typeof s === "string" && !!s.trim());
    if (seats.length) roster.codex = seats;
  }
  return roster;
}

/** Local job-result evidence: provider_quota rows, the spent-roster rule, and
 *  billing daily caps. Shared by both providers — this is the evidence channel
 *  that predates Metewright and stays authoritative for its own marks. */
export function localQuotaOverlay(snapshot: CapacitySnapshot): Map<string, QuotaOverlayEntry> {
  const out = new Map<string, QuotaOverlayEntry>();
  const seatMarks = new Map<string, QuotaOverlayEntry[]>();
  for (const row of snapshot.providerQuota) {
    if (row.state !== "exhausted") continue;
    const resetMs = parseMs(row.resets_at);
    if (Number.isFinite(resetMs) && resetMs <= snapshot.now) continue;
    const entry: QuotaOverlayEntry = {
      state: "exhausted",
      resets_at: isoOrNull(row.resets_at),
      observed_at: isoOrNull(row.observed_at),
    };
    out.set(row.provider, entry);
    const seat = row.provider.match(SEAT_KEY_RE);
    if (seat && !out.has(seat[1])) {
      const list = seatMarks.get(seat[1]) ?? [];
      list.push(entry);
      seatMarks.set(seat[1], list);
    }
  }
  // A provider whose whole roster is marked dead reads provider-exhausted.
  for (const [provider, marks] of seatMarks) {
    const roster = snapshot.roster[provider] ?? [];
    if (!roster.length || marks.length < roster.length) continue;
    const resets = marks.map(m => m.resets_at).filter((v): v is string => !!v).sort();
    const observed = marks.map(m => m.observed_at).filter((v): v is string => !!v).sort().at(-1) ?? null;
    out.set(provider, { state: "exhausted", resets_at: resets[0] ?? null, observed_at: observed });
  }
  // Billing-capped harnesses read exhausted until the UTC day rolls.
  for (const cap of snapshot.billingCaps) {
    out.set(cap.harness, { state: "exhausted", resets_at: isoOrNull(cap.resets_at), observed_at: isoOrNull(cap.observed_at) });
  }
  return out;
}

/** Latest-observed seat row matching a query — the pushed-evidence read
 *  plugin providers fall back to when their polled status has no row. */
export function latestSeat(snapshot: CapacitySnapshot, query: CapacityQuery): CapacitySeatRow | null {
  let best: CapacitySeatRow | null = null;
  for (const row of snapshot.seats) {
    if (!matchesIdentity(row, query)) continue;
    const ms = parseMs(row.observed_at);
    const bestMs = best ? parseMs(best.observed_at) : -Infinity;
    if (!best || (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs))) best = row;
  }
  return best;
}

export function windowsFor(snapshot: CapacitySnapshot, id: string, query: CapacityQuery): QuotaWindow[] {
  return snapshot.windows
    .filter(row => matchesIdentity(row, query))
    .map(row => ({
      provider: row.provider,
      account: row.account || null,
      seat: row.seat,
      window_key: row.window_key,
      remaining: null,
      limit: null,
      percent_used: typeof row.percent_used === "number" ? row.percent_used : null,
      reset_at: isoOrNull(row.reset_at),
      provenance: provenance(id, "seat_quota_windows", row.observed_at, snapshot.now, 1),
    }));
}

/** gh-600: normalize an estimator confidence onto 0..1. Accepts numbers
 *  (0..1, or 0..100 percent) and metewright's word vocabulary. */
export function normalizeConfidence(value: unknown, fallback = 0.5): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    const v = value > 1 ? value / 100 : value;
    return Math.max(0, Math.min(1, v));
  }
  if (typeof value === "string") {
    const words: Record<string, number> = { high: 0.9, medium: 0.6, med: 0.6, low: 0.3, none: 0 };
    const w = words[value.trim().toLowerCase()];
    if (w !== undefined) return w;
    const n = Number(value);
    if (value.trim() && Number.isFinite(n)) return normalizeConfidence(n, fallback);
  }
  return fallback;
}

/** quota_usage / forecast window key: duration/limit_kind/model, so a
 *  seat's 5h and weekly windows stay distinct. */
export function quotaWindowKey(signal: { window?: { duration?: unknown } | null; facts?: Record<string, unknown> | null } | null | undefined): string {
  const facts = signal?.facts ?? {};
  return [signal?.window?.duration, facts.limit_kind, facts.model].filter(Boolean).join("/") || "default";
}

/** gh-600: parse a metewright `forecast` signal's facts (forecast_document
 *  shape: burn_rate_per_hour, projected_exhausted_at, confidence). Null when
 *  the doc carries neither a burn rate nor a projection. */
export function parseForecastFacts(facts: unknown): {
  burn_rate_per_hour: number | null; projected_exhausted_at: string | null; confidence: number;
} | null {
  if (!facts || typeof facts !== "object") return null;
  const f = facts as Record<string, unknown>;
  const burn = typeof f.burn_rate_per_hour === "number" && Number.isFinite(f.burn_rate_per_hour) ? f.burn_rate_per_hour : null;
  const projected = isoOrNull(f.projected_exhausted_at);
  if (burn == null && projected == null && f.projected_exhausted_at !== null) return null;
  return { burn_rate_per_hour: burn, projected_exhausted_at: projected, confidence: normalizeConfidence(f.confidence) };
}

/** gh-600: stored forecast rows → SeatForecast for one query. */
export function forecastsFor(snapshot: CapacitySnapshot, id: string, query: CapacityQuery): SeatForecast[] {
  return (snapshot.forecasts ?? [])
    .filter(row => matchesIdentity(row, query))
    .map(row => {
      const confidence = normalizeConfidence(row.confidence);
      return {
        provider: row.provider,
        account: row.account || null,
        seat: row.seat,
        window_key: row.window_key ?? "",
        burn_rate_per_hour: typeof row.burn_rate_per_hour === "number" ? row.burn_rate_per_hour : null,
        projected_exhausted_at: isoOrNull(row.projected_exhausted_at),
        confidence,
        provenance: provenance(id, `seat_forecasts:${row.source}`, row.observed_at, snapshot.now, confidence),
      };
    });
}

/** Minimum spacing between two quota reads before a derived burn rate is
 *  trusted — sub-minute deltas are noise. */
const DERIVE_MIN_SPAN_MS = 60_000;
/** Confidence of a two-point local derivation (vs. metewright's model). */
export const DERIVED_FORECAST_CONFIDENCE = 0.6;

export interface QuotaReading {
  percent_used: number | null;
  reset_at: string | null;
  observed_at: string;
}

/** gh-600: local forecast derivation — linear burn between two successive
 *  reads of the same quota window. Returns null when nothing can be derived
 *  (no prior read, sub-minute span, unparseable times). A window that rolled
 *  over (reset_at changed or usage fell) or a flat/declining burn yields a
 *  row with no projected exhaustion, which clears a stale projection. */
export function deriveForecast(prior: QuotaReading | null | undefined, next: QuotaReading): {
  burn_rate_per_hour: number | null; projected_exhausted_at: string | null; confidence: number;
} | null {
  if (!prior || typeof prior.percent_used !== "number" || typeof next.percent_used !== "number") return null;
  const t0 = parseMs(prior.observed_at);
  const t1 = parseMs(next.observed_at);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 - t0 < DERIVE_MIN_SPAN_MS) return null;
  const sameWindow = isoOrNull(prior.reset_at) === isoOrNull(next.reset_at);
  const delta = next.percent_used - prior.percent_used;
  if (!sameWindow || delta < 0) return { burn_rate_per_hour: null, projected_exhausted_at: null, confidence: DERIVED_FORECAST_CONFIDENCE };
  const burn = delta / ((t1 - t0) / 3_600_000);
  if (next.percent_used >= 100) {
    return { burn_rate_per_hour: burn, projected_exhausted_at: new Date(t1).toISOString(), confidence: DERIVED_FORECAST_CONFIDENCE };
  }
  if (burn <= 0) return { burn_rate_per_hour: 0, projected_exhausted_at: null, confidence: DERIVED_FORECAST_CONFIDENCE };
  const exhaustMs = t1 + ((100 - next.percent_used) / burn) * 3_600_000;
  const resetMs = parseMs(next.reset_at);
  // The window resets before it would run dry — no exhaustion projected.
  const projected = Number.isFinite(resetMs) && resetMs <= exhaustMs ? null : new Date(exhaustMs).toISOString();
  return { burn_rate_per_hour: burn, projected_exhausted_at: projected, confidence: DERIVED_FORECAST_CONFIDENCE };
}

/** gh-600: forecast-informed admission decision for one harness. */
export interface ForecastDeferral {
  harness: string;
  /** When the last seat with forecast evidence is projected to run dry. */
  projected_exhausted_at: string;
  /** Lowest confidence among the forecasts that drove the decision. */
  confidence: number;
  /** Job window the projection was compared against (ms). */
  job_window_ms: number;
  seats: string[];
  sources: string[];
}

/** gh-600: should dispatch avoid `harness` for a job of `jobWindowMs`?
 *  A seat counts as exhausting when a fresh forecast at/above minConfidence
 *  projects it dry before now+jobWindow. The harness defers only when every
 *  seat we know for it is exhausting — a seat with headroom (a forecast that
 *  clears the window, or a live seat_states/roster seat with no qualifying
 *  forecast) admits normally. No forecast data → null: current-state
 *  matching, no hard dependency on metewright. */
export function forecastDeferral(
  snapshot: CapacitySnapshot,
  forecasts: SeatForecast[],
  harness: string,
  jobWindowMs: number,
  minConfidence: number,
): ForecastDeferral | null {
  const horizon = snapshot.now + jobWindowMs;
  // Per seat: earliest qualifying projection across its windows; a seat whose
  // qualifying forecasts all clear the horizon has headroom.
  const exhausting = new Map<string, { at: number; confidence: number; source: string }>();
  const headroom = new Set<string>();
  for (const f of forecasts) {
    if (f.provider !== harness || !f.provenance.fresh || f.confidence < minConfidence) continue;
    const at = parseMs(f.projected_exhausted_at);
    if (Number.isFinite(at) && at <= horizon) {
      const prev = exhausting.get(f.seat);
      if (!prev || at < prev.at) exhausting.set(f.seat, { at, confidence: f.confidence, source: f.provenance.source });
    } else {
      headroom.add(f.seat);
    }
  }
  for (const seat of exhausting.keys()) headroom.delete(seat);
  if (!exhausting.size) return null;
  // Known seats without any qualifying forecast keep current-state semantics:
  // a live seat_states row or a policy roster entry is assumed to have room.
  const known = new Set<string>(snapshot.roster[harness] ?? []);
  for (const row of snapshot.seats) {
    if (row.provider === harness && (row.state === "available" || row.state === "constrained")) known.add(row.seat);
  }
  for (const seat of known) if (!exhausting.has(seat)) headroom.add(seat);
  if (headroom.size) return null;
  const entries = [...exhausting.entries()];
  const last = Math.max(...entries.map(([, v]) => v.at));
  return {
    harness,
    projected_exhausted_at: new Date(last).toISOString(),
    confidence: Math.min(...entries.map(([, v]) => v.confidence)),
    job_window_ms: jobWindowMs,
    seats: entries.map(([seat]) => seat).sort(),
    sources: [...new Set(entries.map(([, v]) => v.source))].sort(),
  };
}

/** gh-600: forecast-informed admission as a seat ranking penalty — a match
 *  whose harness is projected to run dry inside the job window is re-matched
 *  with that harness avoided, until a harness with headroom is found
 *  (`match`) or none remains (`match: null` → the caller skips with
 *  `deferred_projected_exhaustion`). Pure: matching and the decision are
 *  injected so both stores share one admission path. */
export function admitWithForecast<M extends { harness: string }>(
  first: M,
  decide: (harness: string) => ForecastDeferral | null,
  rematch: (avoid: ReadonlySet<string>) => M | null,
): { match: M | null; deferrals: ForecastDeferral[]; avoided: string[] } {
  const avoided: string[] = [];
  const deferrals: ForecastDeferral[] = [];
  let current: M | null = first;
  while (current) {
    const d = decide(current.harness);
    if (!d) return { match: current, deferrals, avoided };
    if (avoided.includes(current.harness)) break; // rematch ignored the avoid set
    deferrals.push(d);
    avoided.push(current.harness);
    current = rematch(new Set(avoided));
  }
  return { match: null, deferrals, avoided };
}

/** gh-600: the configured provider's forecasts, or the store's own rows when
 *  the provider doesn't implement `seatForecasts`. */
export function providerForecasts(provider: CapacityProvider, snapshot: CapacitySnapshot, query: CapacityQuery): SeatForecast[] {
  return provider.seatForecasts ? provider.seatForecasts(snapshot, query) : forecastsFor(snapshot, provider.id, query);
}

export function allocationLeaseFor(id: string, task: { id: string }, seat: CapacityQuery, source: string): AllocationLease {
  const seatName = seat.seat ?? "default";
  const now = new Date().toISOString();
  return {
    allocation_id: `uw-alloc:${task.id}`,
    task_id: task.id,
    provider: seat.provider,
    account: seat.account ?? null,
    seat: seatName,
    provenance: { provider: id, source, observed_at: now, fresh: true, confidence: 1 },
  };
}

/** Provider backed only by underwright's own local evidence. */
export const localCapacityProvider: CapacityProvider = {
  id: "local",
  seatAvailability(snapshot, query) {
    const marked = snapshot.providerQuota.find(row => {
      if (row.state !== "exhausted") return false;
      if (row.provider === query.provider) return true;
      return !!query.seat && row.provider === `${query.provider}:${query.seat}`;
    });
    if (marked) {
      const resetMs = parseMs(marked.resets_at);
      const gated = !Number.isFinite(resetMs) || resetMs > snapshot.now;
      return {
        provider: query.provider,
        account: query.account ?? null,
        seat: query.seat ?? "default",
        state: gated ? "exhausted" : "unknown",
        availability: "unknown",
        provenance: provenance("local", "provider_quota", marked.observed_at, snapshot.now, 1, gated),
      };
    }
    return {
      provider: query.provider,
      account: query.account ?? null,
      seat: query.seat ?? "default",
      state: "unknown",
      availability: "unknown",
      provenance: provenance("local", "provider_quota", null, snapshot.now, 0, false),
    };
  },
  quotaWindows(snapshot, query) {
    return windowsFor(snapshot, "local", query);
  },
  allocationLease(task, seat) {
    return allocationLeaseFor("local", task, seat, "dispatch");
  },
  quotaOverlay(snapshot) {
    return localQuotaOverlay(snapshot);
  },
  applyToCapabilities(capabilitiesJson, snapshot) {
    return mergeObservedQuota(capabilitiesJson, localQuotaOverlay(snapshot));
  },
  seatForecasts(snapshot, query) {
    return forecastsFor(snapshot, "local", query);
  },
};

/** gh-574: provider registry. `local` is built in; pro plugins register
 *  (id, factory) before policy load — `registerCapacityProvider` also
 *  registers the id with policy validation so `capacity.provider` keeps
 *  failing closed on unknown values at config load. */
export type CapacityProviderFactory = (policy: Policy) => CapacityProvider;

const capacityProviderFactories = new Map<string, CapacityProviderFactory>([
  ["local", () => localCapacityProvider],
]);

export function registerCapacityProvider(id: string, factory: CapacityProviderFactory): void {
  if (!id || id === "local") throw new Error(`cannot override the built-in capacity provider "${id}"`);
  registerCapacityProviderId(id);
  capacityProviderFactories.set(id, factory);
}

/** Resolve the configured provider. Unknown ids throw at policy load;
 *  known-but-unregistered ids throw here — fail closed, never silently
 *  fall back to a different capacity plane. */
export function resolveCapacityProvider(policy: Policy = loadPolicy()): CapacityProvider {
  const id = capacityProviderId(policy);
  const factory = capacityProviderFactories.get(id);
  if (!factory) {
    throw new Error(
      `capacity.provider "${id}" is selected but no provider is registered for it — ` +
      `the OSS build ships "local"; a plugin (e.g. underwright-pro) must register its provider before serve`,
    );
  }
  return factory(policy);
}

/** gh-574: job-failure evidence hook — the one place stores report a
 *  classified execution failure outward. OSS default is no reporter (no-op);
 *  the pro Metewright plane registers a reporter that posts the sanitized
 *  observation upstream and journals a durable local copy through the
 *  store's own ingest port. */
export interface JobFailureReport {
  provider: string;
  seat: string | null;
  node: string | null;
  result: string | null;
  kind: string;
  reset_at: string | null;
  job_id: string;
  attempt_id: string | null;
  observed_at?: string;
}

/** The slice of the store a reporter needs — the generic observation-ingest
 *  port (`IStore.ingestObservations`). */
export interface JobFailureReporterStore {
  ingestObservations(batch: { node?: string | null; observations?: unknown[]; actor?: string }): unknown;
}

export type JobFailureReporter = (report: JobFailureReport, store: JobFailureReporterStore) => void;

let jobFailureReporter: JobFailureReporter | null = null;

export function registerJobFailureReporter(reporter: JobFailureReporter): void {
  jobFailureReporter = reporter;
}

export function reportJobFailure(report: JobFailureReport, store: JobFailureReporterStore): void {
  if (!jobFailureReporter) return;
  try {
    jobFailureReporter(report, store);
  } catch (error) {
    console.error("[underwright] job-failure reporter threw:", error instanceof Error ? error.message : error);
  }
}

export function isoTimestampOrUndefined(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** Re-export: overlay control-plane-observed exhaustion onto attested
 *  capabilities JSON — plugin providers need this for applyToCapabilities. */
export { mergeObservedQuota } from "./node-dispatch.js";
