import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} dependency edges`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-deps-"));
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

    async function finish(id: string) {
      await store.reportEvidence({ task_id: id, agent_id: "a", kind: "test_run", exit_code: 0, ac_ids: ["ac"], output: "https://github.com/o/r/pull/1" });
      expect(await store.completeTask(id, "a")).toHaveProperty("completed", id);
    }

    it("creates deduplicated edges, exposes both directions, and filters the board/list", async () => {
      const a = await store.createTask({ title: "blocker" });
      const b = await store.createTask({ title: "dependent", blocked_by: [a.id, a.id] });
      expect(b).toMatchObject({ status: "blocked", blocked_by: [a.id], unfinished_blockers: [a.id], blocks: [] });
      expect(await store.getTask(a.id)).toHaveProperty("blocks", [b.id]);
      expect((await store.board()).tasks.find((t: any) => t.id === b.id)).toMatchObject({ status: "blocked", blocked_by: [a.id] });
      expect((await store.listTasks("blocked")).some(t => t.id === b.id)).toBe(true);
      expect((await store.listTasks("open")).some(t => t.id === b.id)).toBe(false);
    });

    it("replaces and clears edges without losing them on unrelated updates", async () => {
      const a = await store.createTask({ title: "a" });
      const b = await store.createTask({ title: "b" });
      const c = await store.createTask({ title: "c", blocked_by: [a.id] });
      expect(await store.updateTask(c.id, { title: "renamed" }, "a")).toHaveProperty("blocked_by", [a.id]);
      expect(await store.updateTask(c.id, { blocked_by: [b.id] }, "a")).toHaveProperty("blocked_by", [b.id]);
      expect(await store.getTask(a.id)).toHaveProperty("blocks", []);
      expect(await store.getTask(b.id)).toHaveProperty("blocks", [c.id]);
      expect(await store.updateTask(c.id, { blocked_by: [] }, "a")).toMatchObject({ status: "open", blocked_by: [] });
      expect(await store.getTask(b.id)).toHaveProperty("blocks", []);
    });

    it("rejects missing blockers and self edges with no partial writes", async () => {
      const a = await store.createTask({ title: "a" });
      expect(await store.createTask({ id: "invalid-create", title: "bad", blocked_by: [a.id, "missing"] })).toHaveProperty("error");
      expect(await store.getTask("invalid-create")).toBeNull();
      expect(await store.createTask({ id: "self-create", title: "bad", blocked_by: ["self-create"] })).toHaveProperty("error");
      const b = await store.createTask({ title: "b", blocked_by: [a.id] });
      expect(await store.updateTask(b.id, { title: "bad", blocked_by: ["missing"] }, "a")).toHaveProperty("error");
      expect(await store.getTask(b.id)).toMatchObject({ title: "b", blocked_by: [a.id] });
      expect(await store.updateTask(b.id, { blocked_by: [b.id] }, "a")).toHaveProperty("error");
    });

    it("rejects transitive cycles without altering existing edges", async () => {
      const a = await store.createTask({ title: "a" });
      const b = await store.createTask({ title: "b", blocked_by: [a.id] });
      const c = await store.createTask({ title: "c", blocked_by: [b.id] });
      expect((await store.updateTask(a.id, { blocked_by: [c.id] }, "a")).error).toContain("cycle");
      expect(await store.getTask(a.id)).toHaveProperty("blocked_by", []);
      expect(await store.getTask(c.id)).toHaveProperty("blocked_by", [b.id]);
    });

    it("gates claims even without DoR policy and allows them after all blockers finish", async () => {
      const a = await store.createTask({ title: "a" });
      const b = await store.createTask({ title: "b" });
      await store.reportEvidence({ task_id: a.id, agent_id: "a", kind: "test_run", output: "ok" });
      await store.setTaskStatus(a.id, "in_review", "a");
      const c = await store.createTask({ title: "c", blocked_by: [a.id, b.id] });
      expect((await store.claimTask(c.id, "a")).error).toContain(a.id);
      expect(await store.getTask(c.id)).toHaveProperty("claim", null);
      await finish(a.id);
      expect((await store.claimTask(c.id, "a")).error).toContain(b.id);
      await finish(b.id);
      expect(await store.claimTask(c.id, "a")).not.toHaveProperty("error");
    });

    it("gh-196: a review task whose subject is in_review is claimable (dispatch/claim dep parity)", async () => {
      // Regression for the live stall: dispatch admitted review tasks whose
      // subject reached in_review (gh-179), while claimTask still counted the
      // subject as unfinished — dispatchable but unclaimable.
      const subject = await store.createTask({ title: "subject" });
      await store.reportEvidence({ task_id: subject.id, agent_id: "impl", kind: "test_run", output: "ok" });
      await store.setTaskStatus(subject.id, "in_review", "impl");
      const review = await store.createTask({ title: "review", type: "review", blocked_by: [subject.id] });
      expect((await store.getTask(review.id)).unfinished_blockers).toEqual([]);
      const claim = await store.claimTask(review.id, "reviewer") as any;
      expect(claim.error).toBeUndefined();
      expect(claim.agent_id).toBe("reviewer");
      // non-review dependents still wait for 'done'
      const follower = await store.createTask({ title: "follower", blocked_by: [subject.id] });
      expect((await store.claimTask(follower.id, "w") as any).error).toContain(subject.id);
    });

    it("reports blocker progress and publishes one unblocked event on the final completion", async () => {
      const a = await store.createTask({ title: "a" });
      const b = await store.createTask({ title: "b" });
      const c = await store.createTask({ title: "c", blocked_by: [a.id, b.id] });
      await store.watchTask("dep-watcher", c.id);
      // Drain messages from previous Postgres runs, if any.
      await store.inbox("dep-watcher");
      expect(await store.completeTask(a.id, "a")).toHaveProperty("error");
      expect(await store.inbox("dep-watcher")).toEqual([]);
      await finish(a.id);
      const progress = await store.inbox("dep-watcher");
      expect(progress).toHaveLength(1);
      expect(progress[0].body).toContain(b.id);
      expect(progress[0].body).not.toContain("unblocked");
      expect((await store.auditLog(100)).some(e => e.entity_id === c.id && e.action === "blocker_completed")).toBe(true);
      expect(await store.getTask(c.id)).toHaveProperty("status", "blocked");
      await finish(b.id);
      expect(await store.getTask(c.id)).toMatchObject({ status: "open", blocked_by: [a.id, b.id].sort(), unfinished_blockers: [] });
      const notes = await store.inbox("dep-watcher");
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ task_id: c.id, from_agent: "underwright" });
      expect(notes[0].body).toContain("unblocked");
      const events = (await store.auditLog(100)).filter(e => e.entity_id === c.id && e.action === "unblocked");
      expect(events).toHaveLength(1);
      const data = typeof events[0].data === "string" ? JSON.parse(events[0].data) : events[0].data;
      expect(data.blocker_id).toBe(b.id);
      await store.completeTask(b.id, "a");
      expect(await store.inbox("dep-watcher")).toEqual([]);
      expect((await store.auditLog(100)).filter(e => e.entity_id === c.id && e.action === "unblocked")).toHaveLength(1);
    });

    it("handles sync status completion and reopening, while preserving manual blocks", async () => {
      const a = await store.createTask({ title: "a" });
      const b = await store.createTask({ title: "b", blocked_by: [a.id] });
      const c = await store.createTask({ title: "c", blocked_by: [a.id] });
      await store.setTaskStatus(c.id, "blocked", "human");
      await store.watchTask("sync-watcher", b.id);
      await store.inbox("sync-watcher");
      await store.setTaskStatus(a.id, "done", "sync");
      expect(await store.getTask(b.id)).toHaveProperty("status", "open");
      expect(await store.getTask(c.id)).toHaveProperty("status", "blocked");
      expect(await store.inbox("sync-watcher")).toHaveLength(1);
      await store.setTaskStatus(a.id, "open", "sync");
      expect(await store.getTask(b.id)).toHaveProperty("status", "blocked");
      expect(await store.claimTask(b.id, "a")).toHaveProperty("error");
    });

    it("accepts already completed blockers without blocking or sending spurious events", async () => {
      const a = await store.createTask({ title: "a" });
      await finish(a.id);
      const b = await store.createTask({ title: "b", blocked_by: [a.id] });
      expect(b).toMatchObject({ status: "open", blocked_by: [a.id], unfinished_blockers: [] });
      expect(await store.claimTask(b.id, "a")).not.toHaveProperty("error");
    });

    it("reopens explicit blocked tasks under watch.unblock policy and posts a blocker-resolved artifact (gh-324)", async () => {
      const policyPath = join(dir, "unblock-policy.json");
      writeFileSync(policyPath, JSON.stringify({
        dod: {},
        enforcement: "observe",
        watch: { unblock: { enabled: true, rules: [{ dep_satisfied: true, action: "reopen" }] } },
      }));
      process.env.UNDERWRIGHT_POLICY = policyPath;

      const blocker = await store.createTask({ title: "prereq fix", spec_ref: "https://github.com/org/repo/issues/10" });
      const dep = await store.createTask({ title: "downstream work", blocked_by: [blocker.id] });
      const blockedArt = await store.postArtifact({ task_id: dep.id, agent_id: "worker-1", kind: "blocked", content: "waiting on prereq" });
      await store.setTaskStatus(dep.id, "blocked", "worker-1");
      await store.watchTask("dep-watcher-reopen", dep.id);
      await store.inbox("dep-watcher-reopen");

      await finish(blocker.id);

      const refreshed = await store.getTask(dep.id);
      expect(refreshed).toMatchObject({ status: "open", unfinished_blockers: [] });
      const mail = await store.inbox("dep-watcher-reopen");
      expect(mail).toHaveLength(1);
      expect(mail[0].body).toContain("unblocked");
      expect(mail[0].body).toContain("reopened");
      const resolution = (await store.listArtifacts(dep.id)).find((art: any) =>
        art.kind === "note" && art.agent_id === "underwright" && String(art.title).startsWith("Blocker resolved:"));
      expect(resolution).toBeTruthy();
      expect(resolution.content).toContain(blocker.id);
      expect(resolution.content).toContain(blockedArt.id);
    });

    it("notifies watchers and logs unblocked when updateTask clears blocked_by (gh-324)", async () => {
      const a = await store.createTask({ title: "blocker" });
      const b = await store.createTask({ title: "dependent", blocked_by: [a.id] });
      await store.watchTask("clear-watcher", b.id);
      await store.inbox("clear-watcher");

      await store.updateTask(b.id, { blocked_by: [] }, "triage");

      const mail = await store.inbox("clear-watcher");
      expect(mail).toHaveLength(1);
      expect(mail[0].body).toContain("unblocked");
      expect(mail[0].body).toContain("dependencies cleared");
      expect((await store.auditLog(100)).some(e => e.entity_id === b.id && e.action === "unblocked")).toBe(true);
    });

    it("reopen_task returns a dep-free stored-blocked task to open with a status:open audit event (gh-571)", async () => {
      const t = await store.createTask({ title: "parked" });
      await store.setTaskStatus(t.id, "blocked", "escalation");
      expect(await store.getTask(t.id)).toMatchObject({ status: "blocked", unfinished_blockers: [] });
      const r = await store.reopenTask(t.id, "triage", "cause resolved");
      expect(r).toMatchObject({ id: t.id, status: "open", reopened: true });
      expect(await store.getTask(t.id)).toHaveProperty("status", "open");
      const ev = (await store.auditLog(100)).filter(e => e.entity_id === t.id && e.action === "status:open");
      expect(ev).toHaveLength(1);
      const data = typeof ev[0].data === "string" ? JSON.parse(ev[0].data) : ev[0].data;
      expect(data).toMatchObject({ from: "blocked", reopened: true, reason: "cause resolved" });
      expect(ev[0].actor).toBe("triage");
      expect(await store.claimTask(t.id, "a")).not.toHaveProperty("error");
    });

    it("reopen_task refuses a blocked task with an unfinished blocker, and non-blocked tasks (gh-571)", async () => {
      const a = await store.createTask({ title: "blocker" });
      const b = await store.createTask({ title: "dependent", blocked_by: [a.id] });
      expect(b.status).toBe("blocked");
      await store.setTaskStatus(b.id, "blocked", "escalation"); // stored blocked, not just dep-derived
      const r = await store.reopenTask(b.id, "triage");
      expect(r.error).toContain(a.id);
      expect(await store.getTask(b.id)).toHaveProperty("status", "blocked");
      expect((await store.auditLog(100)).some(e => e.entity_id === b.id && e.action === "status:open")).toBe(false);
      expect((await store.reopenTask(a.id, "triage")).error).toContain("not blocked");
      expect((await store.reopenTask("missing-task", "triage")).error).toContain("not found");
    });

    it("update_task(blocked_by=[]) reopens a dep-free stored-blocked task under watch.unblock policy (gh-571)", async () => {
      const policyPath = join(dir, "unblock-policy.json");
      writeFileSync(policyPath, JSON.stringify({
        dod: {}, enforcement: "observe",
        watch: { unblock: { enabled: true, rules: [{ dep_satisfied: true, action: "reopen" }] } },
      }));
      process.env.UNDERWRIGHT_POLICY = policyPath;
      const t = await store.createTask({ title: "parked no deps" });
      await store.setTaskStatus(t.id, "blocked", "escalation");
      expect(await store.updateTask(t.id, { blocked_by: [] }, "triage")).toMatchObject({ status: "open", blocked_by: [] });
      const ev = (await store.auditLog(100)).filter(e => e.entity_id === t.id && e.action === "unblocked");
      expect(ev).toHaveLength(1);
    });

    it("update_task(blocked_by=[]) leaves a dep-free blocked task blocked when the reopen policy is off (gh-571)", async () => {
      const t = await store.createTask({ title: "parked no deps, no policy" });
      await store.setTaskStatus(t.id, "blocked", "escalation");
      expect(await store.updateTask(t.id, { blocked_by: [] }, "triage")).toHaveProperty("status", "blocked");
      expect((await store.auditLog(100)).some(e => e.entity_id === t.id && e.action === "unblocked")).toBe(false);
    });

    it("notifies watchers when reportEvidence records ci_check, review, or deploy evidence (gh-324)", async () => {
      const t = await store.createTask({ title: "watched task" });
      await store.watchTask("ev-watcher", t.id);
      await store.inbox("ev-watcher");

      await store.reportEvidence({ task_id: t.id, agent_id: "runner", kind: "test_run", exit_code: 0, output: "unit tests ok" });
      expect(await store.inbox("ev-watcher")).toEqual([]);

      await store.reportEvidence({ task_id: t.id, agent_id: "github-webhook", kind: "ci_check", exit_code: 0, output: "check_run build: success\nhttps://ci/1" });
      await store.reportEvidence({ task_id: t.id, agent_id: "github:alice", kind: "review", exit_code: 1, output: "pull_request_review changes_requested" });
      await store.reportEvidence({ task_id: t.id, agent_id: "deployer", kind: "deploy", exit_code: 0, output: "deployed build.1352" });

      const mail = await store.inbox("ev-watcher");
      expect(mail).toHaveLength(3);
      expect(mail[0].body).toContain("ci_check (pass)");
      expect(mail[1].body).toContain("review (fail (exit 1))");
      expect(mail[2].body).toContain("deploy (pass)");
    });

    it("unblocks linked code-review tasks on subject in_review without duplicate unblock on done (gh-324)", async () => {
      const subject = await store.createTask({ title: "subject work" });
      const review = await store.createTask({ title: "code review", type: "review", review_of: subject.id, review_kind: "code" });
      await store.watchTask("rev-watcher", review.id);
      await store.inbox("rev-watcher");

      await store.reportEvidence({ task_id: subject.id, agent_id: "impl", kind: "test_run", exit_code: 0, output: "green", ac_ids: ["ac"] });
      await store.setTaskStatus(subject.id, "in_review", "impl");

      const first = await store.inbox("rev-watcher");
      expect(first).toHaveLength(1);
      expect(first[0].body).toContain("unblocked");

      await store.completeTask(subject.id, "impl");
      expect(await store.inbox("rev-watcher")).toEqual([]);
      expect((await store.auditLog(100)).filter(e => e.entity_id === review.id && e.action === "unblocked")).toHaveLength(1);
    });
  });
}

it("adds edge storage to an existing SQLite database and preserves it across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-deps-migration-"));
  const path = join(dir, "store.db");
  let store = new SqliteStore(path);
  try {
    const a = store.createTask({ title: "legacy task" });
    store.close();
    const db = new Database(path);
    db.exec("DROP TABLE task_dependencies"); // simulate the pre-edge schema
    db.close();
    store = new SqliteStore(path);
    const b = store.createTask({ title: "new task", blocked_by: [a.id] });
    store.close();
    store = new SqliteStore(path);
    expect(store.getTask(b.id)).toMatchObject({ status: "blocked", blocked_by: [a.id] });
    expect(store.getTask(a.id)).toHaveProperty("blocks", [b.id]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
