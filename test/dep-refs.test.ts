import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { dependencyRefCandidates } from "../src/dep-refs.js";
import type { IStore } from "../src/istore.js";

describe("dependencyRefCandidates", () => {
  it("maps human-facing refs to task-id candidates", () => {
    expect(dependencyRefCandidates("gh-611")[0]).toBe("gh-611");
    expect(dependencyRefCandidates("#611")).toEqual(["#611", "gh-611", "pr-611"]);
    expect(dependencyRefCandidates("pr-88")).toEqual(["pr-88"]);
    expect(dependencyRefCandidates("https://github.com/underwright/underwright/issues/611"))
      .toContain("gh-611");
    expect(dependencyRefCandidates("https://github.com/o/r/pull/88"))
      .toEqual(["https://github.com/o/r/pull/88", "pr-88"]);
    expect(dependencyRefCandidates("o/r#4")).toEqual(["o/r#4", "gh-r-4", "gh-4", "pr-4"]);
    expect(dependencyRefCandidates("task-abc123")).toEqual(["task-abc123"]);
  });
});

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} dep-ref resolution (gh-642)`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-deprefs-"));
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

    it("resolves #N, pr-N, and issue/PR URLs to task ids on create and update", async () => {
      const issue = await store.createTask({ id: "gh-300", title: "issue 300" });
      const pr = await store.createTask({ id: "pr-55", title: "pr 55" });
      const b = await store.createTask({ title: "dependent", blocked_by: ["#300", "https://github.com/o/r/pull/55"] });
      expect(b).toMatchObject({ status: "blocked", blocked_by: expect.arrayContaining(["gh-300", "pr-55"]) });
      const c = await store.createTask({ title: "updater" });
      expect(await store.updateTask(c.id, { blocked_by: ["underwright/underwright#300"] }, "a"))
        .toHaveProperty("blocked_by", ["gh-300"]);
    });

    it("rejects unresolvable refs naming the original ref", async () => {
      const res = await store.createTask({ title: "bad", blocked_by: ["#99999"] });
      expect(res).toHaveProperty("error");
      expect(res.error).toContain("#99999");
    });

    async function insertFailedJob(id: string, taskId: string, dedupe: string, outcome: string, finishedAt: string) {
      if (backend === "sqlite") {
        const db = new Database(join(dir, "store.db"));
        db.prepare(`INSERT INTO jobs (id,task_id,agent_id,type,command,dedupe_key,status,outcome_reason,finished_at)
          VALUES (?,?,?,'node','',?,'failed',?,?)`).run(id, taskId, "agent-x", dedupe, outcome, finishedAt);
        db.close();
      } else {
        await (store as any).sql`INSERT INTO jobs (id,task_id,agent_id,type,command,dedupe_key,status,outcome_reason,finished_at)
          VALUES (${id},${taskId},'agent-x','node','',${dedupe},'failed',${outcome},${finishedAt})`;
      }
    }

    it("auto-blocks a task after 3 consecutive failed dispatch jobs", async () => {
      const t = await store.createTask({ title: "burner" });
      const dedupe = `dispatch:${t.id}`;
      for (let i = 1; i <= 3; i++) await insertFailedJob(`job-f${i}`, t.id, dedupe, "exit_nonzero", `2026-12-13T0${i}:00:00Z`);
      await (store as any).dispatchFailStreakCeiling({ task_id: t.id, agent_id: "agent-x", dedupe_key: dedupe }, "test", "job-f3", "exit_nonzero");
      expect(await store.getTask(t.id)).toMatchObject({ status: "blocked" });
      const arts = await store.listArtifacts(t.id);
      expect(arts.some((a: any) => a.kind === "blocked" && a.title === "dispatch-fail-ceiling")).toBe(true);
    });

    it("does not block on fewer than 3 failures or on quota outcomes", async () => {
      const t = await store.createTask({ title: "transient" });
      const dedupe = `dispatch:${t.id}`;
      await insertFailedJob("job-t1", t.id, dedupe, "exit_nonzero", "2026-12-13T01:00:00Z");
      await insertFailedJob("job-t2", t.id, dedupe, "exit_nonzero", "2026-12-13T02:00:00Z");
      await (store as any).dispatchFailStreakCeiling({ task_id: t.id, agent_id: "agent-x", dedupe_key: dedupe }, "test", "job-t2", "exit_nonzero");
      expect(await store.getTask(t.id)).toMatchObject({ status: "open" });
      // third failure is quota — environmental, does not trip the ceiling
      await insertFailedJob("job-t3", t.id, dedupe, "quota_exhausted", "2026-12-13T03:00:00Z");
      await (store as any).dispatchFailStreakCeiling({ task_id: t.id, agent_id: "agent-x", dedupe_key: dedupe }, "test", "job-t3", "quota_exhausted");
      expect(await store.getTask(t.id)).toMatchObject({ status: "open" });
    });

    it("gh-802/gh-801: lease_lost and env_broken outcomes never trip the ceiling, work_failed does", async () => {
      for (const outcome of ["lease_lost/outcome_unknown", "lease_lost/requeued", "env_broken", "permission_refused", "auth"]) {
        const t = await store.createTask({ title: `transient-${outcome}` });
        const dedupe = `dispatch:${t.id}`;
        for (let i = 1; i <= 3; i++) await insertFailedJob(`job-${outcome.replace(/\W/g, "")}${i}`, t.id, dedupe, outcome, `2026-12-13T0${i}:00:00Z`);
        await (store as any).dispatchFailStreakCeiling({ task_id: t.id, agent_id: "agent-x", dedupe_key: dedupe }, "test", "job-x3", outcome);
        expect(await store.getTask(t.id), outcome).toMatchObject({ status: "open" });
      }
      const t = await store.createTask({ title: "real-work-failures" });
      const dedupe = `dispatch:${t.id}`;
      for (let i = 1; i <= 3; i++) await insertFailedJob(`job-w${i}`, t.id, dedupe, "work_failed", `2026-12-13T0${i}:00:00Z`);
      await (store as any).dispatchFailStreakCeiling({ task_id: t.id, agent_id: "agent-x", dedupe_key: dedupe }, "test", "job-w3", "work_failed");
      expect(await store.getTask(t.id)).toMatchObject({ status: "blocked" });
    });
  });
}
