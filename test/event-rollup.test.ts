import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { buildEventRollup, parseUtcInstant, resolveRollupWindow } from "../src/rollup.js";

describe("rollup window helpers (gh-655)", () => {
  it("reads offset-less bounds as UTC, never local time", () => {
    expect(parseUtcInstant("2030-01-02")!.toISOString()).toBe("2030-01-02T00:00:00.000Z");
    expect(parseUtcInstant("2030-01-02 05:30:00")!.toISOString()).toBe("2030-01-02T05:30:00.000Z");
    expect(parseUtcInstant("2030-01-02T05:30:00+02:00")!.toISOString()).toBe("2030-01-02T03:30:00.000Z");
    expect(parseUtcInstant("nope")).toBeNull();
  });
  it("rejects inverted, oversized and garbage windows", () => {
    expect(resolveRollupWindow({ from: "2030-01-02", to: "2030-01-01" })).toHaveProperty("error");
    expect(resolveRollupWindow({ from: "2020-01-01", to: "2030-01-01" })).toHaveProperty("error");
    expect(resolveRollupWindow({ from: "x" })).toHaveProperty("error");
  });
  it("zero-fills every hour and day overlapping the window", () => {
    const r = buildEventRollup({ from: "2030-01-01T22:00:00.000Z", to: "2030-01-02T02:00:00.000Z" }, []);
    expect(r.hourly.map(p => p.bucket)).toEqual([
      "2030-01-01T22:00:00Z", "2030-01-01T23:00:00Z", "2030-01-02T00:00:00Z", "2030-01-02T01:00:00Z",
    ]);
    expect(r.daily.map(p => p.bucket)).toEqual(["2030-01-01T00:00:00Z", "2030-01-02T00:00:00Z"]);
  });
});

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} eventRollup (gh-655)`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    // PG test DBs persist across runs: seed into a window nobody else uses.
    let year = 0, day = "", uid = "";

    beforeEach(async () => {
      year = 2100 + Math.floor(Math.random() * 7000);
      day = `${year}-03-14`;
      uid = Math.random().toString(36).slice(2, 10);
      dir = mkdtempSync(join(tmpdir(), "uw-rollup-"));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db"))
        : await PgStore.connect(process.env.DATABASE_URL!);
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    async function exec(sqliteSql: string, params: unknown[], pgSql = sqliteSql.replace(/\?/g, (() => { let i = 0; return () => `$${++i}`; })())) {
      if (backend === "sqlite") {
        const db = new Database(join(dir, "store.db"));
        try { return db.prepare(sqliteSql).all(...params) as any[]; } catch (e: any) {
          if (/does not return data/.test(e.message)) { db.prepare(sqliteSql).run(...params); return []; }
          throw e;
        } finally { db.close(); }
      }
      return await (store as any).sql.unsafe(pgSql, params) as any[];
    }
    const ev = (type: string, id: string, action: string, at: string) =>
      exec("INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES (?,?,?,'seed','{}',?)", [type, id, action, at]);
    const job = (id: string, taskId: string) =>
      exec("INSERT INTO jobs (id, task_id, agent_id, type, command) VALUES (?,?,'seed','agent','')", [id, taskId]);

    async function seed() {
      const feat = (await store.createTask({ id: `rf-${uid}`, title: "feature", estimate: "L" })).id;
      const rev = (await store.createTask({ id: `rr-${uid}`, title: "review", type: "review" })).id;
      const bug = (await store.createTask({ id: `rb-${uid}`, title: "bug", type: "bug", estimate: "S" })).id;
      await job(`rj1-${uid}`, feat); await job(`rj2-${uid}`, rev); await job(`rj3-${uid}`, bug);
      // hour 00: feature completed + one job done
      await ev("task", feat, "completed", `${day}T00:15:00.000Z`);
      await ev("job", `rj1-${uid}`, "done", `${day}T00:59:59.999Z`);
      // hour 23 (late evening UTC — the classic local-TZ day-shift trap)
      await ev("task", rev, "status:done", `${day}T23:30:00.000Z`);
      await ev("task", bug, "completed", `${day}T23:45:00.000Z`);
      await ev("job", `rj2-${uid}`, "failed", `${day}T23:50:00.000Z`);
      await ev("task", bug, "blocked", `${day}T23:55:00.000Z`);
      // legacy SQLite datetime('now') text format, next day 01h
      await ev("job", `rj3-${uid}`, "done", backend === "sqlite" ? `${year}-03-15 01:10:00` : `${year}-03-15T01:10:00Z`);
      // noise that must not count: other actions + out-of-window
      await ev("task", feat, "claimed", `${day}T00:20:00.000Z`);
      await ev("job", `rj1-${uid}`, "started", `${day}T00:21:00.000Z`);
      await ev("task", feat, "completed", `${year}-03-16T00:00:00.000Z`); // == to (exclusive)
      await ev("task", feat, "completed", `${year}-03-13T23:59:59.999Z`); // before from
    }

    const window = () => ({ from: day, to: `${year}-03-16` });

    it("one call returns hourly + daily completions and job outcomes matching hand SQL (AC1)", async () => {
      await seed();
      const r: any = await store.eventRollup(window());
      expect(r.error).toBeUndefined();
      expect(r.hourly).toHaveLength(48);
      expect(r.daily.map((p: any) => p.bucket)).toEqual([`${day}T00:00:00Z`, `${year}-03-15T00:00:00Z`]);

      const h = (hh: string, d = day) => r.hourly.find((p: any) => p.bucket === `${d}T${hh}:00:00Z`);
      expect(h("00")).toMatchObject({ completions: 1, points_closed: 8, jobs: { done: 1, failed: 0, blocked: 0 } });
      expect(h("23")).toMatchObject({ completions: 2, points_closed: 3, jobs: { done: 0, failed: 1, blocked: 1 } });
      expect(h("23").by_type).toEqual({ review: { completions: 1, points_closed: 1 }, bug: { completions: 1, points_closed: 2 } });
      expect(h("01", `${year}-03-15`)).toMatchObject({ completions: 0, jobs: { done: 1 } });
      expect(r.hourly.filter((p: any) => p.completions || p.jobs.done || p.jobs.failed || p.jobs.blocked)).toHaveLength(3);

      expect(r.daily[0]).toMatchObject({ completions: 3, points_closed: 11, jobs: { done: 1, failed: 1, blocked: 1 } });
      expect(r.daily[1]).toMatchObject({ completions: 0, points_closed: 0, jobs: { done: 1, failed: 0, blocked: 0 } });
      expect(r.totals).toMatchObject({ completions: 3, points_closed: 11, jobs: { done: 2, failed: 1, blocked: 1 } });

      // hand-verified SQL over the same rows
      const handCompleted = backend === "sqlite"
        ? `SELECT COUNT(*) AS n FROM events WHERE entity_type='task' AND action IN ('completed','status:done') AND entity_id LIKE ? AND created_at >= ? AND created_at < ?`
        : `SELECT COUNT(*)::int AS n FROM events WHERE entity_type='task' AND action IN ('completed','status:done') AND entity_id LIKE $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz`;
      const [c] = await exec(handCompleted, [`%-${uid}`, `${day}T00:00:00.000Z`, `${year}-03-15T00:00:00.000Z`], handCompleted);
      expect(Number(c.n)).toBe(r.daily[0].completions);
      const handJobs = backend === "sqlite"
        ? `SELECT action, COUNT(*) AS n FROM events WHERE entity_type='job' AND action IN ('done','failed') AND entity_id LIKE ? GROUP BY action ORDER BY action`
        : `SELECT action, COUNT(*)::int AS n FROM events WHERE entity_type='job' AND action IN ('done','failed') AND entity_id LIKE $1 GROUP BY action ORDER BY action`;
      const jobs = await exec(handJobs, [`%-${uid}`], handJobs);
      expect(jobs.map((j: any) => [j.action, Number(j.n)])).toEqual([["done", r.totals.jobs.done], ["failed", r.totals.jobs.failed]]);
    });

    it("bucketing is UTC-stable regardless of session/process timezone (AC2)", async () => {
      await seed();
      const baseline: any = await store.eventRollup(window());
      const oldTz = process.env.TZ;
      process.env.TZ = "Pacific/Kiritimati"; // UTC+14: every local day boundary shifts
      try {
        if (backend === "postgres") {
          // pin a far-from-UTC session zone on a single connection
          await (store as any).sql.begin(async (tx: any) => {
            await tx.unsafe("SET LOCAL TIME ZONE 'America/Los_Angeles'");
            const [{ tz }] = await tx.unsafe("SELECT current_setting('TimeZone') AS tz");
            expect(tz).toBe("America/Los_Angeles");
            const shifted = await PgStore.prototype.eventRollup.call({ sql: tx }, window());
            expect(shifted).toEqual(baseline);
          });
        }
        expect(await store.eventRollup({ ...window(), to: `${year}-03-16T00:00:00` })).toEqual(baseline);
        expect(await store.eventRollup({ from: `${year}-03-14T10:00:00+10:00`, to: `${year}-03-16T09:00:00+09:00` })).toEqual(baseline);
      } finally {
        if (oldTz === undefined) delete process.env.TZ; else process.env.TZ = oldTz;
      }
    });

    it("an empty window returns zero-filled buckets, not an error (validation negative case)", async () => {
      const r: any = await store.eventRollup({ from: `${year + 1}-01-01T00:00:00Z`, to: `${year + 1}-01-02T00:00:00Z` });
      expect(r.error).toBeUndefined();
      expect(r.hourly).toHaveLength(24);
      expect(r.daily).toHaveLength(1);
      expect(r.hourly.every((p: any) => p.completions === 0 && p.jobs.done === 0 && p.jobs.failed === 0 && p.jobs.blocked === 0)).toBe(true);
      expect(r.totals).toEqual({ completions: 0, points_closed: 0, jobs: { done: 0, failed: 0, blocked: 0 }, by_type: {} });
      expect(await store.eventRollup({ from: "garbage" })).toHaveProperty("error");
    });
  });
}
