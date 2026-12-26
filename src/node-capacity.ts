/** Host capacity profiling for node worker-slot recommendations (gh-92). */
import { readFileSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { NODE_MAX_CONCURRENCY } from "./node-protocol.js";

const GiB = 1024 ** 3;

export interface HostProfile {
  cores: number;
  totalmem_bytes: number;
  freemem_bytes: number;
  loadavg1: number;
  cgroup_memory_max_bytes: number | null;
  cgroup_memory_current_bytes: number | null;
  effective_totalmem_bytes: number;
  effective_freemem_bytes: number;
}

export interface HostProfileStats {
  cores: number;
  totalmemBytes: number;
  freememBytes: number;
  loadavg1: number;
  cgroupMemoryMaxBytes?: number | null;
  cgroupMemoryCurrentBytes?: number | null;
}

const nonNegativeInt = (value: unknown, fallback = 0) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const nonNegativeNumber = (value: unknown, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
export const clampConcurrency = (value: unknown, cap = NODE_MAX_CONCURRENCY) =>
  Math.max(1, Math.min(cap, nonNegativeInt(value, 1) || 1));

function readCgroupValue(path: string, read: typeof readFileSync): number | null {
  try {
    const raw = read(path, "utf8").trim();
    if (!raw || raw === "max") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
  } catch { return null; }
}

export function readCgroupMemoryV2(root = "/sys/fs/cgroup", read: typeof readFileSync = readFileSync) {
  return {
    maxBytes: readCgroupValue(join(root, "memory.max"), read),
    currentBytes: readCgroupValue(join(root, "memory.current"), read),
  };
}

export function hostProfileFromStats(stats: HostProfileStats): HostProfile {
  const cores = Math.max(1, nonNegativeInt(stats.cores, 1) || 1);
  const hostTotal = nonNegativeInt(stats.totalmemBytes);
  const hostFree = nonNegativeInt(stats.freememBytes);
  const cgroupMax = stats.cgroupMemoryMaxBytes == null ? null : nonNegativeInt(stats.cgroupMemoryMaxBytes);
  const cgroupCurrent = stats.cgroupMemoryCurrentBytes == null ? null : nonNegativeInt(stats.cgroupMemoryCurrentBytes);
  const effectiveTotal = cgroupMax && cgroupMax > 0 ? Math.min(hostTotal, cgroupMax) : hostTotal;
  const cgroupFree = cgroupMax && cgroupMax > 0 && cgroupCurrent != null ? Math.max(0, cgroupMax - cgroupCurrent) : null;
  const effectiveFree = cgroupFree == null ? hostFree : Math.min(hostFree, cgroupFree);
  return {
    cores,
    totalmem_bytes: hostTotal,
    freemem_bytes: hostFree,
    loadavg1: nonNegativeNumber(stats.loadavg1),
    cgroup_memory_max_bytes: cgroupMax,
    cgroup_memory_current_bytes: cgroupCurrent,
    effective_totalmem_bytes: effectiveTotal,
    effective_freemem_bytes: effectiveFree,
  };
}

export function readHostProfile(cgroupRoot = "/sys/fs/cgroup"): HostProfile {
  const cgroup = readCgroupMemoryV2(cgroupRoot);
  return hostProfileFromStats({
    cores: cpus().length,
    totalmemBytes: totalmem(),
    freememBytes: freemem(),
    loadavg1: loadavg()[0] ?? 0,
    cgroupMemoryMaxBytes: cgroup.maxBytes,
    cgroupMemoryCurrentBytes: cgroup.currentBytes,
  });
}

/** Count seats that can actually take agent work; unknown/uninstalled seats are
 *  not capacity. Quota state is deliberately not a permanent capacity reducer —
 *  it is a transient dispatch concern — but unauthenticated seats are dead capacity. */
export function readyHarnessCount(inventory: unknown): number {
  const harnesses = (inventory as { harnesses?: unknown } | null | undefined)?.harnesses;
  if (!Array.isArray(harnesses)) return 0;
  return harnesses.filter((h: any) => h?.installed === true && h?.auth_status === "ready").length;
}

/** gh-92 initial formula: min(floor(cores*1.25), floor(mem_gb/3),
 *  ready_harnesses+1, protocol cap), degraded by current memory pressure and
 *  host load. Less than 4 GiB free sheds one slot; at most 2 GiB free fails
 *  closed to one. Each full core of 1-minute load above the core count also
 *  sheds one slot. Never below one slot. */
export function recommendedConcurrency(profile: HostProfile, readyHarnesses: number, cap = NODE_MAX_CONCURRENCY): number {
  const coreSlots = Math.floor(profile.cores * 1.25);
  const memorySlots = Math.floor(profile.effective_totalmem_bytes / GiB / 3);
  const harnessSlots = Math.max(0, Math.floor(readyHarnesses)) + 1;
  let recommendation = Math.min(coreSlots, memorySlots, harnessSlots, cap);
  const freeGb = profile.effective_freemem_bytes / GiB;
  if (freeGb <= 2) recommendation = 1;
  else if (freeGb < 4) recommendation -= 1;
  const overloadCores = Math.max(0, Math.floor(profile.loadavg1 - profile.cores));
  recommendation -= overloadCores;
  return clampConcurrency(recommendation, cap);
}

export function capacityDecision(profile: HostProfile, readyHarnesses: number, pinnedConcurrency?: number, cap = NODE_MAX_CONCURRENCY) {
  const recommended = recommendedConcurrency(profile, readyHarnesses, cap);
  if (pinnedConcurrency !== undefined) {
    return { concurrency: clampConcurrency(pinnedConcurrency, cap), recommended, source: "config-pin" as const };
  }
  return { concurrency: recommended, recommended, source: "host-profile" as const };
}
