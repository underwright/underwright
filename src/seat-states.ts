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

/** gh-600: one forecast write — a pushed metewright `forecast` signal or a
 *  locally derived projection (see capacity.deriveForecast). */
export interface SeatForecastInput {
  provider: string;
  account?: string | null;
  seat: string;
  node?: string | null;
  window_key?: string | null;
  source: "metewright" | "derived";
  burn_rate_per_hour: number | null;
  projected_exhausted_at: string | null;
  /** 0..1 (callers normalize). */
  confidence: number | null;
  observed_at: string;
  observation_id?: string | null;
  actor?: string;
}

export interface SeatForecastResult {
  /** False when a fresh pushed forecast shadowed a derived write. */
  written: boolean;
  /** `seat.forecast_exhaustion` when a projection newly appears inside the
   *  data, `seat.forecast_cleared` when it goes away; null otherwise. */
  event: string | null;
}

/** Pushed forecasts shadow derived writes for this long after observation. */
export const PUSHED_FORECAST_SHADOW_MS = 30 * 60_000;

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
  codex: "run `codex login`",
  claude: "run `claude auth login` (browser login with the Claude account)",
  antigravity: "launch the Antigravity/agent TUI and complete the sign-in flow",
  kimi: "launch `kimi` and complete /login inside the TUI",
  opencode: "run `opencode auth login`",
  "command-code": "run `cmdc login`",
  cline: "run `cline auth`",
  grok: "run `grok login` (or `grok login --device-auth` in a headless session)",
  cursor: "run `cursor login` (set NO_OPEN_BROWSER=1 for a printed URL in headless sessions)",
  kilo: "run `kilo auth`",
  perplexity: "run `pplx auth login`, or export PERPLEXITY_API_KEY (perplexity.ai/settings/api)",
  "perplexity-agent": "export PERPLEXITY_API_KEY, or /auth inside the TUI",
  copilot: "run `copilot login`, or export COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN",
};

export function seatRemediationHint(provider: string): string {
  return SEAT_REMEDIATION_HINTS[provider] ?? "re-run the provider's native auth/login flow";
}
