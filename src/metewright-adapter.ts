/** gh-436: Metewright quota-aware dispatch adapter (client side).
 *
 *  Boundary: metewright ships metewright.observation-batch.v1 payloads to
 *  POST /v1/observations → seat_states + seat_quota_windows (+ the
 *  observation journal). This module is the ONLY translation layer between
 *  that evidence and dispatch: fresh gating seat states read through the
 *  same observed-exhaustion map job-result failures already drive
 *  (mergeObservedQuota → quotaAllows). In the other direction it shapes
 *  underwright's classified job failures back into schema-valid
 *  metewright.observation.v1 failure_observation documents, deduped by a
 *  job/attempt-derived idempotency key.
 *
 *  Non-goals (mirrors the issue): no credentials, credential paths, raw
 *  env, prompts, transcripts, source or diffs cross the boundary;
 *  metewright is never a hard dependency — an absent/stale stream is
 *  explicit degraded mode and dispatch proceeds on local evidence alone. */

export const METEWRIGHT_SCHEMA = "metewright.observation.v1";

/** Seat states that remove a provider from dispatch eligibility while
 *  the evidence is fresh. `constrained`/`available` are live states;
 *  `unknown` gates nothing. */
const GATING_STATES = new Set(["exhausted", "expired", "disabled"]);

export interface SeatGateRow {
  provider: string;
  state: string;
  observed_at: string;
  /** gh-566: projected return-to-rotation time, when Metewright ships one. */
  returns_at?: string | null;
}

/** A provider is observed-exhausted when every fresh seat is dead and no
 *  fresh seat reports live; stale rows are degraded evidence — ignored
 *  entirely, never a gate. resets_at comes from the provider's earliest
 *  future quota window (expired/disabled seats carry none — a fresh
 *  available observation is their only release). gh-566: a dead seat past
 *  its return ETA is retired evidence — same rule Metewright applies to
 *  exhausted rows whose reset passed — so the gate reopens and dispatch
 *  probes the seat once rather than blocking forever. */
export function seatGate(
  seats: SeatGateRow[],
  resets: Array<{ provider: string; reset_at: string | null }>,
  staleAfterMs: number,
  now = Date.now(),
): Map<string, { state: string; resets_at: string | null }> {
  const byProvider = new Map<string, { live: number; dead: number }>();
  for (const s of seats) {
    const t = Date.parse(s.observed_at);
    if (!Number.isFinite(t) || now - t > staleAfterMs) continue;
    if (GATING_STATES.has(s.state) && s.returns_at && Date.parse(s.returns_at) <= now) continue;
    const agg = byProvider.get(s.provider) ?? { live: 0, dead: 0 };
    if (GATING_STATES.has(s.state)) agg.dead++;
    else if (s.state === "available" || s.state === "constrained") agg.live++;
    byProvider.set(s.provider, agg);
  }
  const gated = new Map<string, { state: string; resets_at: string | null }>();
  for (const [provider, agg] of byProvider) {
    if (agg.live > 0 || agg.dead === 0) continue;
    let resets_at: string | null = null;
    for (const r of resets) {
      if (r.provider !== provider || !r.reset_at) continue;
      const ts = Date.parse(r.reset_at);
      if (Number.isFinite(ts) && ts > now && (!resets_at || ts < Date.parse(resets_at))) resets_at = r.reset_at;
    }
    gated.set(provider, { state: "exhausted", resets_at });
  }
  return gated;
}

/** gh-566: earliest future return-to-rotation ETA per provider whose fresh
 *  seat roster is entirely down. Same aggregation as seatGate — a provider
 *  qualifies only when every fresh seat is gating and none reports live —
 *  but resets come from seat_return_estimates, not quota windows, so the
 *  ETA signal stays distinct from gh-490's quota-reset scheduling. */
export function seatReturnEtas(
  seats: SeatGateRow[],
  estimates: Array<{ provider: string; returns_at: string | null }>,
  staleAfterMs: number,
  now = Date.now(),
): Map<string, string> {
  const gated = seatGate(
    seats,
    estimates.map(e => ({ provider: e.provider, reset_at: e.returns_at })),
    staleAfterMs,
    now,
  );
  const out = new Map<string, string>();
  for (const [provider, g] of gated) if (g.resets_at) out.set(provider, g.resets_at);
  return out;
}

/** underwright IssueKind → metewright failure vocabulary. */
const KIND_TO_FAILURE_CLASS: Record<string, string> = {
  billing: "billing_or_credits",
  rate_limit: "rate_limited",
  auth: "auth_expired",
  config: "misconfigured",
  aborted: "aborted_or_timeout",
  other: "unknown",
};

export interface FailureObsInput {
  provider: string;
  kind: string;
  jobId: string;
  seat?: string | null;
  account?: string | null;
  node?: string | null;
  resetsAt?: string | null;
  /** already token-redacted caller-side (boundNodeResult) */
  excerpt?: string | null;
  at?: string;
}

/** One schema-valid metewright.observation.v1 failure_observation doc.
 *  idempotency_key derives from job+class identity so a retried export
 *  lands once. */
export function buildFailureObservation(i: FailureObsInput): Record<string, unknown> {
  const at = i.at ?? new Date().toISOString();
  const cls = KIND_TO_FAILURE_CLASS[i.kind] ?? "unknown";
  return {
    schema_version: METEWRIGHT_SCHEMA,
    observation_id: `uw-fail-${i.jobId}-${cls}`,
    idempotency_key: `uw-failure:${i.jobId}:${cls}`,
    identity: {
      provider: i.provider,
      account: i.account ?? null,
      seat: i.seat ?? "default",
      observer: { node: i.node ?? null, harness: i.provider },
    },
    provenance: { kind: "observed-failure", source: "underwright-dispatch" },
    observed_at: at,
    stale_after: new Date(Date.parse(at) + 24 * 3_600_000).toISOString(),
    signal: {
      type: "failure_observation",
      unit: null,
      window: null,
      facts: {
        class: cls,
        reset_at: i.resetsAt ?? null,
        redacted_excerpt: (i.excerpt ?? "").slice(0, 300) || null,
      },
    },
  };
}
