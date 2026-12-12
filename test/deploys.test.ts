// gh-306: first-class deploy lifecycle — store contract on both backends
// (SQLite always; Postgres when DATABASE_URL is set), plus the pure
// deployed-but-not-validated reconciliation.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { checkTransition, computeDeployedNotValidated } from "../src/deploys.js";
import { outboxEventType } from "../src/outbox.js";

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} deploy lifecycle (gh-306)`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    // The Postgres test DB is shared across runs: keep ids and targets unique.
    const u = () => randomUUID().slice(0, 8);
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-deploys-"));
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

    async function actions(id: string): Promise<string[]> {
      const log = await store.auditLog(500);
      return log.filter((e: any) => e.entity_type === "deploy" && e.entity_id === id).map((e: any) => e.action).reverse();
    }

    it("schema + store methods + audit actions: start, succeed, fail, idempotent retries", async () => {
      const t1 = await store.createTask({ title: "fix A" });
      const t2 = await store.createTask({ title: "fix B" });
      const id = `dep-test-${u()}`;
      const started = await store.startDeploy({ id, target: "prod", build_stamp: "b-1", commit_sha: "abc123", deployed_by: "ci", task_ids: [t1.id, t1.id] });
      expect(started).toMatchObject({ id, target: "prod", status: "in_progress", build_stamp: "b-1", commit_sha: "abc123", deployed_by: "ci", task_ids: [t1.id], finished_at: null });

      // Idempotent by id: same payload returns the existing deploy, attaching new tasks.
      const retry = await store.startDeploy({ id, target: "prod", build_stamp: "b-1", commit_sha: "abc123", deployed_by: "ci", task_ids: [t2.id] });
      expect(retry).toMatchObject({ id, idempotent: true, status: "in_progress" });
      expect([...retry.task_ids].sort()).toEqual([t1.id, t2.id].sort());
      expect(await store.startDeploy({ id, target: "staging", deployed_by: "ci" })).toHaveProperty("error");
      expect(await store.startDeploy({ target: "prod", deployed_by: "ci", task_ids: ["no-such-task"] })).toMatchObject({ error: expect.stringContaining("no-such-task") });
      expect(await store.startDeploy({ target: "", deployed_by: "ci" })).toMatchObject({ error: "target is required" });

      const ok = await store.finishDeploy({ id, status: "succeeded", actor: "ci" });
      expect(ok).toMatchObject({ id, status: "succeeded" });
      expect(ok.finished_at).toBeTruthy();
      expect(await store.finishDeploy({ id, status: "succeeded", actor: "ci" })).toMatchObject({ idempotent: true });
      expect(await store.finishDeploy({ id, status: "failed", actor: "ci" })).toMatchObject({ error: "cannot move deploy from succeeded to failed" });
      expect(await store.finishDeploy({ id, status: "rolled_back", actor: "ops" })).toMatchObject({ status: "rolled_back", finished_at: ok.finished_at });

      const bad = `dep-test-${u()}`;
      await store.startDeploy({ id: bad, target: "prod", deployed_by: "ci" });
      expect(await store.finishDeploy({ id: bad, status: "failed", actor: "ci" })).toMatchObject({ status: "failed" });
      expect(await store.finishDeploy({ id: "missing-deploy", status: "failed", actor: "ci" })).toMatchObject({ error: expect.stringContaining("not found") });
      expect(await store.finishDeploy({ id: bad, status: "in_progress" as any, actor: "ci" })).toHaveProperty("error");

      expect(await actions(id)).toEqual(["deploy_started", "deploy_tasks_attached", "deploy_succeeded", "deploy_rolled_back"]);
      expect(await actions(bad)).toEqual(["deploy_started", "deploy_failed"]);

      // Canonical lifecycle actions reach the gh-326 outbox.
      const events = (await store.listOutboxEvents({ after: 0, limit: 500, types: ["deploy.started", "deploy.succeeded", "deploy.failed", "deploy.rolled_back"] })).events
        .filter(e => e.entity_id === id || e.entity_id === bad);
      expect(events.map(e => `${e.entity_id === id ? "a" : "b"}:${e.type}`))
        .toEqual(["a:deploy.started", "a:deploy.succeeded", "a:deploy.rolled_back", "b:deploy.started", "b:deploy.failed"]);
    });

    it("deploy ↔ task queries: which deploys carried a task, which tasks a deploy carried", async () => {
      const fix = await store.createTask({ title: "the fix" });
      const other = await store.createTask({ title: "other work" });
      const target = `qa-${u()}`;
      const d1 = await store.startDeploy({ target, deployed_by: "ci", task_ids: [fix.id] });
      const d2 = await store.startDeploy({ target, deployed_by: "ci", task_ids: [other.id] });
      const attached = await store.attachDeployTasks({ id: d2.id, task_ids: [fix.id, other.id], actor: "ci" });
      expect(attached.attached).toEqual([fix.id]);
      expect(await store.attachDeployTasks({ id: d2.id, task_ids: ["nope"], actor: "ci" })).toHaveProperty("error");

      const carriers = await store.listDeploys({ task_id: fix.id });
      expect(carriers.map(d => d.id).sort()).toEqual([d1.id, d2.id].sort());
      expect((await store.listDeploys({ task_id: other.id })).map(d => d.id)).toEqual([d2.id]);
      expect([...(await store.getDeploy(d2.id))!.task_ids].sort()).toEqual([fix.id, other.id].sort());
      expect(await store.getDeploy("missing")).toBeNull();
      expect((await store.listDeploys({ target })).length).toBe(2);
      await store.finishDeploy({ id: d1.id, status: "succeeded", actor: "ci" });
      expect((await store.listDeploys({ target, status: "succeeded" })).map(d => d.id)).toEqual([d1.id]);
    });

    it("reports deployed-but-not-validated per sprint window", async () => {
      const validated = await store.createTask({ title: "smoke-tested fix" });
      const stale = await store.createTask({ title: "validated only before deploy" });
      const silent = await store.createTask({ title: "never validated" });
      const target = `prod-${u()}`;
      // Pre-deploy validation does not count.
      await store.reportEvidence({ task_id: stale.id, agent_id: "a", kind: "smoke_test", exit_code: 0 });
      await new Promise(r => setTimeout(r, 15));
      const sprintStart = new Date().toISOString();
      const d = await store.startDeploy({ target, deployed_by: "ci", commit_sha: "deadbeef", task_ids: [validated.id, stale.id, silent.id] });
      await store.finishDeploy({ id: d.id, status: "succeeded", actor: "ci" });
      const failed = await store.startDeploy({ target, deployed_by: "ci", task_ids: [silent.id] });
      await store.finishDeploy({ id: failed.id, status: "failed", actor: "ci" });
      await new Promise(r => setTimeout(r, 15));
      await store.reportEvidence({ task_id: validated.id, agent_id: "a", kind: "smoke_test", exit_code: 0 });
      // Non-validation kinds after deploy do not count either.
      await store.reportEvidence({ task_id: silent.id, agent_id: "a", kind: "review", exit_code: 0 });

      const report: any = await store.deployedNotValidated({ since: sprintStart, target });
      expect(report).toMatchObject({ deploys: 1, carried: 3, validated: 1, target, validation_kinds: ["smoke_test", "deploy"] });
      expect(report.not_validated.map((g: any) => g.task_id).sort()).toEqual([stale.id, silent.id].sort());
      expect(report.not_validated[0]).toMatchObject({ deploy_id: d.id, target, commit_sha: "deadbeef" });
      expect(report.summary).toContain("2 deployed but not validated");

      // Custom validation kinds widen what counts.
      const widened: any = await store.deployedNotValidated({ since: sprintStart, target, validation_kinds: ["smoke_test", "review"] });
      expect(widened.not_validated.map((g: any) => g.task_id)).toEqual([stale.id]);
      // A window that ends before the deploy excludes it.
      const before: any = await store.deployedNotValidated({ until: sprintStart, target });
      expect(before).toMatchObject({ deploys: 0, carried: 0, not_validated: [] });
      expect(await store.deployedNotValidated({ since: "not a date" })).toMatchObject({ error: expect.stringContaining("since") });
    });
  });
}

describe("deploy helpers (gh-306)", () => {
  it("enforces the lifecycle transitions", () => {
    expect(checkTransition("in_progress", "succeeded")).toBeNull();
    expect(checkTransition("succeeded", "rolled_back")).toBeNull();
    expect(checkTransition("failed", "succeeded")).toContain("cannot move");
    expect(checkTransition("rolled_back", "succeeded")).toContain("cannot move");
  });

  it("maps deploy audit actions to canonical outbox events", () => {
    expect(outboxEventType("deploy", "deploy_started")).toBe("deploy.started");
    expect(outboxEventType("deploy", "deploy_succeeded")).toBe("deploy.succeeded");
    expect(outboxEventType("deploy", "deploy_failed")).toBe("deploy.failed");
    expect(outboxEventType("deploy", "deploy_tasks_attached")).toBeNull();
  });

  it("compares evidence timestamps across backends (Date and SQLite text)", () => {
    const deploy = { id: "d", target: "prod", build_stamp: null, commit_sha: null, status: "succeeded" as const, deployed_by: "ci",
      created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:05:00.000Z", finished_at: "2026-12-01T00:05:00.000Z" };
    const r = computeDeployedNotValidated({
      since: "2026-12-01T00:00:00.000Z", until: "2026-12-15T00:00:00.000Z", target: null, validation_kinds: ["smoke_test"],
      deploys: [deploy, { ...deploy, id: "late", finished_at: "2026-12-20T00:00:00.000Z" }],
      links: [{ deploy_id: "d", task_id: "a" }, { deploy_id: "d", task_id: "b" }, { deploy_id: "d", task_id: "c" }, { deploy_id: "late", task_id: "a" }],
      tasks: [{ id: "a", title: "A", status: "done" }, { id: "b", title: "B", status: "done" }, { id: "c", title: "C", status: "open" }],
      evidence: [
        { task_id: "a", kind: "smoke_test", created_at: new Date("2026-12-01T01:00:00Z") }, // pg Date, after
        { task_id: "b", kind: "smoke_test", created_at: "2026-12-01 00:01:00" },          // sqlite-style, before
      ],
    });
    expect(r).toMatchObject({ deploys: 1, carried: 3, validated: 1 });
    expect(r.not_validated.map(g => g.task_id)).toEqual(["b", "c"]);
  });
});
