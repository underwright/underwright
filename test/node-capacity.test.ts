import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capacityDecision, hostProfileFromStats, readCgroupMemoryV2, recommendedConcurrency } from "../src/node-capacity.js";

const GiB = 1024 ** 3;
const stats = {
  cores: 8,
  totalmemBytes: 32 * GiB,
  freememBytes: 24 * GiB,
  loadavg1: 1,
  cgroupMemoryMaxBytes: null,
  cgroupMemoryCurrentBytes: null,
};

describe("node host capacity profiling", () => {
  it("computes the documented resource recommendation", () => {
    const profile = hostProfileFromStats(stats);
    expect(profile).toMatchObject({
      cores: 8,
      totalmem_bytes: 32 * GiB,
      freemem_bytes: 24 * GiB,
      effective_totalmem_bytes: 32 * GiB,
      effective_freemem_bytes: 24 * GiB,
      loadavg1: 1,
    });
    // min(floor(8*1.25)=10, floor(32/3)=10, ready+1=4, 8)
    expect(recommendedConcurrency(profile, 3)).toBe(4);
  });

  it("reads cgroup v2 memory.max and memory.current", () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-cgroup-test-"));
    try {
      writeFileSync(join(dir, "memory.max"), String(6 * GiB));
      writeFileSync(join(dir, "memory.current"), String(GiB));
      expect(readCgroupMemoryV2(dir)).toEqual({ maxBytes: 6 * GiB, currentBytes: GiB });
      writeFileSync(join(dir, "memory.max"), "max\n");
      expect(readCgroupMemoryV2(dir).maxBytes).toBeNull();
      expect(readCgroupMemoryV2(join(dir, "missing"))).toEqual({ maxBytes: null, currentBytes: null });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("uses the cgroup v2 memory ceiling instead of the host total when lower", () => {
    const profile = hostProfileFromStats({ ...stats, cgroupMemoryMaxBytes: 6 * GiB, cgroupMemoryCurrentBytes: GiB });
    expect(profile.effective_totalmem_bytes).toBe(6 * GiB);
    // cgroup leaves 5GiB headroom; memory total caps at floor(6/3)=2.
    expect(recommendedConcurrency(profile, 8)).toBe(2);
  });

  it("degrades the recommendation under cpu load and memory pressure", () => {
    const busy = hostProfileFromStats({ ...stats, loadavg1: 24, freememBytes: 2 * GiB });
    expect(recommendedConcurrency(busy, 8)).toBe(1);
    const loaded = hostProfileFromStats({ ...stats, loadavg1: 16 });
    expect(recommendedConcurrency(loaded, 8)).toBeLessThan(recommendedConcurrency(hostProfileFromStats(stats), 8));
    const barelyBusy = hostProfileFromStats({ ...stats, loadavg1: 8.5 });
    expect(recommendedConcurrency(barelyBusy, 3)).toBe(recommendedConcurrency(hostProfileFromStats(stats), 3));
  });

  it("never exceeds ready harnesses plus one or the protocol cap", () => {
    const profile = hostProfileFromStats({ ...stats, cores: 64, totalmemBytes: 256 * GiB, freememBytes: 200 * GiB });
    expect(recommendedConcurrency(profile, 1)).toBe(2);
    expect(recommendedConcurrency(profile, 32)).toBe(8);
  });

  it("uses an explicit config pin over the recommendation", () => {
    const profile = hostProfileFromStats(stats);
    expect(capacityDecision(profile, 8, 2)).toMatchObject({ concurrency: 2, source: "config-pin" });
    expect(capacityDecision(profile, 3, undefined)).toMatchObject({ concurrency: 4, recommended: 4, source: "host-profile" });
  });

  it("fails closed to one slot for malformed or zero resource readings", () => {
    const bad = hostProfileFromStats({ cores: 0, totalmemBytes: 0, freememBytes: 0, loadavg1: Number.NaN, cgroupMemoryMaxBytes: null, cgroupMemoryCurrentBytes: null });
    expect(recommendedConcurrency(bad, 0)).toBe(1);
  });
});
