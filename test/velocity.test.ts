import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPolicy, type Policy } from "../src/policy.js";
import { PgStore } from "../src/pstore.js";
import { createScheduler } from "../src/scheduler.js";
import { parseSchedule } from "../src/schedule-policy.js";
import { SqliteStore } from "../src/store.js";
import { initTelemetry } from "../src/telemetry.js";
import { sumUsage } from "../src/usage.js";
import { buildVelocity, formatVelocityDigest, velocityLane, velocitySince, weekStart } from "../src/velocity.js";

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
afterEach(() => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  initTelemetry({ backend: "off" });
  cleanup.splice(0).reverse().forEach(f => f());
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-velocity-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** No policy file: DEFAULT_POLICY, so completion is not DoD-gated. */
const permissive = () => { process.env.UNDERWRIGHT_POLICY = join(tempDir(), "none.json"); };

const NOW = Date.parse("2026-12-23T12:00:00Z"); // Wednesday
const task = (id: string, estimate: string, created_at = "2026-12-01 00:00:00") => ({ id, estimate, created_at });
const priced = (cost_usd: number) => sumUsage([{ cost_usd } as any]);

describe("buildVelocity", () => {
  it("weeks start Monday 00:00 UTC", () => {
    expect(new Date(weekStart(NOW)).toISOString()).toBe("2026-12-21T00:00:00.000Z");
    expect(weekStart(Date.parse("2026-12-21T00:00:00Z"))).toBe(Date.parse("2026-12-21T00:00:00Z"));
    expect(weekStart(Date.parse("2026-12-20T23:59:59Z"))).toBe(Date.parse("2026-12-14T00:00:00Z"));
    expect(velocitySince(NOW, 2)).toBe("2026-12-07T00:00:00.000Z");
  });

  it("classifies automation as sync and agents or people as agent", () => {
    for (const a of ["github-sync", "github-webhook", "github-pr-sync", "github-reconcile-x", "underwright", "sweeper", "uw-watch", "", null]) {
      expect(velocityLane(a), String(a)).toBe("sync");
    }
    for (const a of ["claude@alandennis", "codex@yoga", "alan", "devin_github-sync"]) expect(velocityLane(a), a).toBe("agent");
  });

  it("separates lanes, keeps quiet weeks, and leaves the partial week out of the trend", () => {
    const r = buildVelocity({
      tasks: [task("a", "S"), task("b", "M"), task("c", "L"), task("d", ""), task("open", "")],
      closures: [
        { id: "a", actor: "claude@x", created_at: "2026-12-01 10:00:00" },
        { id: "b", actor: "claude@x", created_at: new Date("2026-12-15T10:00:00Z") },
        { id: "c", actor: "github-sync", created_at: "2026-12-15T11:00:00Z" },
        { id: "d", actor: "codex@y", created_at: "2026-12-22T10:00:00Z" },
        { id: "a", actor: "codex@y", created_at: "2026-11-01T10:00:00Z" }, // before the window
      ],
      usage: { b: priced(10), d: sumUsage([]) },
    }, { nowMs: NOW, weeks: 3 });

    expect(r.weeks.map(w => [w.week, w.partial, w.agent.points, w.sync.points])).toEqual([
      ["2026-11-30", false, 2, 0], ["2026-12-07", false, 0, 0], ["2026-12-14", false, 5, 8], ["2026-12-21", true, 1, 0],
    ]);
    expect(r.trend.agent).toEqual({ latest: 5, baseline: 1, change_pct: 400 });
    expect(r.trend.sync).toEqual({ latest: 8, baseline: 0, change_pct: null });
    expect(r.cycle_days.agent.n).toBe(3);
    expect(r.cycle_days.sync.p50).toBeCloseTo(14.458, 2);
    expect(r.estimation).toEqual({ closed_estimated: 3, closed_total: 4, board_estimated: 3, board_total: 5 });
    // Only priced work enters cost per point.
    expect(r.cost).toEqual({ usd: 10, priced_points: 5, priced_tasks: 1, closed_tasks: 4, usd_per_point: 2 });

    const text = formatVelocityDigest(r);
    expect(text).toContain("| 2026-12-14 | 1 | 5 | 1 | 8 | 13 | claude@x:1 github-sync:1 |");
    expect(text).toContain("2026-12-21 (partial)");
    expect(text).toContain("Estimation coverage: 75% (3/4)");
    expect(text).toContain("$2.00 ($10.00 over 5 pts); 1/4");
  });

  it("reports an empty board without NaN", () => {
    const text = formatVelocityDigest(buildVelocity({ tasks: [], closures: [], usage: {} }, { nowMs: NOW, weeks: 1 }));
    expect(text).not.toMatch(/NaN|undefined|null|Infinity/);
    expect(text).toContain("no priced jobs");
  });
});

/** Same behaviour on both backends; ids are unique so a shared database is fine. */
async function exerciseStore(store: any) {
  permissive();
  const file = join(tempDir(), "t.jsonl");
  initTelemetry({ backend: "file", file });
  const p = `v${Date.now().toString(36)}`;
  await store.createTask({ id: `${p}-agent`, title: "agent", estimate: "M" });
  await store.createTask({ id: `${p}-sync`, title: "sync", estimate: "L" });
  await store.createTask({ id: `${p}-open`, title: "open", estimate: "S" });

  await store.claimTask(`${p}-agent`, "claude@test");
  await store.reportEvidence({ task_id: `${p}-agent`, agent_id: "claude@test", kind: "test_run", exit_code: 0, output: "ok" });
  const job = await store.submitJob({ type: "test", command: "true", agent_id: "claude@test", task_id: `${p}-agent` });
  let leased: any;
  do { leased = await store.nextJob("claude@test", "h"); } while (leased?.id && leased.id !== job.id);
  await store.finishJob(job.id, "done", JSON.stringify({ session_usage: { input_tokens: 10, output_tokens: 5, total_cost_usd: 1.5 } }), "claude@test", leased.lease_token);
  expect(await store.completeTask(`${p}-agent`, "claude@test")).toMatchObject({ completed: `${p}-agent` });
  await store.setTaskStatus(`${p}-sync`, "done", "github-sync");
  await store.setTaskStatus(`${p}-agent`, "done", "github-sync"); // already done: not a second closure

  const data = await store.velocityData(new Date(Date.now() - 3_600_000).toISOString());
  expect(data.closures.filter((c: any) => c.id.startsWith(p)).map((c: any) => [c.id, c.actor]))
    .toEqual([[`${p}-agent`, "claude@test"], [`${p}-sync`, "github-sync"]]);
  expect(data.tasks.filter((t: any) => t.id.startsWith(p))).toHaveLength(3);
  expect(data.usage[`${p}-agent`].cost_usd).toBe(1.5);
  expect((await store.velocityData(new Date(Date.now() + 3_600_000).toISOString())).closures).toEqual([]);

  const metrics = readFileSync(file, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .filter(m => m.name === "task.points_closed" && m.task_id.startsWith(p));
  expect(metrics.map(m => [m.task_id, m.value, m.lane])).toEqual([[`${p}-agent`, 5, "agent"], [`${p}-sync`, 8, "sync"]]);

  const schedule = [{ name: `${p}-digest`, cron: "0 9 * * 1", action: { type: "hook", hook: "velocity-digest", task_id: `${p}-open` } }];
  const monday = weekStart(Date.now()) + 7 * 86_400_000 + 9 * 3_600_000;
  const sched = createScheduler(store, { policy: { dod: {}, enforcement: "observe", schedule } as Policy, now: () => monday });
  expect(await sched.tick(monday)).toHaveLength(1);
  expect(await sched.tick(monday + 30_000)).toEqual([]); // same slot
  const arts = await store.listArtifacts(`${p}-open`);
  expect(arts).toHaveLength(1);
  expect(arts[0]).toMatchObject({ kind: "note", agent_id: "scheduler", title: expect.stringMatching(/^Velocity digest \d{4}-/) });
  expect(arts[0].content).toMatch(/claude@test:\d/);
  expect(arts[0].content).toContain("agent pts | sync done | sync pts");
}

describe("velocity on the stores", () => {
  it("SQLite: closures, usage, metric, and scheduled digest", async () => {
    const store = new SqliteStore(":memory:");
    try { await exerciseStore(store); } finally { store.close(); }
  });

  it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)("Postgres: closures, usage, metric, and scheduled digest", async () => {
    const store = await PgStore.connect(process.env.UNDERWRIGHT_TEST_DATABASE_URL!);
    try { await exerciseStore(store); } finally { await store.close(); }
  }, 30000);
});

describe("velocity-digest hook", () => {
  const run = async (action: Record<string, unknown>, hooks = {}) => {
    const store = new SqliteStore(":memory:");
    cleanup.push(() => store.close());
    const sched = createScheduler(store, {
      policy: { dod: {}, enforcement: "observe", schedule: [{ name: "v", interval: "1h", action: { type: "hook", hook: "velocity-digest", ...action } }] } as Policy,
      now: () => NOW, onError: () => {}, hooks,
    });
    await sched.tick(NOW);
    const firing = store.lastScheduleFiring("v")!;
    return { status: firing.status, detail: JSON.parse(firing.detail!), artifacts: (store as any).db.prepare("SELECT * FROM artifacts").all() };
  };

  it("posts a board-level artifact when no task is designated", async () => {
    const r = await run({});
    expect(r.status).toBe("done");
    expect(r.artifacts).toHaveLength(1);
    expect(r.artifacts[0]).toMatchObject({ id: r.detail.artifact_id, task_id: null });
  });

  it.each([
    [{ task_id: "nope" }, /task nope not found/],
    [{ task_id: 7 }, /task_id must be a non-empty string/],
    [{ weeks: 0 }, /action\.weeks/],
    [{ weeks: "8" }, /action\.weeks/],
  ])("fails the slot and posts nothing for %j", async (action, message) => {
    const r = await run(action);
    expect(r.status).toBe("failed");
    expect(r.detail.error).toMatch(message);
    expect(r.artifacts).toEqual([]);
  });

  it("lets a server-supplied hook of the same name override it", async () => {
    const r = await run({}, { "velocity-digest": () => ({ mine: true }) });
    expect(r.detail).toEqual({ mine: true });
  });

  it("is scheduled weekly in the repo policy", () => {
    const entry = parseSchedule(loadPolicy("underwright.policy.json").schedule).find(e => e.name === "velocity-digest");
    expect(entry?.cron?.expr).toBe("0 9 * * 1");
    expect(entry?.action).toMatchObject({ type: "hook", hook: "velocity-digest" });
  });
});
