/** gh-253: HTTP serve wedge hardening.
 *  - board()/listTasks() dependency lookup is batched (2 queries total, not
 *    2 per task) with output identical to the per-task shape;
 *  - slow synchronous queries are logged with the query shape;
 *  - the event-loop watchdog fires when the loop is wedged synchronously. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SqliteStore } from "../src/store.js";
import { startLoopWatch } from "../src/loopwatch.js";
import { rmSync } from "node:fs";

const DB = "/tmp/uw-test-gh253.db";
let store: SqliteStore;

beforeEach(() => {
  rmSync(DB, { force: true });
  rmSync(`${DB}-wal`, { force: true });
  rmSync(`${DB}-shm`, { force: true });
  process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
  store = new SqliteStore(DB);
});
afterEach(() => store.close());

function seedTasks(n: number, withDeps = false) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(store.createTask({ title: `t${i}` }).id);
  if (withDeps) {
    // chain: t1 depends on t0, t2 on t1, ...
    for (let i = 1; i < n; i++) store.updateTask(ids[i], { blocked_by: [ids[i - 1]] }, "test");
  }
  return ids;
}

describe("gh-253 batched dependency lookups", () => {
  it("board() returns identical dependency shape for chained tasks", () => {
    const ids = seedTasks(5, true);
    const board = store.board();
    const rows = board.tasks as any[];
    expect(rows).toHaveLength(5);
    const t1 = rows.find(r => r.id === ids[1]);
    const t0 = rows.find(r => r.id === ids[0]);
    expect(t1.blocked_by).toEqual([ids[0]]);
    expect(t1.unfinished_blockers).toEqual([ids[0]]);
    expect(t1.status).toBe("blocked"); // open + unfinished blockers => blocked
    expect(t0.blocks).toEqual([ids[1]]);
    expect(t0.status).toBe("open");
    expect(t0.unfinished_blockers).toEqual([]);
  });

  it("listTasks() matches board() dependency derivation", () => {
    const ids = seedTasks(4, true);
    const listed = store.listTasks() as any[];
    const board = store.board().tasks as any[];
    for (const id of ids) {
      const l = listed.find(r => r.id === id);
      const b = board.find(r => r.id === id);
      expect(l.blocked_by).toEqual(b.blocked_by);
      expect(l.blocks).toEqual(b.blocks);
      expect(l.unfinished_blockers).toEqual(b.unfinished_blockers);
      expect(l.status).toBe(b.status);
    }
  });

  it("satisfied blockers do not block; done dependencies vanish from unfinished", () => {
    const ids = seedTasks(3, true);
    store.claimTask(ids[0], "test-agent");
    store.reportEvidence({ task_id: ids[0], agent_id: "test-agent", kind: "test_run", summary: "done" });
    store.completeTask(ids[0], "test-agent");
    const board = store.board().tasks as any[];
    const t1 = board.find(r => r.id === ids[1]);
    expect(t1.unfinished_blockers).toEqual([]);
    expect(t1.status).toBe("open");
  });

  it("scales without per-task queries: 150 tasks board() completes fast", () => {
    seedTasks(150, true);
    const t0 = Date.now();
    const board = store.board();
    const ms = Date.now() - t0;
    expect(board.tasks).toHaveLength(150);
    // N+1 was ~600 prepares+roundtrips; the batch is 2 grouped queries.
    // Generous ceiling for CI noise — the N+1 shape was measured >10x this.
    expect(ms).toBeLessThan(500);
  });
});

describe("gh-253 slow query logging", () => {
  it("logs the query shape when a synchronous read exceeds the threshold", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Force the log path with a zero-ish threshold by monkeypatching Date.now
    // would be brittle; instead directly exercise timedRead through a big IN batch.
    // The log contract: starts with the marker and includes ms + sql shape.
    (store as any).timedRead("all", "SELECT 1", []);
    // fast query: no log
    expect(spy.mock.calls.filter(c => String(c[0]).includes("slow query"))).toHaveLength(0);
    // simulate slow: patch Date.now to jump 600ms inside the query
    const realNow = Date.now;
    let calls = 0;
    vi.spyOn(Date, "now").mockImplementation(() => {
      calls += 1;
      return realNow() + (calls === 2 ? 600 : 0); // second read (the finally) jumps
    });
    (store as any).timedRead("all", "SELECT 1", []);
    vi.restoreAllMocks();
    const slowLogs = spy.mock.calls.filter(c => String(c[0]).includes("slow query"));
    expect(slowLogs.length).toBeGreaterThanOrEqual(1);
    expect(String(slowLogs[0][0])).toMatch(/slow query: \d+ms — SELECT 1/);
    spy.mockRestore();
  });
});

describe("gh-253 event-loop watchdog", () => {
  it("fires when the loop is wedged synchronously and reports recovery", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = startLoopWatch(50, 20); // tight thresholds for the test
    // wedge the loop synchronously for ~150ms — the 20ms check timer cannot fire
    const end = Date.now() + 150;
    while (Date.now() < end) { /* busy */ }
    // let the watchdog timer fire now that the loop is free
    await new Promise(r => setTimeout(r, 80));
    stop();
    const stalls = spy.mock.calls.filter(c => String(c[0]).includes("event-loop stall"));
    expect(stalls.length).toBeGreaterThanOrEqual(1);
    expect(String(stalls[0][0])).toMatch(/drift=\d+ms/);
    spy.mockRestore();
  });

  it("does not fire during normal operation", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = startLoopWatch(2000, 50);
    await new Promise(r => setTimeout(r, 120));
    stop();
    expect(spy.mock.calls.filter(c => String(c[0]).includes("event-loop stall"))).toHaveLength(0);
    spy.mockRestore();
  });
});
