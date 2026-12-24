import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  governedProbe, governedSpawnOk, governedWhich,
  probeTelemetry, resetProbeCache,
  PROBE_TTL_MS,
} from "../src/probe-cache.js";

const dirs: string[] = [];
function fakeBin(dir: string, name: string, exitCode = 0): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nexit ${exitCode}\n`);
  chmodSync(path, 0o755);
  return path;
}
function freshPathEnv(): string {
  const d = mkdtempSync(join(tmpdir(), "uw-probe-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  resetProbeCache();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("governedWhich", () => {
  it("caches a hit per (exe, PATH) — second call does not rescan", () => {
    const pathEnv = freshPathEnv();
    fakeBin(pathEnv, "myexe");
    expect(governedWhich("myexe", pathEnv)).toBe(join(pathEnv, "myexe"));
    const before = probeTelemetry();
    expect(governedWhich("myexe", pathEnv)).toBe(join(pathEnv, "myexe"));
    const after = probeTelemetry();
    expect(after.probes).toBe(before.probes);       // no new probe
    expect(after.hits).toBe(before.hits + 1);       // served from cache
  });

  it("expires the entry after the TTL and re-probes", () => {
    const pathEnv = freshPathEnv();
    fakeBin(pathEnv, "myexe");
    let t = 1_000_000;
    const gate = { now: () => t, loadavg: () => [0], freemem: () => 1e9, totalmem: () => 1e10 };
    governedWhich("myexe", pathEnv, gate);
    t += PROBE_TTL_MS + 1;
    governedWhich("myexe", pathEnv, gate);
    expect(probeTelemetry().probes).toBe(2);
  });

  it("keeps a miss inside its backoff window instead of rescanning", () => {
    const pathEnv = freshPathEnv();
    let t = 1_000_000;
    const gate = { now: () => t };
    expect(governedWhich("absent", pathEnv, gate)).toBeNull();
    t += 500;  // inside the first backoff window
    expect(governedWhich("absent", pathEnv, gate)).toBeNull();
    expect(probeTelemetry().probes).toBe(1); // suppressed, not re-probed
  });

  it("serves the stale answer under load rather than probing", () => {
    const pathEnv = freshPathEnv();
    fakeBin(pathEnv, "myexe");
    let t = 1_000_000;
    governedWhich("myexe", pathEnv, { now: () => t });
    t += PROBE_TTL_MS + 1; // entry stale; a fresh probe would run normally
    const shed = { now: () => t, loadavg: () => [10_000], freemem: () => 1e9, totalmem: () => 1e10 };
    expect(governedWhich("myexe", pathEnv, shed)).toBe(join(pathEnv, "myexe"));
    expect(probeTelemetry().deferred).toBe(1);
    expect(probeTelemetry().probes).toBe(1); // shed, not spawned
  });
});

describe("governedSpawnOk", () => {
  it("caches a passing probe — no respawn within the TTL", () => {
    const pathEnv = freshPathEnv();
    fakeBin(pathEnv, "probeok");
    expect(governedSpawnOk("probeok", ["--version"], { pathEnv })).toBe(true);
    const before = probeTelemetry().probes;
    expect(governedSpawnOk("probeok", ["--version"], { pathEnv })).toBe(true);
    expect(probeTelemetry().probes).toBe(before);
  });

  it("backs off after a failing probe instead of hot-retrying", () => {
    const pathEnv = freshPathEnv();
    fakeBin(pathEnv, "probefail", 1);
    let t = 5_000_000;
    expect(governedSpawnOk("probefail", [], { pathEnv, now: () => t })).toBe(false);
    t += 500;
    expect(governedSpawnOk("probefail", [], { pathEnv, now: () => t })).toBe(false);
    const s = probeTelemetry();
    expect(s.probes).toBe(1);
    expect(s.failures).toBe(1);
  });

  it("isolates results by PATH fingerprint", () => {
    const p1 = freshPathEnv(); fakeBin(p1, "shared");
    const p2 = freshPathEnv();
    expect(governedSpawnOk("shared", [], { pathEnv: p1 })).toBe(true);
    expect(governedSpawnOk("shared", [], { pathEnv: p2 })).toBe(false);
  });
});

describe("governedProbe", () => {
  it("single-flights concurrent identical probes", async () => {
    let calls = 0;
    const fn = async () => { calls += 1; await new Promise((r) => setTimeout(r, 20)); return "ok"; };
    const [a, b] = await Promise.all([governedProbe("k1", fn), governedProbe("k1", fn)]);
    expect(a).toBe("ok");
    expect(b).toBe("ok");
    expect(calls).toBe(1);
  });

  it("bounds concurrency across distinct keys", async () => {
    let running = 0, peak = 0;
    const fn = async () => { running += 1; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 10)); running -= 1; return 1; };
    await Promise.all(Array.from({ length: 6 }, (_, i) => governedProbe(`distinct-${i}`, fn)));
    expect(peak).toBeLessThanOrEqual(2);
  });
});
