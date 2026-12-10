// gh-556/gh-574: the CapacityProvider seam — `local` is the OSS builtin,
// plugins register via registerCapacityProvider before policy load, and an
// unregistered id fails closed at resolution.
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  capacityRoster,
  localCapacityProvider,
  registerCapacityProvider,
  resolveCapacityProvider,
  type CapacityProvider,
  type CapacitySnapshot,
} from "../src/capacity.js";
import { capacityProviderId, loadPolicy, type Policy } from "../src/policy.js";
import { mergeObservedQuota } from "../src/node-dispatch.js";
import { quotaAllows } from "../src/node-protocol.js";

const future = (ms: number) => new Date(Date.now() + ms).toISOString();
const past = (ms: number) => new Date(Date.now() - ms).toISOString();
const now = Date.now();

function snapshot(over: Partial<CapacitySnapshot> = {}): CapacitySnapshot {
  return { now, seats: [], windows: [], providerQuota: [], billingCaps: [], returnEstimates: [], roster: {}, ...over };
}

const policy = (capacity: unknown): Policy => ({ dod: {}, enforcement: "observe", capacity }) as Policy;
const caps = JSON.stringify({ harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] });

const stubProvider = (id: string): CapacityProvider => ({
  id,
  seatAvailability: (snap, query) => ({
    provider: query.provider, account: query.account ?? null, seat: query.seat ?? "default",
    state: "unknown", availability: "unknown",
    provenance: { provider: id, source: "stub", observed_at: null, fresh: false, confidence: 0 },
  }),
  quotaWindows: () => [],
  allocationLease: (task, seat) => ({
    allocation_id: `uw-alloc:${task.id}`, task_id: task.id, provider: seat.provider,
    account: seat.account ?? null, seat: seat.seat ?? "default",
    provenance: { provider: id, source: "stub", observed_at: null, fresh: true, confidence: 1 },
  }),
  quotaOverlay: () => new Map(),
  applyToCapabilities: (capsJson) => capsJson,
});

describe("capacity provider selection", () => {
  it("defaults to metewright only when capacity.metewright is enabled, else local", () => {
    expect(capacityProviderId(policy(undefined))).toBe("local");
    expect(capacityProviderId(policy({ metewright: { enabled: true } }))).toBe("metewright");
    expect(capacityProviderId(policy({ metewright: { enabled: false } }))).toBe("local");
    expect(capacityProviderId(policy({ provider: "local", metewright: { enabled: true } }))).toBe("local");
  });

  it("rejects an unknown provider id instead of silently falling back", () => {
    expect(() => capacityProviderId(policy({ provider: "bogus" }))).toThrow(/capacity\.provider/);
    expect(() => resolveCapacityProvider(policy({ provider: "bogus" }))).toThrow(/capacity\.provider/);
  });

  it("fails closed at policy load", () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-cap-policy-"));
    try {
      const file = join(dir, "policy.json");
      writeFileSync(file, JSON.stringify({ capacity: { provider: "bogus" } }));
      expect(() => loadPolicy(file)).toThrow(/capacity\.provider/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves the configured implementation", () => {
    expect(resolveCapacityProvider(policy({ provider: "local" })).id).toBe("local");
  });

  it("a registered plugin id resolves; an unregistered known id fails closed", () => {
    // Explicit selection is rejected at policy validation; the implicit
    // metewright.enabled default resolves an id that then fails at the registry.
    expect(() => resolveCapacityProvider(policy({ provider: "metewright" }))).toThrow(/capacity\.provider/);
    expect(() => resolveCapacityProvider(policy({ metewright: { enabled: true } }))).toThrow(/no provider is registered/);
    registerCapacityProvider("metewright", () => stubProvider("metewright"));
    expect(capacityProviderId(policy({ provider: "metewright" }))).toBe("metewright");
    expect(resolveCapacityProvider(policy({ provider: "metewright" })).id).toBe("metewright");
    expect(resolveCapacityProvider(policy({ metewright: { enabled: true } })).id).toBe("metewright");
  });

  it("refuses to override the built-in local provider", () => {
    expect(() => registerCapacityProvider("local", () => stubProvider("local"))).toThrow(/built-in/);
    expect(() => registerCapacityProvider("", () => stubProvider("x"))).toThrow();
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

  it("ignores pushed seat_states so it stays distinct from a pushed-capacity plugin", () => {
    const obs = localCapacityProvider.quotaOverlay(snapshot({
      seats: [{ provider: "claude", account: "acct", seat: "s1", state: "expired", observed_at: new Date().toISOString() }],
    }));
    expect(obs.has("claude")).toBe(false);
  });
});
