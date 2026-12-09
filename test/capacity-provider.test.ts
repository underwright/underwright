// gh-556: the CapacityProvider seam — one interface, Metewright + local
// implementations selectable by policy, unknown providers fail closed.
import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  capacityRoster,
  createMetewrightCapacityProvider,
  localCapacityProvider,
  resolveCapacityProvider,
  type CapacitySnapshot,
} from "../src/capacity.js";
import { capacityProviderId, loadPolicy, type Policy } from "../src/policy.js";
import { mergeObservedQuota } from "../src/node-dispatch.js";
import { quotaAllows } from "../src/node-protocol.js";
import { resetMetewrightAdapter, updateMetewrightStatus } from "../src/metewright.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  resetMetewrightAdapter();
  cleanup.splice(0).reverse().forEach(f => f());
});

const future = (ms: number) => new Date(Date.now() + ms).toISOString();
const past = (ms: number) => new Date(Date.now() - ms).toISOString();
const now = Date.now();

function snapshot(over: Partial<CapacitySnapshot> = {}): CapacitySnapshot {
  return { now, seats: [], windows: [], providerQuota: [], billingCaps: [], returnEstimates: [], roster: {}, ...over };
}

const policy = (capacity: unknown): Policy => ({ dod: {}, enforcement: "observe", capacity }) as Policy;
const caps = JSON.stringify({ harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] });

describe("capacity provider selection", () => {
  it("defaults to metewright only when capacity.metewright is enabled, else local", () => {
    expect(capacityProviderId(policy(undefined))).toBe("local");
    expect(capacityProviderId(policy({ metewright: { enabled: true } }))).toBe("metewright");
    expect(capacityProviderId(policy({ metewright: { enabled: false } }))).toBe("local");
    expect(capacityProviderId(policy({ provider: "local", metewright: { enabled: true } }))).toBe("local");
  });

  it("rejects an unregistered provider id instead of silently falling back", () => {
    expect(() => capacityProviderId(policy({ provider: "bogus" }))).toThrow(/capacity\.provider/);
    expect(() => resolveCapacityProvider(policy({ provider: "bogus" }))).toThrow(/capacity\.provider/);
  });

  it("fails closed at policy load", () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-cap-policy-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "policy.json");
    writeFileSync(file, JSON.stringify({ capacity: { provider: "bogus" } }));
    expect(() => loadPolicy(file)).toThrow(/capacity\.provider/);
  });

  it("resolves the configured implementation", () => {
    expect(resolveCapacityProvider(policy({ provider: "local" })).id).toBe("local");
    expect(resolveCapacityProvider(policy({ provider: "metewright", metewright: { enabled: true } })).id).toBe("metewright");
  });
});

describe("capacity facts carry provenance and freshness", () => {
  it("exposes the documented seatAvailability / quotaWindows / allocationLease shape", () => {
    const provider = localCapacityProvider;
    const availability = provider.seatAvailability(snapshot(), { provider: "claude", account: "acct", seat: "s1" });
    expect(availability).toMatchObject({ provider: "claude", account: "acct", seat: "s1", availability: "unknown" });
    expect(availability.provenance).toMatchObject({ provider: "local", source: "provider_quota" });
    expect(availability.provenance.confidence).toBeGreaterThanOrEqual(0);

    const windows = provider.quotaWindows(snapshot({
      windows: [{ provider: "claude", account: "acct", seat: "s1", window_key: "5h", percent_used: 80, reset_at: future(60_000), observed_at: new Date(now).toISOString() }],
    }), { provider: "claude", account: "acct", seat: "s1" });
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ window_key: "5h", percent_used: 80 });
    expect(windows[0].provenance.fresh).toBe(true);

    const lease = provider.allocationLease({ id: "gh-556" }, { provider: "claude", account: "acct", seat: "s1" });
    expect(lease).toMatchObject({ allocation_id: "uw-alloc:gh-556", task_id: "gh-556", provider: "claude", seat: "s1" });
    expect(lease.provenance.fresh).toBe(true);
  });
});

describe("local provider", () => {
  it("closes the quota gate from provider_quota and reopens after reset", () => {
    const obs = new Map(localCapacityProvider.quotaOverlay(snapshot({
      providerQuota: [{ provider: "claude", state: "exhausted", resets_at: future(3_600_000), observed_at: new Date().toISOString() }],
    })));
    expect(obs.get("claude")?.state).toBe("exhausted");
    const merged = JSON.parse(mergeObservedQuota(caps, obs));
    expect(quotaAllows(merged.harnesses[0].quota)).toBe(false);

    const resetPassed = localCapacityProvider.quotaOverlay(snapshot({
      providerQuota: [{ provider: "claude", state: "exhausted", resets_at: past(1_000), observed_at: past(2_000) }],
    }));
    expect(resetPassed.has("claude")).toBe(false);
  });

  it("treats a fully spent seat roster as provider-exhausted", () => {
    const obs = localCapacityProvider.quotaOverlay(snapshot({
      roster: { codex: ["gmail", "work"] },
      providerQuota: [
        { provider: "codex:gmail", state: "exhausted", resets_at: future(3_600_000), observed_at: new Date().toISOString() },
        { provider: "codex:work", state: "exhausted", resets_at: future(3_600_000), observed_at: new Date().toISOString() },
      ],
    }));
    expect(obs.has("codex")).toBe(true);
    expect(capacityRoster(policy({}) as Policy)).toEqual({});
  });

  it("ignores pushed seat_states so it stays distinct from Metewright", () => {
    const obs = localCapacityProvider.quotaOverlay(snapshot({
      seats: [{ provider: "claude", account: "acct", seat: "s1", state: "expired", observed_at: new Date().toISOString() }],
    }));
    expect(obs.has("claude")).toBe(false);
  });
});

describe("metewright provider", () => {
  const config = {
    enabled: true, url: null, read_token_env: "R", write_token_env: "W", timeout_ms: 750,
    refresh_seconds: 30, cache_max_age_ms: 90_000, stale_after_minutes: 30, seats: {},
  };

  it("gates dispatch on fresh pushed seat_states and ignores stale ones", () => {
    const provider = createMetewrightCapacityProvider(config);
    const fresh = provider.quotaOverlay(snapshot({
      seats: [{ provider: "claude", account: "acct", seat: "s1", state: "expired", observed_at: new Date().toISOString() }],
    }));
    expect(fresh.get("claude")?.state).toBe("exhausted");
    const merged = JSON.parse(provider.applyToCapabilities(caps, snapshot({
      seats: [{ provider: "claude", account: "acct", seat: "s1", state: "expired", observed_at: new Date().toISOString() }],
    })));
    expect(quotaAllows(merged.harnesses[0].quota)).toBe(false);

    const stale = provider.quotaOverlay(snapshot({
      seats: [{ provider: "claude", account: "acct", seat: "s1", state: "exhausted", observed_at: past(2 * 3_600_000) }],
    }));
    expect(stale.has("claude")).toBe(false);
  });

  it("reports polled status through seatAvailability with provenance", () => {
    const provider = createMetewrightCapacityProvider(config);
    updateMetewrightStatus({
      schema_version: "metewright.status.v1",
      seats: [{
        identity: { provider: "claude", account: "acct", seat: "s1" }, state: "constrained", reset_at: null,
        latest_observed_at: new Date().toISOString(), freshness: { fresh: true, stale_after: future(60_000) },
      }],
    });
    const availability = provider.seatAvailability(snapshot(), { provider: "claude", account: "acct", seat: "s1" });
    expect(availability).toMatchObject({ state: "constrained", availability: "constrained" });
    expect(availability.provenance).toMatchObject({ provider: "metewright", source: "metewright.status", fresh: true });
  });
});
