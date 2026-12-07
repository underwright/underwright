/** gh-487: subscription-seat state vocabulary + transition classifier.
 *  Metewright `ship` batches carry seat_state observations; a change vs the
 *  last recorded state maps to one seat.* outbox event. Steady state and
 *  baseline (no prior row) emit nothing — first sighting establishes the
 *  baseline, matching metewright's own alert-transition semantics. */
export const SEAT_STATES = ["unknown", "available", "constrained", "exhausted", "expired", "disabled"] as const;
export type SeatState = typeof SEAT_STATES[number];

export interface SeatStateInput {
  provider: string;
  account?: string | null;
  seat: string;
  node?: string | null;
  state: SeatState;
  observed_at?: string;
  detail?: string | null;
  actor?: string;
}

export interface SeatStateResult {
  prior: string | null;
  state: SeatState;
  event: string | null;
}

/** Degraded states that each carry their own event type. */
const DEGRADED_ACTIONS: Record<string, string> = {
  constrained: "constrained",
  exhausted: "exhausted",
  expired: "expired",
  disabled: "disabled",
};

export function isSeatState(state: unknown): state is SeatState {
  return typeof state === "string" && (SEAT_STATES as readonly string[]).includes(state);
}

/** Maps (prior, next) to the audit/outbox action word, or null when the
 *  transition is not noteworthy: same state, baseline, or falling back to
 *  unknown (a stale/uncertain read is not an event). */
export function seatTransitionAction(from: string | null | undefined, to: string | null | undefined): string | null {
  if (!from || !to || from === to) return null;
  if (DEGRADED_ACTIONS[to]) return DEGRADED_ACTIONS[to];
  if (to === "available" && from !== "unknown") return "recovered";
  return null;
}
