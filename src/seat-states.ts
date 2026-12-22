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
  /** gh-566: Metewright's projected return-to-rotation time for a down seat. */
  returns_at?: string | null;
  /** Estimator confidence in returns_at (free-form Metewright vocabulary). */
  confidence?: string | number | null;
  /** gh-560: parsed signal.facts JSON, the raw observation doc, and the
   *  journal id of the observation that produced this state row. */
  facts?: string | null;
  doc?: string | null;
  observation_id?: string | null;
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

/** States that mean the seat can take work — anything else is down. */
export function isLiveSeatState(state: string | null | undefined): boolean {
  return state === "available" || state === "constrained";
}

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

/** gh-488: per-provider re-auth hints, mirroring install-agents.sh auth_agent —
 *  the task body a human or node-side actor needs when a seat reports expired. */
export const SEAT_REMEDIATION_HINTS: Record<string, string> = {
  codex: "run `codex login --device-auth` on headless nodes (or `codex login` on a desktop)",
  claude: "run `claude auth login` and use its browserless paste-code flow on headless nodes",
  antigravity: "run `agy login --no-browser` on headless nodes (or `agy login` on a desktop)",
  kimi: "run `kimi login` for the native device-code flow",
  opencode: "run `opencode auth login` and choose the provider's device/headless or API-key method",
  "command-code": "export COMMAND_CODE_API_KEY for headless auth, or run `cmd login`/`cmdc login` on a desktop",
  cline: "run `cline auth` and choose a provider/API-key flow; there is no universal device-code login",
  grok: "run `grok login --device-auth` in a headless session (or `grok login` on a desktop)",
  cursor: "run `NO_OPEN_BROWSER=1 agent login` for a printed URL in headless sessions",
  kilo: "run `kilo account login --device` for Kilo account device auth, or `kilo auth` for provider keys",
  perplexity: "run `pplx auth login`, or export PERPLEXITY_API_KEY (perplexity.ai/settings/api)",
  "perplexity-agent": "export PERPLEXITY_API_KEY, or /auth inside the TUI",
  copilot: "run `copilot login --device-code` on headless nodes, or export COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN",
  muse: "run `muse login` and approve the code in a browser on any device, or export META_API_KEY",
};

export function seatRemediationHint(provider: string): string {
  return SEAT_REMEDIATION_HINTS[provider] ?? "re-run the provider's native auth/login flow";
}
