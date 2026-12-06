/** gh-71: lease-sweeper steps run in IMMEDIATE (write-locked) transactions on
 *  the shared control plane. When one outlasts busy_timeout, every stdio MCP
 *  writer fails with `database is locked`. Root causes:
 *   - sweepIdleDispatches recomputed the agent workload pool (full events
 *     scans) once per stale next-task message — minutes on a mail backlog;
 *   - reconcileInReview's undelivered predicate scanned evidence/artifacts
 *     per in_review task (no task_id index) — ~2 s per tick at 300 tasks.
 *  These tests pin the plan shape, the per-sweep pool, and a timing bound. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteStore, SQLITE_BUSY_TIMEOUT_MS } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { moveClaimWorkload } from "../src/dispatcher.js";
import { undeliveredSql } from "../src/delivery.js";
// Same fixture the benchmark (scripts/bench-gh-71.mjs) uses.
// @ts-expect-error — plain .mjs script, no type declarations
import { seedBoard } from "../scripts/bench-gh-71.mjs";

const basePolicy = {
  dod: { default: { evidence: ["test_run"] } },
  enforcement: "observe",
  dor: { require_type: true, require_ac_ids: true, require_estimate: true },
  dispatcher: { enabled: true, max_tasks_per_agent: 0, idle_minutes: 0 },
};

let dir: string;
let oldPolicy: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "uw-gh71-"));
  const policyPath = join(dir, "policy.json");
  writeFileSync(policyPath, JSON.stringify(basePolicy));
  oldPolicy = process.env.UNDERWRIGHT_POLICY;
  process.env.UNDERWRIGHT_POLICY = policyPath;
});
afterEach(() => {
  if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = oldPolicy;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("moveClaimWorkload", () => {
  it("credits the new holder and debits a replaced holder", () => {
    const pool = [{ id: "a", workload: 1 }, { id: "b", workload: 0 }];
    moveClaimWorkload(pool, "b", "a");
    expect(pool).toEqual([{ id: "a", workload: 0 }, { id: "b", workload: 1 }]);
    moveClaimWorkload(pool, "b", "b"); // re-claim by the same holder: no change
    moveClaimWorkload(pool, "zzz", null); // unknown agent: no change, no throw
    expect(pool).toEqual([{ id: "a", workload: 0 }, { id: "b", workload: 1 }]);
  });
});

describe("sqlite sweep plans (gh-71)", () => {
  function plan(db: Database.Database, sql: string, ...params: unknown[]) {
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
      .map(r => r.detail).join("\n");
  }

  it("reconcileInReview's undelivered predicate seeks evidence/artifacts by task", () => {
    const store = new SqliteStore(join(dir, "plan.db"));
    const db = (store as any).db as Database.Database;
    const p = plan(db, `SELECT t.id FROM tasks t WHERE t.status='in_review' AND ${undeliveredSql("sqlite")}`);
    expect(p).not.toMatch(/SCAN (e|e2|a)\b/);
    expect(p).toMatch(/evidence_task_created/);
    expect(p).toMatch(/artifacts_task_kind/);
    store.close();
  });

  it("recentActorIds and agentWorkload use indexes, not full audit-log scans", () => {
    const store = new SqliteStore(join(dir, "plan.db"));
    const db = (store as any).db as Database.Database;
    const recent = plan(db, `SELECT DISTINCT actor FROM events
       WHERE created_at >= ? AND datetime(created_at) > datetime('now', ?)
         AND action IN ('claimed','released','completed','progress','evidence','artifact')`, "2026-01-01", "-60 minutes");
    expect(recent).not.toMatch(/SCAN events\b(?! USING)/);
    const workload = plan(db,
      "SELECT COUNT(DISTINCT entity_id) AS n FROM events WHERE entity_type='task' AND action='completed' AND actor=?", "x");
    expect(workload).toMatch(/COVERING INDEX events_actor_action/);
    store.close();
  });

  it("sets an explicit busy timeout on the connection", () => {
    const store = new SqliteStore(join(dir, "busy.db"));
    const db = (store as any).db as Database.Database;
    expect(db.pragma("busy_timeout", { simple: true })).toBe(SQLITE_BUSY_TIMEOUT_MS);
    expect(SQLITE_BUSY_TIMEOUT_MS).toBeGreaterThan(5000);
    store.close();
  });

  it("computes the workload pool once per idle sweep, not once per stale message", () => {
    const path = join(dir, "pool.db");
    new SqliteStore(path).close();
    seedBoard(path, 0.05); // 1000 stale next-task messages, 7.5k events
    const store = new SqliteStore(path);
    const spy = vi.spyOn(store as any, "knownAgentWorkloads");
    const t0 = performance.now();
    const res = store.sweepIdleDispatches() as { reassigned: string[]; logged: string[] };
    const ms = performance.now() - t0;
    expect(res.reassigned.length + res.logged.length).toBeGreaterThan(0);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    expect(ms).toBeLessThan(2000);
    store.close();
  });

  it("keeps every sweep step under a second at production board scale", () => {
    const path = join(dir, "big.db");
    new SqliteStore(path).close();
    seedBoard(path, 0.5); // ~150 in_review, 75k events, 10k messages
    const store = new SqliteStore(path);
    const steps: [string, () => unknown][] = [
      ["sweepExpiredClaims", () => store.sweepExpiredClaims()],
      ["sweepIdleDispatches", () => store.sweepIdleDispatches()],
      ["sweepExpiredNodeJobs", () => store.sweepExpiredNodeJobs()],
      ["sweepClosedTaskJobs", () => store.sweepClosedTaskJobs()],
      ["reconcileInReview", () => store.reconcileInReview("sweeper")],
    ];
    const timings: Record<string, number> = {};
    for (const [name, fn] of steps) {
      const t0 = performance.now();
      fn();
      timings[name] = Math.round(performance.now() - t0);
    }
    for (const [name, ms] of Object.entries(timings)) expect(ms, `${name} held the write lock ${ms}ms`).toBeLessThan(1000);
    store.close();
  }, 120_000);
});

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} idle sweep workload parity (gh-71)`, () => {
    let store: IStore;
    beforeEach(async () => {
      store = backend === "sqlite"
        ? new SqliteStore(join(dir, "parity.db"))
        : await PgStore.connect(process.env.DATABASE_URL!);
    });
    afterEach(async () => { await store.close(); });

    it("spreads a stale backlog across agents as a fresh recompute would", async () => {
      const ready = (title: string) => store.createTask({ title, ac_ids: ["ac"], type: "feature", estimate: "S", severity: "normal" });
      // Warm two interactive candidates (recent claim/release activity).
      const warm = await ready(`gh71-warm-${Date.now()}`);
      for (const agent of ["gh71-b@host", "gh71-c@host"]) {
        await store.claimTask(warm.id, agent);
        await store.releaseTask(warm.id, agent);
      }
      const tasks = [];
      for (let i = 0; i < 3; i++) {
        const t = await ready(`gh71-backlog-${i}-${Date.now()}`);
        tasks.push(t.id);
        await store.sendMessage("gh71-a@host", "dispatcher", `your next task: ${t.id}`, t.id);
      }
      const res = await store.sweepIdleDispatches() as { reassigned: string[] };
      for (const id of tasks) expect(res.reassigned).toContain(id);
      const holders = await Promise.all(tasks.map(async id => (await store.getTask(id)).claim?.agent_id));
      const count = (a: string) => holders.filter(h => h === a).length;
      // Per-sweep pool must track claims it hands out: 2/1 split, not 3/0.
      expect(count("gh71-b@host") + count("gh71-c@host")).toBe(3);
      expect(Math.abs(count("gh71-b@host") - count("gh71-c@host"))).toBe(1);
    });
  });
}
