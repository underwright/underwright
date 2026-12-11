import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import {
  acceptanceEvidenceRows, frozenAcRefusal, liveAcceptanceGate, requireAcIds, validateAcceptanceSpec,
} from "../src/lifecycle.js";
import { reportAcceptance, runAcceptance, runValidator } from "../src/acceptance.js";

// gh-58: enforced issue lifecycle — frozen ACs, related-issue flow, and the
// live-fire acceptance runner + complete_task gate.

const okFetch = (status = 200, body = '{"ok":true}') =>
  (async () => new Response(body, { status })) as unknown as typeof fetch;
const healthSpec = (live = true) => ({
  health: { live, validators: [{ type: "http" as const, url: "http://svc.test/health", body_contains: '"ok":true' }] },
});

describe("lifecycle rules (pure)", () => {
  it("requires at least one non-blank ac_id", () => {
    expect(requireAcIds(undefined)).toMatch(/at least one ac_id/);
    expect(requireAcIds(["  "])).toMatch(/at least one ac_id/);
    expect(requireAcIds(["a"])).toBeNull();
  });

  it("validates acceptance specs against the task's ac_ids", () => {
    expect(validateAcceptanceSpec(undefined, [])).toEqual({ spec: {} });
    expect(validateAcceptanceSpec(healthSpec(), ["health"]).spec?.health.live).toBe(true);
    expect(validateAcceptanceSpec(healthSpec(), ["other"]).error).toMatch(/not one of the task's ac_ids/);
    expect(validateAcceptanceSpec({ health: { live: true, validators: [] } }, ["health"]).error).toMatch(/no validators/);
    expect(validateAcceptanceSpec({ health: { validators: [{ type: "http", url: "file:///etc/passwd" }] } }, ["health"]).error)
      .toMatch(/invalid acceptance spec/);
    expect(validateAcceptanceSpec({ health: { validators: [{ type: "shell", cmd: "rm -rf /" }] } }, ["health"]).error)
      .toMatch(/invalid acceptance spec/);
  });

  it("freezes ac_ids/acceptance only while in flight, and allows re-sending the same set", () => {
    const base = { id: "t", ac_ids: ["a", "b"], acceptance: {} };
    expect(frozenAcRefusal({ ...base, status: "open" }, { ac_ids: ["x"] })).toBeNull();
    expect(frozenAcRefusal({ ...base, status: "claimed" }, { ac_ids: ["b", "a"] })).toBeNull();
    expect(frozenAcRefusal({ ...base, status: "claimed" }, { title: "x" } as any)).toBeNull();
    expect(frozenAcRefusal({ ...base, status: "claimed" }, { ac_ids: ["a"] })?.fields).toEqual(["ac_ids"]);
    expect(frozenAcRefusal({ ...base, status: "in_review" }, { acceptance: healthSpec() })?.fields).toEqual(["acceptance"]);
    expect(frozenAcRefusal({ ...base, status: "open", claim: { agent_id: "z" } }, { ac_ids: ["a"] })?.error).toMatch(/frozen/);
  });

  it("gates on the latest acceptance run per live AC", () => {
    const spec = { ...healthSpec(), unit: { validators: [] } };
    expect(liveAcceptanceGate({ unit: { validators: [] } }, [])).toBeNull();
    expect(liveAcceptanceGate(spec, [])).toMatch(/no live-fire acceptance run for health/);
    const fail = acceptanceEvidenceRows([{ ac_id: "health", pass: false, checks: [] }]);
    const pass = acceptanceEvidenceRows([{ ac_id: "health", pass: true, checks: [] }]);
    expect(liveAcceptanceGate(spec, fail)).toMatch(/latest acceptance run failed for health/);
    expect(liveAcceptanceGate(spec, [...fail, ...pass])).toBeNull();
    expect(liveAcceptanceGate(spec, [...pass, ...fail])).toMatch(/failed/);
    // A caller-shaped row of another kind never satisfies the gate.
    expect(liveAcceptanceGate(spec, [{ kind: "test_run", command: "acceptance health", exit_code: 0 }])).toMatch(/no live-fire/);
  });
});

describe("acceptance runner", () => {
  it("runs http checks on status and body", async () => {
    const v = { type: "http" as const, url: "http://svc.test/health", body_contains: '"ok":true' };
    expect((await runValidator(v, { getTask: () => null, fetch: okFetch() })).pass).toBe(true);
    expect((await runValidator(v, { getTask: () => null, fetch: okFetch(503) })).detail).toMatch(/status 503/);
    expect((await runValidator(v, { getTask: () => null, fetch: okFetch(200, "nope") })).detail).toMatch(/missing/);
    const boom = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    expect((await runValidator(v, { getTask: () => null, fetch: boom })).detail).toMatch(/ECONNREFUSED/);
  });

  it("runs board and process checks", async () => {
    const getTask = (id: string) => id === "t1" ? { status: "claimed", claim: { agent_id: "a" } } : null;
    expect((await runValidator({ type: "board", task_id: "t1", expect_status: ["claimed"], expect_claimed: true }, { getTask })).pass).toBe(true);
    expect((await runValidator({ type: "board", task_id: "t1", expect_status: "done" }, { getTask })).pass).toBe(false);
    expect((await runValidator({ type: "board", task_id: "nope" }, { getTask })).detail).toBe("task not found");
    const listProcesses = async () => ["node dist/cli.js serve", "bash"];
    expect((await runValidator({ type: "process", match: "cli.js serve" }, { getTask, listProcesses })).pass).toBe(true);
    expect((await runValidator({ type: "process", match: "uw-runner" }, { getTask, listProcesses })).pass).toBe(false);
  });

  it("requires every validator of an AC to pass and refuses undeclared ACs", async () => {
    const spec = { health: { live: true, validators: [
      { type: "http" as const, url: "http://svc.test/health" },
      { type: "process" as const, match: "missing-daemon" },
    ] } };
    const run = await runAcceptance(spec, { getTask: () => null, fetch: okFetch(), listProcesses: async () => [] });
    expect(run.results).toHaveLength(1);
    expect(run.results[0].pass).toBe(false);
    expect(run.results[0].checks.map(c => c.pass)).toEqual([true, false]);
    expect((await runAcceptance(spec, { getTask: () => null }, ["other"])).error).toMatch(/no acceptance validators declared for: other/);
    expect((await runAcceptance({}, { getTask: () => null })).error).toMatch(/declares no acceptance validators/);
  });
});

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} enforced lifecycle`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-lifecycle-"));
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

    const audit = async (id: string, action: string) =>
      (await store.auditLog(500)).filter((e: any) => e.entity_id === id && e.action === action);

    it("frozen-acs: refuses and audits ac_ids/acceptance changes on a claimed task", async () => {
      const t = await store.createTask({ title: "frozen", ac_ids: ["a"] });
      // Open: scope may still change.
      expect((await store.updateTask(t.id, { ac_ids: ["a", "b"] }, "groomer")).ac_ids).toEqual(["a", "b"]);
      await store.claimTask(t.id, "dev");
      const refused = await store.updateTask(t.id, { ac_ids: ["a"] }, "dev");
      expect(refused.error).toMatch(/frozen/);
      expect(refused.refused_fields).toEqual(["ac_ids"]);
      const spec = await store.updateTask(t.id, { acceptance: { a: { live: true, validators: [{ type: "process", match: "x" }] } } }, "dev");
      expect(spec.refused_fields).toEqual(["acceptance"]);
      expect((await store.getTask(t.id)).ac_ids).toEqual(["a", "b"]);
      const events = await audit(t.id, "ac_change_refused");
      expect(events).toHaveLength(2);
      // Non-AC edits still go through, and re-sending the same set is a no-op.
      expect((await store.updateTask(t.id, { title: "renamed", ac_ids: ["b", "a"] }, "dev")).title).toBe("renamed");
    });

    it("rejects acceptance specs that name unknown ACs or live ACs without validators", async () => {
      expect((await store.createTask({ title: "x", ac_ids: ["a"], acceptance: { b: { validators: [] } } })).error)
        .toMatch(/not one of the task's ac_ids/);
      expect((await store.createTask({ title: "x", ac_ids: ["a"], acceptance: { a: { live: true, validators: [] } } })).error)
        .toMatch(/no validators/);
    });

    it("related-flow: file_related_issue creates a linked item, artifact, and board relation", async () => {
      const origin = await store.createTask({ title: "origin", ac_ids: ["o"] });
      await store.claimTask(origin.id, "dev");
      expect((await store.fileRelatedIssue({ task_id: origin.id, agent_id: "dev", title: "x", ac_ids: [] })).error)
        .toMatch(/at least one ac_id/);
      expect((await store.fileRelatedIssue({ task_id: "nope", agent_id: "dev", title: "x", ac_ids: ["r"] })).error)
        .toMatch(/not found/);
      const filed = await store.fileRelatedIssue({ task_id: origin.id, agent_id: "dev", title: "adjacent bug", ac_ids: ["r"], type: "bug", note: "seen in logs" });
      expect(filed.task).toMatchObject({ title: "adjacent bug", type: "bug", ac_ids: ["r"], related: [origin.id], created_by: "dev" });
      const o = await store.getTask(origin.id);
      expect(o.related).toEqual([filed.task.id]);
      expect(o.ac_ids).toEqual(["o"]); // scope did not leak into the origin
      const art = o.artifacts.find((a: any) => a.kind === "related_issue");
      expect(art.content).toMatch(/seen in logs/);
      expect((await audit(origin.id, "related_issue_filed"))).toHaveLength(1);
      const peer = await store.createTask({ title: "peer", ac_ids: ["p"] });
      expect((await store.relateTasks(peer.id, origin.id, "dev")).created).toBe(true);
      expect((await store.relateTasks(origin.id, peer.id, "dev")).created).toBe(false); // undirected + idempotent
      expect((await store.relateTasks(peer.id, peer.id, "dev")).error).toMatch(/itself/);
      const board = await store.board();
      expect(board.tasks.find((t: any) => t.id === origin.id).related).toEqual([filed.task.id, peer.id].sort());
      expect((await store.postArtifact({ task_id: origin.id, agent_id: "dev", kind: "related_issue", content: "manual" })).id).toMatch(/^art-/);
    });

    it("acceptance-runner + gate: complete_task needs a passing live-fire run for live ACs", async () => {
      const t = await store.createTask({ title: "live", ac_ids: ["health", "unit"], acceptance: healthSpec() });
      await store.claimTask(t.id, "dev");
      // Callers cannot forge acceptance evidence.
      expect((await store.reportEvidence({ task_id: t.id, agent_id: "dev", kind: "acceptance", exit_code: 0, ac_ids: ["health"] })).error)
        .toMatch(/recorded by the live-fire acceptance runner/);
      await store.reportEvidence({ task_id: t.id, agent_id: "dev", kind: "test_run", exit_code: 0, ac_ids: ["health", "unit"] });
      expect((await store.completeTask(t.id, "dev")).error).toMatch(/no live-fire acceptance run for health/);

      const failed = await reportAcceptance(store, { task_id: t.id, agent_id: "dev" }, { fetch: okFetch(503) });
      expect(failed).toMatchObject({ passed: [], failed: ["health"] });
      expect(failed.summary).toMatch(/FAIL health/);
      expect((await store.completeTask(t.id, "dev")).error).toMatch(/latest acceptance run failed for health/);

      const passed = await reportAcceptance(store, { task_id: t.id, agent_id: "dev" }, { fetch: okFetch() });
      expect(passed).toMatchObject({ passed: ["health"], failed: [] });
      const ev = (await store.getEvidence(t.id)).filter((e: any) => e.kind === "acceptance");
      expect(ev).toHaveLength(2);
      expect((await audit(t.id, "acceptance_run"))).toHaveLength(2);
      expect((await store.completeTask(t.id, "dev")).completed).toBe(t.id);
    });

    it("non-live ACs are not gated by acceptance runs", async () => {
      const t = await store.createTask({ title: "soft", ac_ids: ["health"], acceptance: healthSpec(false) });
      await store.claimTask(t.id, "dev");
      await store.reportEvidence({ task_id: t.id, agent_id: "dev", kind: "test_run", exit_code: 0, ac_ids: ["health"] });
      expect((await store.completeTask(t.id, "dev")).completed).toBe(t.id);
    });
  });
}

describe("sqlite v15 migration", () => {
  it("widens artifact/evidence kind checks and adds the acceptance column on a v14 database", () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-lifecycle-mig-"));
    const path = join(dir, "store.db");
    const old = process.env.UNDERWRIGHT_POLICY;
    process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");
    writeFileSync(process.env.UNDERWRIGHT_POLICY, '{"dod":{}}\n');
    try {
      let store = new SqliteStore(path);
      const t = store.createTask({ title: "pre", ac_ids: ["a"] });
      store.postArtifact({ task_id: t.id, agent_id: "x", kind: "note", content: "kept" });
      store.close();
      // Rewind to a v14 shape: narrow CHECKs, no acceptance column.
      const db = new Database(path);
      db.exec(`
        CREATE TABLE a14 AS SELECT id, task_id, agent_id, kind, title, content, created_at FROM artifacts;
        DROP TABLE artifacts;
        CREATE TABLE artifacts (id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(id), agent_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('spec','design','handoff','note','review','blocked')),
          title TEXT NOT NULL DEFAULT '', content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
        INSERT INTO artifacts SELECT * FROM a14; DROP TABLE a14;
        ALTER TABLE tasks DROP COLUMN acceptance;
        PRAGMA user_version = 14;`);
      expect(() => db.prepare("INSERT INTO artifacts (id, agent_id, kind, content) VALUES ('z','x','related_issue','c')").run()).toThrow(/CHECK/);
      db.close();
      store = new SqliteStore(path);
      const got = store.getTask(t.id);
      expect(got.acceptance).toEqual({});
      expect(got.artifacts.map((a: any) => a.content)).toEqual(["kept"]);
      expect(store.postArtifact({ task_id: t.id, agent_id: "x", kind: "related_issue", content: "new" }).id).toMatch(/^art-/);
      store.close();
    } finally {
      if (old === undefined) delete process.env.UNDERWRIGHT_POLICY; else process.env.UNDERWRIGHT_POLICY = old;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
