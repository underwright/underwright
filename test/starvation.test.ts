import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { connectFreshPg } from "./helpers/pg-fresh.js";
import type { IStore } from "../src/istore.js";
import type { Policy } from "../src/policy.js";
import { checkStarvation, detectStarvation, getStarvationPolicy, startStarvationMonitor } from "../src/starvation.js";

const HOUR = 3_600_000;
const base = (extra: Record<string, unknown> = {}): Policy => ({ dod: {}, enforcement: "observe", ...extra } as Policy);
const snap = (over: Partial<Parameters<typeof detectStarvation>[0]> = {}) => ({
  window_hours: 6, eligible: 3, blocked: 0, jobs_done: 0, jobs_failed: 0, nodes_approved: 2, nodes_capable: 2, ...over,
});

function fakeFetch() {
  const calls: { url: string; method: string; body: any }[] = [];
  const impl = (async (url: any, init: any = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  return { calls, impl };
}

beforeEach(() => { vi.stubEnv("UNDERWRIGHT_POLICY", "/tmp/uw-starvation-no-policy.json"); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("starvation policy", () => {
  it("defaults on with a 6h window and falls back to the human_notify webhook", () => {
    expect(getStarvationPolicy(base())).toEqual({
      enabled: true, window_hours: 6, cooldown_hours: 6, check_minutes: 10,
      webhook_url: null, heartbeat_url: null, notify_agent: "human",
    });
    expect(getStarvationPolicy(base({ human_notify: "https://ntfy.sh/uw" })).webhook_url).toBe("https://ntfy.sh/uw");
    expect(getStarvationPolicy(base({
      human_notify: "https://ntfy.sh/uw",
      starvation: { window_hours: 2, webhook_url: "https://sms.example/hook", heartbeat_url: "https://hc-ping.com/abc", enabled: false },
    }))).toMatchObject({ enabled: false, window_hours: 2, webhook_url: "https://sms.example/hook", heartbeat_url: "https://hc-ping.com/abc" });
  });
});

describe("detectStarvation", () => {
  it("is not starved when a job completed or there is no demand", () => {
    expect(detectStarvation(snap({ jobs_done: 1 })).starved).toBe(false);
    expect(detectStarvation(snap({ eligible: 0, blocked: 0 })).starved).toBe(false);
  });

  it("breaks the reason down", () => {
    expect(detectStarvation(snap({ eligible: 0, blocked: 4 })).reasons).toEqual(["no-eligible"]);
    expect(detectStarvation(snap({ nodes_capable: 0 })).reasons).toEqual(["no-capable-node"]);
    expect(detectStarvation(snap({ jobs_failed: 7 })).reasons).toEqual(["all-failing"]);
    expect(detectStarvation(snap()).reasons).toEqual(["stalled"]);
    const v = detectStarvation(snap({ nodes_capable: 0, jobs_failed: 2 }));
    expect(v.reasons).toEqual(["no-capable-node", "all-failing"]);
    expect(v.text).toContain("CRITICAL fleet starved");
    expect(v.text).toContain("0/2 approved nodes polling");
  });
});

function contract(open: () => Promise<IStore>) {
  let store: IStore;
  beforeEach(async () => { store = await open(); });
  afterEach(async () => { await store.close(); });

  it("alerts out-of-band once per cooldown, pings the heartbeat, then announces recovery", async () => {
    await store.createTask({ title: "waiting work" });
    await store.log("job", "j-old", "failed", "node-1", {});
    const policy = base({ starvation: { webhook_url: "https://alerts.example/hook", heartbeat_url: "https://hc.example/ping" } });
    const f = fakeFetch();
    const now = Date.now();

    const first = await checkStarvation(store, policy, f.impl, now);
    expect(first.action).toBe("alerted");
    expect(first.verdict.reasons).toEqual(["no-capable-node", "all-failing"]);
    expect(f.calls[0]).toMatchObject({ url: "https://hc.example/ping", method: "GET" });
    expect(f.calls[1]).toMatchObject({ url: "https://alerts.example/hook", method: "POST" });
    expect(f.calls[1].body).toMatchObject({ event: "fleet_starved", severity: "critical", reasons: ["no-capable-node", "all-failing"], eligible: 1, jobs_done: 0, jobs_failed: 1 });
    expect((await store.inbox("human")).map(m => m.body).join("\n")).toContain("CRITICAL fleet starved");

    // Within cooldown: no second alert.
    const again = await checkStarvation(store, policy, f.impl, now + 1000);
    expect(again.action).toBe("suppressed");
    expect(f.calls.filter(c => c.method === "POST")).toHaveLength(1);

    // After cooldown: re-alert.
    expect((await checkStarvation(store, policy, f.impl, now + 7 * HOUR)).action).toBe("alerted");

    // A completed job ends the outage.
    await store.log("job", "j-new", "done", "node-1", {});
    const rec = await checkStarvation(store, policy, f.impl, Date.now());
    expect(rec.action).toBe("recovered");
    expect(f.calls.at(-1)!.body).toMatchObject({ event: "fleet_recovered" });
    expect((await checkStarvation(store, policy, f.impl, Date.now())).action).toBe("none");
  });

  it("ignores job outcomes older than the window", async () => {
    await store.createTask({ title: "waiting work" });
    await store.log("job", "j1", "done", "node-1", {});
    const f = fakeFetch();
    const ok = await checkStarvation(store, base(), f.impl, Date.now());
    expect(ok.verdict.starved).toBe(false);
    const later = await checkStarvation(store, base(), f.impl, Date.now() + 7 * HOUR);
    expect(later.verdict.starved).toBe(true);
    expect(later.webhook).toMatchObject({ sent: false, reason: "no webhook configured" });
  });
}

describe("SQLite starvation monitor", () => {
  let dir: string;
  contract(async () => {
    dir = mkdtempSync(join(tmpdir(), "uw-starve-"));
    return new SqliteStore(join(dir, "db.sqlite")) as unknown as IStore;
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("startStarvationMonitor ticks immediately and skips when disabled", async () => {
    dir = mkdtempSync(join(tmpdir(), "uw-starve-"));
    const store = new SqliteStore(join(dir, "db.sqlite")) as unknown as IStore;
    await store.createTask({ title: "waiting" });
    const f = fakeFetch();
    const stop = startStarvationMonitor(store, { intervalMs: 60_000, fetchImpl: f.impl, loadPolicy: () => base({ starvation: { heartbeat_url: "https://hc.example/p" } }) });
    await stop();
    expect(f.calls.map(c => c.url)).toEqual(["https://hc.example/p"]);
    expect((await store.auditLog(10)).some((e: any) => e.action === "starvation_alert")).toBe(true);

    const g = fakeFetch();
    const stop2 = startStarvationMonitor(store, { intervalMs: 60_000, fetchImpl: g.impl, loadPolicy: () => base({ starvation: { enabled: false, heartbeat_url: "https://hc.example/p" } }) });
    await stop2();
    expect(g.calls).toEqual([]);
    await store.close();
  });
});

describe.skipIf(!process.env.DATABASE_URL)("Postgres fleetActivity", () => {
  // Shared database: assert deltas, not absolute counts.
  it("counts job outcomes in the window and tracks the latest alert state", async () => {
    const store = await connectFreshPg(process.env.DATABASE_URL!);
    try {
      const since = new Date(Date.now() - HOUR).toISOString();
      const before = await store.fleetActivity(since);
      await store.log("job", `j-${Date.now()}`, "done", "node-1", {});
      await store.log("job", `j-${Date.now()}`, "failed", "node-1", {});
      await store.log("fleet", "starvation", "starvation_alert", "starvation-monitor", {});
      const after = await store.fleetActivity(since);
      expect(after.jobs_done - before.jobs_done).toBe(1);
      expect(after.jobs_failed - before.jobs_failed).toBe(1);
      expect(after.last_action).toBe("starvation_alert");
      expect(Date.parse(after.last_at!)).toBeGreaterThan(Date.now() - 60_000);
      expect((await store.fleetActivity(new Date(Date.now() + HOUR).toISOString())).jobs_done).toBe(0);
    } finally { await store.close(); }
  });
});
