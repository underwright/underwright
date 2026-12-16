import { expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { scanSource, scanTree } from "../scripts/oss-boundary.mjs";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

it("declares only the reviewed OSS public entrypoints", () => {
  expect(pkg.exports).toEqual({
    ".": { types: "./dist/server.d.ts", import: "./dist/server.js" },
    "./istore": { types: "./dist/istore.d.ts", import: "./dist/istore.js" },
    "./schema": { types: "./dist/schema.d.ts", import: "./dist/schema.js" },
    // gh-574: the CapacityProvider seam pro registers through
    "./capacity": { types: "./dist/capacity.d.ts", import: "./dist/capacity.js" },
    "./seats": { types: "./dist/seats.d.ts", import: "./dist/seats.js" },
  });
});

it("does not bundle Pro packages or premium implementation modules", () => {
  expect(pkg.license).toBe("Apache-2.0");
  expect(Object.keys(pkg.dependencies)).not.toContain("underwright-pro");
  const files = readdirSync(new URL("src/", root));
  expect(files.filter(name => /^(?:ha|serve-ha|license|entitlement|sso|rbac|tenant|org-analytics)(?:[.-]|$)/i.test(name))).toEqual([]);
  for (const file of files.filter(name => name.endsWith(".ts"))) {
    const source = readFileSync(new URL(`src/${file}`, root), "utf8");
    expect(source, file).not.toMatch(/(?:from\s*|import\s*\(|require\s*\()\s*["']underwright-pro(?:[/'"])/);
  }
});

// The boundary gate (gh-277, ADR-0015): no working Pro implementation code in
// this repo — not on main, not in branches, not in PRs ("not even in
// transit"). Stubs, interfaces, and seams that throw not-implemented or
// delegate to injected callbacks are the only allowed form. CI runs the same
// scan via `node scripts/oss-boundary.mjs`.

const WORKING_HA = `
import postgres from "postgres";
export class HaController {
  private currentState: string = "standby";
  private timer: ReturnType<typeof setInterval> | null = null;
  async start(sql: postgres.Sql): Promise<void> {
    const leader = await sql\`SELECT generation FROM uw_cp_leader WHERE domain_id = 'd'\`;
    if (leader.length && leader[0].holder_id === "me") this.currentState = "active";
    this.timer = setInterval(() => this.tick(), 5000);
  }
  private tick() { this.currentState = "active"; }
}`;

const WORKING_HA_RENAMED = `
export async function pollForControl(sql: { unsafe(q: string): Promise<unknown[]> }) {
  const rows = await sql.unsafe("SELECT generation, holder_id FROM uw_cp_leader");
  return rows.length ? rows[0] : null;
}`;

const HA_STUB_THROWS = `
export interface HaReadiness { ready: boolean; state: "standby" | "active" }
export interface HaDeps { acquire(domain: string): Promise<HaReadiness> }
export class HaController {
  constructor(private readonly deps: HaDeps) {}
  start(): Promise<void> {
    throw new Error("not implemented: HA/failover is a Pro feature (underwright-pro)");
  }
}`;

const HA_STUB_DELEGATES = `
export interface LeaderOps { holder(domain: string): Promise<string | null> }
export class LeaderClient {
  constructor(private readonly ops: LeaderOps) {}
  holder(domain: string) { return this.ops.holder(domain); }
}`;

const HA_SEAM_TYPES = `
export type HaState = "standby" | "acquiring" | "active" | "draining";
export interface HaSeam {
  readiness(): Promise<{ ready: boolean; state: HaState }>;
}
export const HA_FEATURE_FLAG = "ha-failover";`;

const WORKING_LICENSE = `
export function verifyLicenseKey(key: string, secret: string): { ok: boolean } {
  const [payload, sig] = key.split(".");
  const expected = require("crypto").createHmac("sha256", secret).update(payload).digest();
  if (!crypto.timingSafeEqual(Buffer.from(sig), expected)) throw new LicenseError("bad license key");
  return { ok: true };
}`;

const COMMENT_MENTION_OK = `
// HA, SSO/RBAC, tenancy and org analytics land in underwright-pro — never here.
export function add(a: number, b: number): number { return a + b; }`;

const OSS_FAILOVER_OK = `
/** Seat-quota failover: a dead seat's job is resubmitted onto the next seat. */
export function failoverEnv(env: Record<string, unknown>, deadSeat: string, nextSeat: string) {
  return { ...env, UW_SEATS_TRIED: deadSeat, UW_SEAT: nextSeat };
}`;

it("boundary gate: tree contains no working Pro implementation code", () => {
  const { violations, scanned } = scanTree(root.pathname);
  expect(scanned).toBeGreaterThan(0);
  expect(violations.map(v => `${v.path}: ${v.signals.join(",")} :: ${v.problems.join(" | ")}`)).toEqual([]);
});

it("boundary gate: rejects a working HA implementation", () => {
  const r = scanSource("src/ha.ts", WORKING_HA);
  expect(r.flagged).toBe(true);
  expect(r.stub).toBe(false);
  expect(r.problems.length).toBeGreaterThan(0);
});

it("boundary gate: catches pro code hiding under a neutral file name", () => {
  const r = scanSource("src/coordination.ts", WORKING_HA_RENAMED);
  expect(r.flagged).toBe(true);
  expect(r.signals).toContain("ha/leader-election");
  expect(r.stub).toBe(false);
});

it("boundary gate: handles omitted elements in array binding patterns", () => {
  const r = scanSource("src/leader.ts", `
    export function currentLeader([, leader]: [string, () => string]) {
      return leader();
    }
  `);
  expect(r.flagged).toBe(true);
  expect(r.stub).toBe(true);
});

it("boundary gate: rejects working license enforcement", () => {
  const r = scanSource("src/feature-flags.ts", WORKING_LICENSE);
  expect(r.flagged).toBe(true);
  expect(r.signals).toContain("license-enforcement");
  expect(r.stub).toBe(false);
});

it("boundary gate: allows a stub that throws not-implemented", () => {
  const r = scanSource("src/ha.ts", HA_STUB_THROWS);
  expect(r.flagged).toBe(true);
  expect(r.stub).toBe(true);
});

it("boundary gate: allows a stub that delegates to injected callbacks", () => {
  const r = scanSource("src/leader.ts", HA_STUB_DELEGATES);
  expect(r.flagged).toBe(true);
  expect(r.stub).toBe(true);
});

it("boundary gate: allows a types-only seam", () => {
  const r = scanSource("src/ha.ts", HA_SEAM_TYPES);
  expect(r.flagged).toBe(true);
  expect(r.stub).toBe(true);
});

it("boundary gate: comments naming pro features do not flag a file", () => {
  expect(scanSource("src/math.ts", COMMENT_MENTION_OK).flagged).toBe(false);
});

it("boundary gate: OSS seat-quota failover is not a pro signal", () => {
  expect(scanSource("src/seats.ts", OSS_FAILOVER_OK).flagged).toBe(false);
});
