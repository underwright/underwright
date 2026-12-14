// gh-600: forecast-informed dispatch — pure pieces of the forecast seam.
// End-to-end ingest → dispatch is covered by scripts/validate-forecast-dispatch.mjs.
import { describe, expect, it } from "vitest";
import {
  admitWithForecast,
  deriveForecast,
  forecastDeferral,
  forecastsFor,
  localCapacityProvider,
  normalizeConfidence,
  parseForecastFacts,
  providerForecasts,
  type CapacityForecastRow,
  type CapacityProvider,
  type CapacitySnapshot,
} from "../src/capacity.js";
import { getDispatchPolicy, type Policy } from "../src/policy.js";

const now = Date.now();
const at = (ms: number) => new Date(now + ms).toISOString();
const HOUR = 3_600_000;

function snapshot(over: Partial<CapacitySnapshot> = {}): CapacitySnapshot {
  return { now, seats: [], windows: [], providerQuota: [], billingCaps: [], returnEstimates: [], roster: {}, ...over };
}
const row = (over: Partial<CapacityForecastRow> = {}): CapacityForecastRow => ({
  provider: "claude", account: "a", seat: "s1", window_key: "5h", source: "metewright",
  burn_rate_per_hour: 20, projected_exhausted_at: at(10 * 60_000), confidence: 0.9, observed_at: at(-60_000), ...over,
});

describe("normalizeConfidence", () => {
  it("maps words, percents and fractions onto 0..1", () => {
    expect(normalizeConfidence("high")).toBe(0.9);
    expect(normalizeConfidence("LOW")).toBe(0.3);
    expect(normalizeConfidence(80)).toBe(0.8);
    expect(normalizeConfidence(0.42)).toBe(0.42);
    expect(normalizeConfidence("0.7")).toBe(0.7);
    expect(normalizeConfidence(undefined)).toBe(0.5);
    expect(normalizeConfidence("bogus", 0.1)).toBe(0.1);
  });
});

describe("parseForecastFacts", () => {
  it("accepts a forecast_document", () => {
    expect(parseForecastFacts({ burn_rate_per_hour: 12, projected_exhausted_at: at(HOUR), confidence: "medium" }))
      .toEqual({ burn_rate_per_hour: 12, projected_exhausted_at: at(HOUR), confidence: 0.6 });
  });
  it("accepts an explicit null projection (clears)", () => {
    expect(parseForecastFacts({ projected_exhausted_at: null })?.projected_exhausted_at).toBeNull();
  });
  it("rejects docs with neither burn nor projection", () => {
    expect(parseForecastFacts({ confidence: "high" })).toBeNull();
    expect(parseForecastFacts(null)).toBeNull();
  });
});

describe("deriveForecast (local provider)", () => {
  const reset = at(4 * HOUR);
  it("projects linear burn between two reads of the same window", () => {
    const d = deriveForecast(
      { percent_used: 40, reset_at: reset, observed_at: at(-30 * 60_000) },
      { percent_used: 70, reset_at: reset, observed_at: at(0) },
    )!;
    expect(d.burn_rate_per_hour).toBeCloseTo(60);
    expect(Date.parse(d.projected_exhausted_at!)).toBeCloseTo(now + 30 * 60_000, -3);
  });
  it("no projection when the window resets before it runs dry", () => {
    const d = deriveForecast(
      { percent_used: 10, reset_at: at(HOUR), observed_at: at(-HOUR) },
      { percent_used: 12, reset_at: at(HOUR), observed_at: at(0) },
    )!;
    expect(d.projected_exhausted_at).toBeNull();
  });
  it("window rollover clears the projection; no prior / sub-minute span derives nothing", () => {
    expect(deriveForecast({ percent_used: 90, reset_at: at(-1), observed_at: at(-HOUR) }, { percent_used: 5, reset_at: reset, observed_at: at(0) })?.projected_exhausted_at).toBeNull();
    expect(deriveForecast(null, { percent_used: 5, reset_at: reset, observed_at: at(0) })).toBeNull();
    expect(deriveForecast({ percent_used: 5, reset_at: reset, observed_at: at(-1000) }, { percent_used: 6, reset_at: reset, observed_at: at(0) })).toBeNull();
  });
});

describe("forecast seam on CapacityProvider", () => {
  it("local provider surfaces stored rows with provenance", () => {
    const snap = snapshot({ forecasts: [row(), row({ provider: "codex" })] });
    const fc = localCapacityProvider.seatForecasts!(snap, { provider: "claude" });
    expect(fc).toHaveLength(1);
    expect(fc[0]).toMatchObject({ seat: "s1", confidence: 0.9, provenance: { source: "seat_forecasts:metewright", fresh: true } });
  });
  it("providers without seatForecasts fall back to the store rows", () => {
    const bare: CapacityProvider = { ...localCapacityProvider, id: "bare", seatForecasts: undefined };
    expect(providerForecasts(bare, snapshot({ forecasts: [row()] }), { provider: "claude" })).toHaveLength(1);
  });
  it("absent forecasts read as none", () => {
    expect(forecastsFor(snapshot(), "local", { provider: "claude" })).toEqual([]);
  });
});

describe("forecastDeferral", () => {
  const decide = (snap: CapacitySnapshot, min = 0.5) =>
    forecastDeferral(snap, forecastsFor(snap, "local", { provider: "claude" }), "claude", HOUR, min);

  it("defers when every known seat is projected dry inside the job window", () => {
    const d = decide(snapshot({ forecasts: [row()] }));
    expect(d).toMatchObject({ harness: "claude", seats: ["s1"], job_window_ms: HOUR });
  });
  it("admits when the projection clears the job window", () => {
    expect(decide(snapshot({ forecasts: [row({ projected_exhausted_at: at(5 * HOUR) })] }))).toBeNull();
  });
  it("admits when another rostered seat has no exhausting forecast", () => {
    expect(decide(snapshot({ forecasts: [row()], roster: { claude: ["s1", "s2"] } }))).toBeNull();
  });
  it("ignores low-confidence and stale forecasts", () => {
    expect(decide(snapshot({ forecasts: [row({ confidence: 0.3 })] }))).toBeNull();
    expect(decide(snapshot({ forecasts: [row({ observed_at: at(-2 * HOUR) })] }))).toBeNull();
  });
  it("no forecast data → null (current-state matching)", () => {
    expect(decide(snapshot())).toBeNull();
  });
});

describe("admitWithForecast", () => {
  const deferral = (h: string) => ({ harness: h, projected_exhausted_at: at(1), confidence: 1, job_window_ms: HOUR, seats: ["s"], sources: ["x"] });
  it("re-matches away from an exhausting harness", () => {
    const r = admitWithForecast({ harness: "claude" }, h => (h === "claude" ? deferral(h) : null), () => ({ harness: "codex" }));
    expect(r.match?.harness).toBe("codex");
    expect(r.avoided).toEqual(["claude"]);
  });
  it("returns null match when nothing has headroom", () => {
    const r = admitWithForecast({ harness: "claude" }, deferral, () => null);
    expect(r.match).toBeNull();
    expect(r.deferrals).toHaveLength(1);
  });
  it("terminates when rematch ignores the avoid set", () => {
    const r = admitWithForecast({ harness: "claude" }, deferral, () => ({ harness: "claude" }));
    expect(r.match).toBeNull();
  });
});

describe("dispatch.forecast_deferral policy", () => {
  const p = (fd: unknown) => ({ dod: {}, enforcement: "observe", dispatch: { enabled: true, forecast_deferral: fd } }) as unknown as Policy;
  it("defaults on at 0.5 confidence", () => {
    expect(getDispatchPolicy(p(undefined)).forecast_deferral).toEqual({ enabled: true, min_confidence: 0.5 });
  });
  it("honors enabled:false and percent min_confidence", () => {
    expect(getDispatchPolicy(p({ enabled: false, min_confidence: 80 })).forecast_deferral).toEqual({ enabled: false, min_confidence: 0.8 });
  });
});
