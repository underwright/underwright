import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { loadPolicy, type Policy } from "../src/policy.js";
import { cronMatches, parseCron, parseInterval, parseSchedule, ScheduleConfigError } from "../src/schedule-policy.js";
import { createScheduler, dueSlot, startScheduler } from "../src/scheduler.js";

const dirs: string[] = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "uw-sched-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const policy = (schedule: unknown): Policy => ({ dod: {}, enforcement: "observe", schedule });
const at = (iso: string) => Date.parse(iso);
const quiet = () => {};
const events = (store: SqliteStore) => (store.auditLog(500) as any[]).filter(e => e.entity_type === "schedule");

describe("schedule policy parsing", () => {
  it("parses intervals from seconds and duration strings", () => {
    expect(parseInterval(90)).toBe(90);
    expect(parseInterval("10m")).toBe(600);
    expect(parseInterval("2h")).toBe(7200);
    expect(parseInterval("1d")).toBe(86400);
    expect(() => parseInterval("5s")).toThrow(/60s minimum/);
    expect(() => parseInterval("soon")).toThrow(/duration like/);
  });

  it("parses five-field UTC cron with ranges, lists, steps, and Sunday=7", () => {
    const daily = parseCron("0 9 * * *");
    expect(cronMatches(daily, new Date("2026-12-01T09:00:00Z"))).toBe(true);
    expect(cronMatches(daily, new Date("2026-12-01T09:01:00Z"))).toBe(false);
    const steps = parseCron("*/15 8-10 * * 1-5");
    expect(cronMatches(steps, new Date("2026-12-01T08:45:00Z"))).toBe(true); // Tuesday
    expect(cronMatches(steps, new Date("2026-12-06T08:45:00Z"))).toBe(false); // Sunday
    expect(cronMatches(parseCron("0 0 * * 7"), new Date("2026-12-06T00:00:00Z"))).toBe(true);
    // dom and dow both restricted: either matches (Vixie cron).
    const either = parseCron("0 0 1 * 0");
    expect(cronMatches(either, new Date("2026-12-01T00:00:00Z"))).toBe(true);
    expect(cronMatches(either, new Date("2026-12-06T00:00:00Z"))).toBe(true);
    expect(cronMatches(either, new Date("2026-12-02T00:00:00Z"))).toBe(false);
  });

  it("rejects malformed cron with a field-specific message", () => {
    expect(() => parseCron("0 9 * *")).toThrow(/must have 5 fields/);
    expect(() => parseCron("61 9 * * *")).toThrow(/minute field "61": values must be within 0-59/);
    expect(() => parseCron("0 9 * JAN *")).toThrow(/month field "JAN".*names are not supported/);
  });

  it("accepts a valid schedule and skips disabled entries", () => {
    const entries = parseSchedule([
      { name: "digest", cron: "0 9 * * *", action: { type: "digest", to: "human" } },
      { name: "build", interval: "1h", action: { type: "job", job: { type: "build", command: "npm run build" } } },
      { name: "off", interval: 600, enabled: false, action: { type: "groom" } },
    ]);
    expect(entries.map(e => e.name)).toEqual(["digest", "build"]);
    expect(entries[1].interval_seconds).toBe(3600);
    expect(parseSchedule(undefined)).toEqual([]);
  });

  it("collects every problem with its location", () => {
    let err: unknown;
    try {
      parseSchedule([
        { name: "a", cron: "0 9 * * *", interval: "1h", action: { type: "digest" } },
        { name: "a", interval: "1h", action: { type: "digest" } },
        { interval: "1h", action: { type: "explode" } },
        { name: "j", interval: "1h", action: { type: "job", job: { type: "build" } } },
        { name: "h", interval: "1h", action: { type: "hook" } },
      ]);
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ScheduleConfigError);
    const problems = (err as ScheduleConfigError).problems;
    expect(problems).toEqual([
      `schedule[0] "a": exactly one of "cron" or "interval" is required`,
      `schedule[1] "a": duplicate name; schedule names must be unique`,
      `schedule[2]: name is required`,
      expect.stringMatching(/^schedule\[2\]: action.type "explode" is not one of digest, job/),
      `schedule[3] "j": action.job.command is required`,
      `schedule[4] "h": action.hook must name a registered hook`,
    ]);
    expect(() => parseSchedule({ name: "x" })).toThrow(/schedule must be an array/);
    expect(() => parseSchedule([{ name: "h", interval: "1h", action: { type: "hook", hook: "nope" } }], { hooks: ["groom"] }))
      .toThrow(/hook "nope" is not a registered hook/);
  });

  it("loadPolicy validates schedule at load and names the file", () => {
    const file = join(tempDir(), "underwright.policy.json");
    writeFileSync(file, JSON.stringify({ schedule: [{ name: "bad", cron: "0 25 * * *", action: { type: "digest" } }] }));
    expect(() => loadPolicy(file)).toThrow(/underwright\.policy\.json: schedule\[0\] "bad": hour field "25"/);
    writeFileSync(file, JSON.stringify({ schedule: [{ name: "ok", interval: "10m", action: { type: "digest" } }] }));
    expect(loadPolicy(file).schedule).toHaveLength(1);
  });
});

describe("dueSlot", () => {
  it("aligns interval slots to the epoch window", () => {
    const [e] = parseSchedule([{ name: "x", interval: "10m", action: { type: "digest" } }]);
    expect(dueSlot(e, at("2026-12-01T09:04:59Z"), 0)).toBe("every:600s@2026-12-01T09:00:00.000Z");
    expect(dueSlot(e, at("2026-12-01T09:10:00Z"), 0)).toBe("every:600s@2026-12-01T09:10:00.000Z");
  });

  it("finds the matching cron minute since the last tick, with bounded look-back", () => {
    const [e] = parseSchedule([{ name: "x", cron: "0 9 * * *", action: { type: "digest" } }]);
    expect(dueSlot(e, at("2026-12-01T09:00:20Z"), at("2026-12-01T08:59:50Z"))).toBe("cron:0 9 * * *@2026-12-01T09:00:00.000Z");
    // Tick delayed past the minute: still caught.
    expect(dueSlot(e, at("2026-12-01T09:02:00Z"), at("2026-12-01T08:59:50Z"))).toBe("cron:0 9 * * *@2026-12-01T09:00:00.000Z");
    // Not due.
    expect(dueSlot(e, at("2026-12-01T09:05:00Z"), at("2026-12-01T09:04:30Z"))).toBeNull();
    // Long outage: no catch-up beyond the look-back window.
    expect(dueSlot(e, at("2026-12-01T12:00:00Z"), at("2026-12-01T08:00:00Z"))).toBeNull();
  });
});

describe("scheduler firing", () => {
  it("fires digest, job, groom, node_health, and hook actions on cadence and audit-logs each", async () => {
    const store = new SqliteStore(":memory:");
    store.createTask({ id: "t-raw", title: "raw idea", created_by: "h" } as any);
    const hookCalls: string[] = [];
    let now = at("2026-12-01T09:00:10Z");
    const sched = createScheduler(store, {
      policy: policy([
        { name: "daily-digest", cron: "0 9 * * *", action: { type: "digest", to: "human" } },
        { name: "build-check", interval: "1h", action: { type: "job", job: { type: "build", command: "npm run build" } } },
        { name: "groom", interval: "1h", action: { type: "groom" } },
        { name: "nodes", interval: "1h", action: { type: "node_health" } },
        { name: "custom", interval: "1h", action: { type: "hook", hook: "ping", payload: 1 } },
      ]),
      hooks: { ping: ({ slot }) => { hookCalls.push(slot); return { pong: true }; } },
      now: () => now,
      tickMs: 30_000,
      onError: quiet,
    });

    const fired = await sched.tick(now);
    expect(fired.map(f => f.name)).toEqual(["daily-digest", "build-check", "groom", "nodes", "custom"]);

    expect((store.inbox("human") as any[]).some(m => m.from_agent === "scheduler" && /Board digest/.test(m.body))).toBe(true);
    const triage = store.inbox("triage") as any[];
    expect(triage).toHaveLength(1);
    expect(triage[0].body).toMatch(/t-raw raw idea \(missing: estimate, ac_ids\) → groom-t-raw-/);
    const jobs = (store as any).db.prepare("SELECT type, command, agent_id FROM jobs").all();
    expect(jobs).toEqual([{ type: "build", command: "npm run build", agent_id: "scheduler" }]);
    expect(hookCalls).toEqual(["every:3600s@2026-12-01T09:00:00.000Z"]);

    const log = events(store);
    expect(log.filter(e => e.action === "fired").map(e => e.entity_id).sort())
      .toEqual(["build-check", "custom", "daily-digest", "groom", "nodes"]);
    expect(log.filter(e => e.action === "completed")).toHaveLength(5);
    expect(log.every(e => e.actor === "scheduler")).toBe(true);
    expect(store.lastScheduleFiring("custom")).toMatchObject({ status: "done", detail: JSON.stringify({ pong: true }) });

    // Next tick in the same window/minute fires nothing.
    now += 30_000;
    expect(await sched.tick(now)).toEqual([]);
    // Next hour: interval entries fire again, cron does not.
    now = at("2026-12-01T10:00:05Z");
    expect((await sched.tick(now)).map(f => f.name)).toEqual(["build-check", "groom", "nodes", "custom"]);
    store.close();
  });

  it("records a failed outcome without retrying the slot", async () => {
    const store = new SqliteStore(":memory:");
    const errors: unknown[] = [];
    let calls = 0;
    const sched = createScheduler(store, {
      policy: policy([{ name: "flaky", interval: "1h", action: { type: "hook", hook: "boom" } }]),
      hooks: { boom: () => { calls++; throw new Error("kaput"); } },
      onError: e => errors.push(e),
    });
    const t = at("2026-12-01T09:00:00Z");
    expect(await sched.tick(t)).toHaveLength(1);
    expect(await sched.tick(t + 30_000)).toEqual([]);
    expect(calls).toBe(1);
    expect(String(errors[0])).toMatch(/schedule "flaky".*kaput/);
    expect(store.lastScheduleFiring("flaky")).toMatchObject({ status: "failed" });
    expect(events(store).map(e => e.action)).toEqual(expect.arrayContaining(["fired", "failed"]));
    store.close();
  });

  it("fails an unregistered hook at fire time with an audit record", async () => {
    const store = new SqliteStore(":memory:");
    const errors: unknown[] = [];
    const sched = createScheduler(store, {
      policy: policy([{ name: "orphan", interval: "1h", action: { type: "hook", hook: "missing" } }]),
      onError: e => errors.push(e),
    });
    expect(String(errors[0])).toMatch(/hook "missing" is not registered/);
    await sched.tick(at("2026-12-01T09:00:00Z"));
    expect(store.lastScheduleFiring("orphan")).toMatchObject({ status: "failed" });
    store.close();
  });

  it("lets a groom hook override the built-in producer (gh-84 hook point)", async () => {
    const store = new SqliteStore(":memory:");
    const seen: string[] = [];
    const sched = createScheduler(store, {
      policy: policy([{ name: "groom", interval: "1h", action: { type: "groom" } }]),
      hooks: { groom: ({ entry }) => { seen.push(entry.name); return { groomed: 0 }; } },
      onError: quiet,
    });
    await sched.tick(at("2026-12-01T09:00:00Z"));
    expect(seen).toEqual(["groom"]);
    expect(store.inbox("triage")).toEqual([]);
    store.close();
  });
});

describe("gh-588: synthesized groom schedule + dead-config detection", () => {
  const policyWith = (extra: Record<string, unknown>, schedule?: unknown): Policy =>
    ({ dod: {}, enforcement: "observe", schedule, ...extra }) as Policy;

  it("synthesizes a groom entry from sdlc.grooming and fires it on cadence", async () => {
    const store = new SqliteStore(":memory:");
    store.createTask({ id: "t-raw", title: "raw idea", created_by: "h" } as any);
    const sched = createScheduler(store, {
      policy: policyWith({ sdlc: { grooming: { enabled: true, every_minutes: 30 } } }),
      now: () => at("2026-12-01T09:00:10Z"),
      onError: quiet,
    });
    expect(sched.entries).toHaveLength(1);
    expect(sched.entries[0]).toMatchObject({ name: "groom-cadence", interval_seconds: 1800 });
    const fired = await sched.tick(at("2026-12-01T09:00:10Z"));
    expect(fired.map(f => f.name)).toEqual(["groom-cadence"]);
    const triage = store.inbox("triage") as any[];
    expect(triage[0].body).toMatch(/groom-t-raw-/);
    expect(store.lastScheduleFiring("groom-cadence")).toMatchObject({ status: "done" });
    store.close();
  });

  it("synthesizes from lifecycle.groom presence alone (default 60m cadence)", () => {
    const sched = createScheduler(new SqliteStore(":memory:"), {
      policy: policyWith({ lifecycle: { groom: {} } }), onError: quiet,
    });
    expect(sched.entries).toHaveLength(1);
    expect(sched.entries[0]).toMatchObject({ name: "groom-cadence", interval_seconds: 3600 });
  });

  it("an explicit groom schedule entry wins — no synthesis, no double-fire", () => {
    const sched = createScheduler(new SqliteStore(":memory:"), {
      policy: policyWith(
        { sdlc: { grooming: { enabled: true, every_minutes: 30 } } },
        [{ name: "my-groom", interval: "2h", action: { type: "groom" } }],
      ),
      onError: quiet,
    });
    expect(sched.entries.map(e => e.name)).toEqual(["my-groom"]);
    expect(sched.entries[0].interval_seconds).toBe(7200);
  });

  it("does not synthesize when grooming is disabled or unconfigured", () => {
    for (const extra of [
      { sdlc: { grooming: { enabled: false } } },
      { sdlc: { grooming: { enabled: false } }, lifecycle: {} },
      {},
    ]) {
      const sched = createScheduler(new SqliteStore(":memory:"), { policy: policyWith(extra), onError: quiet });
      expect(sched.entries).toEqual([]);
      expect(sched.warnings).toEqual([]);
    }
  });

  it("warns on dead config: sdlc.retro cadence has no retro action type", () => {
    const sched = createScheduler(new SqliteStore(":memory:"), {
      policy: policyWith({ sdlc: { retro: { enabled: true, every_days: 7 } } }),
      onError: quiet,
    });
    expect(sched.warnings).toHaveLength(1);
    expect(sched.warnings[0]).toMatch(/sdlc\.retro.*no "retro" schedule action type/);
  });

  it("warns when grooming blocks exist but nothing enables them", () => {
    const sched = createScheduler(new SqliteStore(":memory:"), {
      policy: policyWith({ sdlc: { grooming: { every_minutes: 60 } } }), // thresholds only, no enabled
      onError: quiet,
    });
    expect(sched.entries).toEqual([]);
    expect(sched.warnings[0]).toMatch(/grooming is configured/);
  });

  it("emits dead_config audit events and console warning from startScheduler", async () => {
    const store = new SqliteStore(":memory:");
    const stderr = vi.spyOn(console, "error").mockImplementation(quiet);
    const stop = startScheduler(store, {
      policy: policyWith({ sdlc: { retro: { enabled: true, every_days: 7 } } }),
      tickMs: 60_000,
      onError: quiet,
      now: () => at("2026-12-01T09:00:10Z"),
    });
    await new Promise(r => setTimeout(r, 30)); // let fire-and-forget store.log land
    await stop();
    const log = (store.auditLog(500) as any[]).filter(e => e.entity_type === "policy" && e.action === "dead_config");
    expect(log).toHaveLength(1);
    expect(log[0].data).toMatch(/sdlc\.retro/);
    expect(stderr.mock.calls.flat().join(" ")).toMatch(/dead policy config: sdlc\.retro/);
    stderr.mockRestore();
    store.close();
  });
});

describe("no double-fire", () => {
  const schedule = [
    { name: "digest", interval: "1h", action: { type: "digest", to: "human" } },
    { name: "daily", cron: "0 9 * * *", action: { type: "hook", hook: "count" } },
  ];

  it("a serve restart in the same slot does not re-fire (durable receipts)", async () => {
    const db = join(tempDir(), "uw.db");
    const t = at("2026-12-01T09:00:10Z");
    let count = 0;
    const hooks = { count: () => { count++; } };

    const s1 = new SqliteStore(db);
    expect((await createScheduler(s1, { policy: policy(schedule), hooks, onError: quiet }).tick(t))).toHaveLength(2);
    s1.close();

    // "Restart": new process state, same database, same slot.
    const s2 = new SqliteStore(db);
    expect(await createScheduler(s2, { policy: policy(schedule), hooks, onError: quiet, now: () => t + 20_000 }).tick(t + 20_000)).toEqual([]);
    expect(count).toBe(1);
    expect((s2.inbox("human") as any[]).filter(m => m.from_agent === "scheduler")).toHaveLength(1);
    expect(events(s2).filter(e => e.action === "fired")).toHaveLength(2);
    s2.close();
  });

  it("overlapping schedulers on one store fire each slot exactly once", async () => {
    const db = join(tempDir(), "uw.db");
    const t = at("2026-12-01T09:00:10Z");
    let count = 0;
    const hooks = { count: async () => { count++; await new Promise(r => setTimeout(r, 5)); } };
    const a = new SqliteStore(db);
    const b = new SqliteStore(db);
    const results = await Promise.all([
      createScheduler(a, { policy: policy(schedule), hooks, onError: quiet }).tick(t),
      createScheduler(b, { policy: policy(schedule), hooks, onError: quiet }).tick(t),
      createScheduler(a, { policy: policy(schedule), hooks, onError: quiet }).tick(t + 1000),
    ]);
    expect(results.flat()).toHaveLength(2);
    expect(count).toBe(1);
    expect(events(a).filter(e => e.action === "fired")).toHaveLength(2);
    a.close(); b.close();
  });

  it("claimScheduleSlot is first-writer-wins", () => {
    const store = new SqliteStore(":memory:");
    expect(store.claimScheduleSlot("x", "slot-1", "scheduler")).toBe(true);
    expect(store.claimScheduleSlot("x", "slot-1", "scheduler")).toBe(false);
    expect(store.claimScheduleSlot("x", "slot-2", "scheduler")).toBe(true);
    expect(events(store).filter(e => e.action === "fired")).toHaveLength(2);
    store.close();
  });
});

describe("startScheduler timer", () => {
  it("is a no-op without a schedule", async () => {
    const store = new SqliteStore(":memory:");
    const stop = startScheduler(store, { policy: policy(undefined) });
    await stop();
    expect(events(store)).toEqual([]);
    store.close();
  });

  it("fires on start and on later ticks from inside the process", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T09:59:50Z"));
    const store = new SqliteStore(":memory:");
    let count = 0;
    const stop = startScheduler(store, {
      policy: policy([{ name: "tick", interval: "1h", action: { type: "hook", hook: "count" } }]),
      hooks: { count: () => { count++; } },
      tickMs: 30_000,
      onError: quiet,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(count).toBe(1); // 09:00 window, fired at startup
    await vi.advanceTimersByTimeAsync(30_000); // 10:00:20 — new window
    expect(count).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000); // same window
    expect(count).toBe(2);
    await stop();
    store.close();
  });
});
