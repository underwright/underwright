import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { estimateWeight, DEFAULT_ESTIMATE_WEIGHTS } from "../src/policy.js";
import type { SprintMetricsResult } from "../src/sprint-metrics.js";

// Sprint fixture: 2026-11-02 → 2026-11-15 (UTC).
// task-D is removed mid-sprint (11-10): events before removal count, the
// post-removal completion (11-12) must NOT be attributed to this sprint.
const START = "2026-11-02T00:00:00.000Z";
const END = "2026-11-15T00:00:00.000Z";
const ADDED = "2026-11-02T00:00:00.000Z";

const at = (d: string) => `2026-11-${d}`;

const MEMBERS: { id: string; estimate: string; spec?: string }[] = [
  { id: "task-A", estimate: "S" },
  { id: "task-B", estimate: "L" },
  { id: "task-C", estimate: "" },               // unestimated → explicit handling
  { id: "task-D", estimate: "M" },              // removed 11-10
  { id: "task-E", estimate: "3" },              // numeric points
  { id: "task-F", estimate: "S" },              // never completed → carried
  { id: "pr-7", estimate: "S", spec: "https://github.com/o/r/pull/7" },
];

const EVENTS: { id: string; action: string; actor: string; at: string; data?: object }[] = [
  { id: "task-A", action: "created", actor: "alice@h1", at: at("03T10:00:00.000Z") },
  { id: "task-A", action: "claimed", actor: "alice@h1", at: at("04T09:00:00.000Z") },
  { id: "task-A", action: "completed", actor: "alice@h1", at: at("05T15:00:00.000Z") },
  { id: "task-B", action: "created", actor: "bob@h2", at: at("04T10:00:00.000Z") },
  { id: "task-B", action: "claimed", actor: "bob@h2", at: at("05T09:00:00.000Z") },
  { id: "task-B", action: "completed", actor: "bob@h2", at: at("06T12:00:00.000Z") },
  { id: "task-C", action: "created", actor: "alice@h1", at: at("07T10:00:00.000Z") },
  { id: "task-C", action: "completed", actor: "alice@h1", at: at("07T16:00:00.000Z") },
  { id: "task-D", action: "created", actor: "bob@h2", at: at("04T11:00:00.000Z") },
  { id: "task-D", action: "claimed", actor: "bob@h2", at: at("04T12:00:00.000Z") },
  { id: "task-D", action: "lease_expired", actor: "lease-sweeper", at: at("05T08:00:00.000Z"), data: { agent_id: "bob@h2" } },
  { id: "task-D", action: "completed", actor: "bob@h2", at: at("12T10:00:00.000Z") }, // post-removal → ignored
  { id: "task-E", action: "created", actor: "alice@h1", at: at("08T10:00:00.000Z") },
  { id: "task-E", action: "completed", actor: "alice@h1", at: at("08T17:00:00.000Z") },
  { id: "task-F", action: "created", actor: "carol@h3", at: at("05T10:00:00.000Z") },
  { id: "task-F", action: "claimed", actor: "carol@h3", at: at("06T10:00:00.000Z") },
  { id: "pr-7", action: "created", actor: "github-sync", at: at("09T09:00:00.000Z") },
  { id: "pr-7", action: "completed", actor: "alice@h1", at: at("10T10:00:00.000Z") },
  { id: "task-X", action: "created", actor: "mallory", at: at("05T00:00:00.000Z") },  // non-member → ignored
  { id: "task-X", action: "completed", actor: "mallory", at: at("05T01:00:00.000Z") },
];

const EVIDENCE: { task: string; agent: string; kind: string; exit: number | null; at: string }[] = [
  { task: "task-A", agent: "alice@h1", kind: "test_run", exit: 0, at: at("05T15:30:00.000Z") },
  { task: "task-B", agent: "bob@h2", kind: "test_run", exit: 1, at: at("06T12:30:00.000Z") },
  { task: "task-C", agent: "alice@h1", kind: "review", exit: 0, at: at("07T16:30:00.000Z") },   // not a validation
  { task: "task-A", agent: "alice@h1", kind: "deploy", exit: 0, at: at("09T10:00:00.000Z") },
];

const JOBS: { task: string; agent: string; type: string; status: string; at: string }[] = [
  { task: "task-C", agent: "alice@h1", type: "deploy", status: "done", at: at("07T18:00:00.000Z") },
  { task: "task-A", agent: "alice@h1", type: "test", status: "done", at: at("05T16:00:00.000Z") },
];

const POLICY = {
  dod: {}, enforcement: "observe",
  metrics: {
    estimate_weights: { S: 1, M: 3, L: 8 },
    identities: { "alice@h1": "alice-gh", "bob@h2": "bob-gh" },
  },
};

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} sprint metrics`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    // PG tests share one database — unique entity ids per test (groom.test.ts convention).
    let sp = "sp-1";
    let tid = (logical: string) => logical;

    const insertEvent = async (e: { id: string; action: string; actor: string; at: string; data?: object }) => {
      if (backend === "sqlite") {
        (store as any).db.prepare(
          "INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES ('task',?,?,?,?,?)"
        ).run(tid(e.id), e.action, e.actor, JSON.stringify(e.data ?? {}), e.at);
      } else {
        await (store as any).sql`INSERT INTO events (entity_type, entity_id, action, actor, data, created_at)
          VALUES ('task', ${tid(e.id)}, ${e.action}, ${e.actor}, ${JSON.stringify(e.data ?? {})}, ${e.at})`;
      }
    };
    const insertEvidence = async (e: typeof EVIDENCE[number], i: number) => {
      if (backend === "sqlite") {
        (store as any).db.prepare(
          "INSERT INTO evidence (id, task_id, agent_id, kind, command, exit_code, output, ac_ids, created_at) VALUES (?,?,?,?,?,?,?,'[]',?)"
        ).run(`ev-${sp}-${i}`, tid(e.task), e.agent, e.kind, "", e.exit, "", e.at);
      } else {
        await (store as any).sql`INSERT INTO evidence (id, task_id, agent_id, kind, command, exit_code, output, ac_ids, created_at)
          VALUES (${`ev-${sp}-${i}`}, ${tid(e.task)}, ${e.agent}, ${e.kind}, '', ${e.exit}, '', '[]', ${e.at})`;
      }
    };
    const insertJob = async (j: typeof JOBS[number], i: number) => {
      if (backend === "sqlite") {
        (store as any).db.prepare(
          "INSERT INTO jobs (id, task_id, agent_id, type, status, command, finished_at) VALUES (?,?,?,?,?,'',?)"
        ).run(`job-${sp}-${i}`, tid(j.task), j.agent, j.type, j.status, j.at);
      } else {
        await (store as any).sql`INSERT INTO jobs (id, task_id, agent_id, type, status, command, finished_at)
          VALUES (${`job-${sp}-${i}`}, ${tid(j.task)}, ${j.agent}, ${j.type}, ${j.status}, '', ${j.at})`;
      }
    };

    async function seed() {
      await store.createSprint({ id: sp, name: "Sprint 14", starts_at: START, ends_at: END, created_by: "fixture" });
      for (const m of MEMBERS) {
        await store.createTask({ id: tid(m.id), title: m.id, estimate: m.estimate as any, spec_ref: m.spec, created_by: "fixture" });
        await store.sprintAddTask(sp, tid(m.id), "fixture", ADDED);
      }
      await store.sprintRemoveTask(sp, tid("task-D"), "fixture", at("10T00:00:00.000Z"));
      await store.createTask({ id: tid("task-X"), title: "non member" });
      for (const e of EVENTS) await insertEvent(e);
      for (const [i, e] of EVIDENCE.entries()) await insertEvidence(e, i);
      for (const [i, j] of JOBS.entries()) await insertJob(j, i);
    }

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-spm-"));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      writeFileSync(join(dir, "policy.json"), JSON.stringify(POLICY));
      process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
      const u = randomUUID().slice(0, 8);
      sp = `sp-${u}`;
      tid = (logical: string) => `${u}-${logical}`;
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db"))
        : await PgStore.connect(process.env.DATABASE_URL!);
      await seed();
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    const metrics = async (group_by?: string) =>
      await store.sprintMetrics(sp, { group_by, as_of: END }) as SprintMetricsResult;

    // ---- AC: sprint-metrics-groupby --------------------------------------
    it("group_by=actor returns correct per-actor fixture results", async () => {
      const r = await metrics("actor");
      const by = (a: string) => r.rows.find(x => x.actor === a)!;

      const alice = by("alice@h1");
      expect(alice.person).toBe("alice-gh");
      expect(alice).toMatchObject({
        issues_opened: 3, issues_closed: 4, estimate_units: 5,
        estimated_closed: 3, unestimated_closed: 1,
        prs_merged: 1, validations_run: 1, validations_passed: 1,
        deploys: 2, claims_made: 1, issues_carried: 0,
      });

      const bob = by("bob@h2");
      expect(bob.person).toBe("bob-gh");
      expect(bob).toMatchObject({
        issues_opened: 2, issues_closed: 1, estimate_units: 8,
        validations_run: 1, validations_failed: 1,
        claims_made: 2, claims_expired: 1,   // lease_expired attributed to holder, not "lease-sweeper"
      });

      expect(by("github-sync")).toMatchObject({ issues_opened: 1, prs_opened: 1, person: "github-sync" });
      expect(by("carol@h3")).toMatchObject({ issues_opened: 1, claims_made: 1, issues_carried: 1 });
      expect(r.rows.find(x => x.actor === "lease-sweeper")).toBeUndefined();
      expect(r.rows.find(x => x.actor === "mallory")).toBeUndefined();
    });

    it("group_by=day returns per-day series with carried snapshots", async () => {
      const r = await metrics("day");
      const by = (d: string) => r.rows.find(x => x.day === d)!;

      expect(by("2026-11-03")).toMatchObject({ issues_opened: 1, issues_carried: 1 });
      expect(by("2026-11-04")).toMatchObject({ issues_opened: 2, claims_made: 2, issues_carried: 3 });
      expect(by("2026-11-05")).toMatchObject({
        issues_opened: 1, issues_closed: 1, estimate_units: 1,
        claims_made: 1, claims_expired: 1, validations_run: 1, issues_carried: 3,
      });
      expect(by("2026-11-10")).toMatchObject({ issues_closed: 1, prs_merged: 1, estimate_units: 1, issues_carried: 1 });
      expect(by("2026-11-15")).toMatchObject({ issues_carried: 1 });
      // Quiet days still surface carried members.
      expect(by("2026-11-12")).toMatchObject({ issues_carried: 1, issues_closed: 0 });
      // Nothing existed on sprint start day.
      expect(r.rows.find(x => x.day === "2026-11-02")).toBeUndefined();
    });

    it("group_by=actor_day combines both keys and totals roll up the sprint", async () => {
      const r = await metrics("actor_day");
      const by = (a: string, d: string) => r.rows.find(x => x.actor === a && x.day === d)!;

      expect(by("alice@h1", "2026-11-05")).toMatchObject({ issues_closed: 1, estimate_units: 1, validations_passed: 1 });
      expect(by("bob@h2", "2026-11-05")).toMatchObject({ claims_made: 1, claims_expired: 1, issues_carried: 2 });
      expect(by("carol@h3", "2026-11-15")).toMatchObject({ issues_carried: 1 });
      expect(by("bob@h2", "2026-11-12")).toBeUndefined();   // D's post-removal completion excluded

      expect(r.totals).toMatchObject({
        members: 7,
        issues_opened: 7, issues_closed: 5, issues_carried: 1,
        estimate_units: 13, estimated_closed: 4, unestimated_closed: 1,
        prs_opened: 1, prs_merged: 1,
        validations_run: 2, validations_passed: 1, validations_failed: 1,
        deploys: 2, claims_made: 4, claims_released: 0, claims_expired: 1,
        unestimated_task_ids: [tid("task-C")],
      });
      expect(r.totals.people["alice-gh"]).toEqual({ issues_closed: 4, estimate_units: 5 });
      expect(r.totals.people["bob-gh"]).toEqual({ issues_closed: 1, estimate_units: 8 });
      expect(r.totals.time_in_status_seconds.open_to_claimed.count).toBe(4);
      // A, B, and task-D: D's done transition (11-12) lands inside the window
      // even though it was removed 11-10 — time-in-status samples lifecycle.
      expect(r.totals.time_in_status_seconds.claimed_to_done.count).toBe(3);
      expect(r.totals.time_in_status_seconds.open_to_done.count).toBe(6);
      expect(r.sprint).toMatchObject({ id: sp, name: "Sprint 14" });
      expect(r.window).toMatchObject({ start: START, end: END });
    });

    // ---- AC: estimate-weights-configurable --------------------------------
    it("numeric estimates win over the weight table; unestimated is explicit", async () => {
      expect(estimateWeight("3")).toBe(3);
      expect(estimateWeight("points:5")).toBe(5);
      expect(estimateWeight("L")).toBe(8);
      expect(estimateWeight("")).toBeNull();
      expect(estimateWeight("bogus")).toBeNull();

      // Custom weights from policy.
      writeFileSync(join(dir, "policy.json"), JSON.stringify({
        ...POLICY, metrics: { ...POLICY.metrics, estimate_weights: { S: 10, M: 30, L: 80 } },
      }));
      const r = await metrics("actor");
      expect(r.estimate_weights).toMatchObject({ S: 10, M: 30, L: 80 });
      // task-E stays 3 (numeric wins); S tasks now weigh 10.
      expect(r.totals.estimate_units).toBe(10 + 80 + 3 + 10);
      expect(r.totals.unestimated_task_ids).toEqual([tid("task-C")]);
    });

    // ---- AC: identity-mapping-documented ----------------------------------
    it("identity mapping is explicit config; unknown agents keep agent_id as person", async () => {
      writeFileSync(join(dir, "policy.json"), JSON.stringify({
        ...POLICY, metrics: { ...POLICY.metrics, identities: {} },
      }));
      const r = await metrics("actor");
      const alice = r.rows.find(x => x.actor === "alice@h1")!;
      expect(alice.person).toBe("alice@h1");           // unmapped → raw id
      expect(r.totals.people["alice@h1"]).toEqual({ issues_closed: 4, estimate_units: 5 });
    });

    // ---- #303 membership reconstruction -----------------------------------
    it("sprintMembership reconstructs members as-of any timestamp", async () => {
      const all = MEMBERS.map(m => tid(m.id)).sort();
      expect((await store.sprintMembership(sp, at("05T00:00:00.000Z"))).sort()).toEqual(all);
      // After task-D's removal (11-10) it is out; re-check mid-removal boundary.
      const atEnd = (await store.sprintMembership(sp, at("14T00:00:00.000Z"))).sort();
      expect(atEnd).not.toContain(tid("task-D"));
      expect(atEnd).toContain(tid("task-F"));
      // Before the sprint the interval had not opened yet.
      expect(await store.sprintMembership(sp, "2026-10-01T00:00:00.000Z")).toEqual([]);
    });

    it("audit log records sprint_* mutations", async () => {
      const actions = (await store.auditLog(500) as any[])
        .filter(e => e.entity_type === "sprint" && e.entity_id === sp).map(e => e.action);
      expect(actions).toEqual(expect.arrayContaining([
        "sprint_created", "sprint_task_added", "sprint_task_removed",
      ]));
    });
  });
}

describe("sprint metrics — 100k event ledger (perf)", () => {
  it("computes all groupings under 3s against 100k noise events", { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-spm-perf-"));
    const oldPolicy = process.env.UNDERWRIGHT_POLICY;
    process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");
    const store = new SqliteStore(join(dir, "store.db"));
    try {
      store.createSprint({ id: "sp-perf", name: "perf", starts_at: START, ends_at: END });
      for (const m of ["task-A", "task-B", "task-F"]) {
        store.createTask({ id: m, title: m, estimate: "M" });
        store.sprintAddTask("sp-perf", m, "fixture", ADDED);
      }
      const db = (store as any).db;
      const ins = db.prepare(
        "INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES (?,?,?,?,?,?)");
      db.transaction(() => {
        // 100k noise rows on non-member entities spread across the window.
        for (let i = 0; i < 100_000; i++) {
          const ms = Date.parse(START) + (i % 1_209_600_000); // ~14d spread
          ins.run("noise", `n-${i % 500}`, i % 7 === 0 ? "heartbeat" : "noop", `agent-${i % 40}`, "{}", new Date(ms).toISOString());
        }
        for (const e of [
          ["task-A", "created", "a1", "2026-11-03T10:00:00Z"],
          ["task-A", "claimed", "a1", "2026-11-04T09:00:00Z"],
          ["task-A", "completed", "a1", "2026-11-05T15:00:00Z"],
          ["task-B", "created", "b1", "2026-11-04T10:00:00Z"],
          ["task-B", "completed", "b1", "2026-11-06T12:00:00Z"],
          ["task-F", "created", "c1", "2026-11-05T10:00:00Z"],
        ]) ins.run("task", e[0], e[1], e[2], "{}", e[3]);
      })();
      // 100k noise + 6 member events + sprint audit rows (created + 3 task_added).
      expect(db.prepare("SELECT COUNT(*) AS n FROM events").get().n).toBeGreaterThanOrEqual(100_006);

      const timings: Record<string, number> = {};
      for (const g of ["actor", "day", "actor_day"] as const) {
        const t0 = performance.now();
        const r = store.sprintMetrics("sp-perf", { group_by: g, as_of: END }) as SprintMetricsResult;
        timings[g] = Math.round(performance.now() - t0);
        expect(r.totals.issues_closed).toBe(2);
        expect(r.totals.issues_carried).toBe(1);
      }
      console.log(`[perf] sprintMetrics over 100k events: ${JSON.stringify(timings)}ms`);
      for (const g of Object.keys(timings)) expect(timings[g]).toBeLessThan(3000);
    } finally {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
