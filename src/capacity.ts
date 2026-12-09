/** gh-556: CapacityProvider — the single seam through which dispatch, the
 *  quota gate, and node seat inventory obtain capacity answers.
 *
 *  Metewright is the default implementation (gh-436/gh-516 evidence: polled
 *  fleet status plus pushed seat_states / quota windows, carried into the
 *  existing quotaAllows gate). A second local provider reads only underwright's
 *  own job-result evidence (provider_quota + billing daily caps + seat roster),
 *  proving the seam is real. Selection is by policy (`capacity.provider`); an
 *  unknown value fails closed at config load rather than silently dispatching
 *  on unvalidated capacity.
 *
 *  Facts always carry provenance + freshness. Implementations receive a
 *  snapshot of already-queried rows so the interface stays pure and both
 *  stores (SQLite/Postgres) share one capacity code path; SQL remains a
 *  store concern.
 */
import type { Policy } from "./policy.js";
import { capacityProviderId, loadPolicy } from "./policy.js";
import { seatGate } from "./metewright-adapter.js";
import {
  getMetewrightCapacityConfig,
  mergeMetewrightQuota,
  metewrightAdapterState,
  type MetewrightCapacityConfig,
} from "./metewright.js";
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
}

const FRESH_WINDOW_MS = 30 * 60_000;
const SEAT_KEY_RE = /^(.+):([^:/]+)$/;

const isoOrNull = (value: unknown): string | null => {
  if (value == null || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const parseMs = (value: unknown): number => {
  if (value == null || value === "") return NaN;
  return value instanceof Date ? value.getTime() : Date.parse(String(value));
};

function freshness(observedAt: string | null | undefined, now: number, windowMs = FRESH_WINDOW_MS): boolean {
  const ms = parseMs(observedAt);
  return Number.isFinite(ms) && now - ms <= windowMs;
}

function provenance(
  id: string,
  source: string,
  observedAt: string | null | undefined,
  now: number,
  confidence: number,
  fresh = freshness(observedAt, now),
): CapacityProvenance {
  return { provider: id, source, observed_at: isoOrNull(observedAt), fresh, confidence: fresh ? confidence : Math.min(confidence, 0.2) };
}

function coarseAvailability(state: string): SeatAvailabilityLevel {
  if (state === "available") return "usable";
  if (state === "constrained") return "constrained";
  return "unknown";
}

function asState(value: unknown): CapacityState {
  return (typeof value === "string" ? value : "unknown") as CapacityState;
}

const matchesIdentity = (row: { provider: string; account?: string | null; seat?: string | null }, q: CapacityQuery): boolean =>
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
function localQuotaOverlay(snapshot: CapacitySnapshot): Map<string, QuotaOverlayEntry> {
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

function latestSeat(snapshot: CapacitySnapshot, query: CapacityQuery): CapacitySeatRow | null {
  let best: CapacitySeatRow | null = null;
  for (const row of snapshot.seats) {
    if (!matchesIdentity(row, query)) continue;
    const ms = parseMs(row.observed_at);
    const bestMs = best ? parseMs(best.observed_at) : -Infinity;
    if (!best || (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs))) best = row;
  }
  return best;
}

function windowsFor(snapshot: CapacitySnapshot, id: string, query: CapacityQuery): QuotaWindow[] {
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

function allocationLeaseFor(id: string, task: { id: string }, seat: CapacityQuery, source: string): AllocationLease {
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
};

function metewrightAvailability(config: MetewrightCapacityConfig | null, snapshot: CapacitySnapshot, query: CapacityQuery): SeatAvailability {
  const state = metewrightAdapterState();
  const wanted = `${query.provider}\u0000${query.account ?? ""}\u0000${query.seat ?? "default"}`;
  const row = state.seats[wanted];
  if (row && state.fetched_at) {
    const staleAfter = parseMs(row.freshness?.stale_after);
    const fresh = Number.isFinite(staleAfter) ? staleAfter > snapshot.now : freshness(row.latest_observed_at, snapshot.now);
    return {
      provider: query.provider,
      account: query.account ?? null,
      seat: query.seat ?? row.identity.seat,
      state: asState(row.state),
      availability: coarseAvailability(row.state),
      provenance: provenance("metewright", "metewright.status", row.latest_observed_at, snapshot.now, 1, fresh),
    };
  }
  const pushed = latestSeat(snapshot, query);
  if (pushed) {
    const windowMs = (config?.stale_after_minutes ?? 30) * 60_000;
    return {
      provider: query.provider,
      account: query.account ?? null,
      seat: query.seat ?? pushed.seat,
      state: asState(pushed.state),
      availability: coarseAvailability(pushed.state),
      provenance: provenance("metewright", "seat_states", pushed.observed_at, snapshot.now, 0.8, freshness(pushed.observed_at, snapshot.now, windowMs)),
    };
  }
  return {
    provider: query.provider,
    account: query.account ?? null,
    seat: query.seat ?? "default",
    state: "unknown",
    availability: "unknown",
    provenance: provenance("metewright", "metewright.status", null, snapshot.now, 0, false),
  };
}

/** Metewright is the default: polled fleet status + pushed seat/quota evidence. */
export function createMetewrightCapacityProvider(config: MetewrightCapacityConfig | null): CapacityProvider {
  return {
    id: "metewright",
    seatAvailability(snapshot, query) {
      return metewrightAvailability(config, snapshot, query);
    },
    quotaWindows(snapshot, query) {
      return windowsFor(snapshot, "metewright", query);
    },
    allocationLease(task, seat) {
      return allocationLeaseFor("metewright", task, seat, "metewright.status");
    },
    quotaOverlay(snapshot) {
      const out = localQuotaOverlay(snapshot);
      if (config && config.enabled) {
        const staleMs = config.stale_after_minutes * 60_000;
        // gh-566: return estimates union the reset pool — a seat dead until
        // its ETA keeps gating, then the gate reopens on schedule.
        const resets = [
          ...snapshot.windows.map(w => ({ provider: w.provider, reset_at: w.reset_at })),
          ...snapshot.returnEstimates.map(e => ({ provider: e.provider, reset_at: e.returns_at })),
        ];
        for (const [provider, gate] of seatGate(snapshot.seats, resets, staleMs, snapshot.now)) {
          if (!out.has(provider)) out.set(provider, { state: "exhausted", resets_at: gate.resets_at, observed_at: null });
        }
      }
      return out;
    },
    applyToCapabilities(capabilitiesJson, snapshot) {
      const gated = mergeObservedQuota(capabilitiesJson, this.quotaOverlay(snapshot));
      return mergeMetewrightQuota(gated, config, snapshot.now);
    },
  };
}

/** Resolve the configured provider. Unknown ids throw — fail closed, never
 *  silently fall back to a different capacity plane. */
export function resolveCapacityProvider(policy: Policy = loadPolicy()): CapacityProvider {
  const id = capacityProviderId(policy);
  if (id === "metewright") return createMetewrightCapacityProvider(getMetewrightCapacityConfig(policy));
  return localCapacityProvider;
}
