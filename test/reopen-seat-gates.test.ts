import { describe, expect, it } from "vitest";
import { reopenSeatGates } from "../src/node-dispatch.js";

// gh-566/gh-574: reopenSeatGates stays OSS — it restores node-attested quota
// for harnesses whose ETA-gated seats have returned. Provider-specific tests
// (seatGate/returnEtas semantics) moved to underwright-pro with the metewright
// plane; this file covers the OSS function itself.

const future = (ms: number) => new Date(Date.now() + ms).toISOString();

describe("reopenSeatGates", () => {
  it("restores attested quota for the named harnesses only", () => {
    const raw = JSON.stringify({ harnesses: [
      { id: "claude", quota: { state: "available" } },
      { id: "kimi", quota: { state: "exhausted", resets_at: future(60_000) } },
    ] });
    const overlaid = JSON.stringify({ harnesses: [
      { id: "claude", quota: { state: "exhausted", resets_at: future(30 * 60_000) } },
      { id: "kimi", quota: { state: "exhausted", resets_at: future(60_000) } },
    ] });
    const open = JSON.parse(reopenSeatGates(overlaid, raw, new Set(["claude"])));
    expect(open.harnesses[0].quota.state).toBe("available");
    expect(open.harnesses[1].quota.state).toBe("exhausted");
    expect(reopenSeatGates(overlaid, raw, new Set())).toBe(overlaid);
  });

  it("drops the overlay quota entirely when the raw attestation carried none", () => {
    const raw = JSON.stringify({ harnesses: [{ id: "claude" }] });
    const overlaid = JSON.stringify({ harnesses: [
      { id: "claude", quota: { state: "exhausted", resets_at: future(30 * 60_000) } },
    ] });
    const open = JSON.parse(reopenSeatGates(overlaid, raw, new Set(["claude"])));
    expect(open.harnesses[0].quota).toBeUndefined();
  });

  it("unreadable inputs pass the overlaid doc through unchanged", () => {
    const overlaid = JSON.stringify({ harnesses: [{ id: "claude", quota: { state: "exhausted" } }] });
    expect(reopenSeatGates(overlaid, "not-json", new Set(["claude"]))).not.toBe(overlaid);
    const open = JSON.parse(reopenSeatGates(overlaid, "not-json", new Set(["claude"])));
    expect(open.harnesses[0].quota).toBeUndefined(); // unreadable attestation → quotas clear
    expect(reopenSeatGates("not-json", "{}", new Set(["claude"]))).toBe("not-json");
  });
});
