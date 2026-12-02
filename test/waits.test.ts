// gh-325: typed wait subscriptions — auto-subscribe on blockers/jobs, resolve
// on task/evidence/job transitions, wake per wake_mode. Runs on SQLite always
// and on Postgres when DATABASE_URL points at a disposable test database.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} task waits`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    // Unique ids so Postgres runs don't collide across tests/reruns.
    let n = 0;
    const uid = (p: string) => `${p}-${randomUUID().slice(0, 6)}-${n++}`;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-waits-"));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(process.env.DATABASE_URL!);
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    async function finish(id: string) {
      await store.reportEvidence({ task_id: id, agent_id: "impl", kind: "test_run", exit_code: 0, ac_ids: ["ac"] });
      expect(await store.completeTask(id, "impl")).toHaveProperty("completed", id);
    }
    const events = async (action: string) => (await store.auditLog(2000)).filter((e: any) => e.action === action);
    const data = (e: any) => typeof e.data === "string" ? JSON.parse(e.data) : e.data;

    it("ac1: wait_on / list_waits / cancel_wait round-trip with validation", async () => {
      const t = await store.createTask({ id: uid("t"), title: "t" });
      const other = await store.createTask({ id: uid("o"), title: "o" });
      expect(await store.waitOn({ task_id: t.id, agent_id: "a", wait_kind: "nope" })).toHaveProperty("error");
      expect(await store.waitOn({ task_id: t.id, agent_id: "a", wait_kind: "task_done" })).toHaveProperty("error");
      expect(await store.waitOn({ task_id: t.id, agent_id: "a", wait_kind: "task_done", target_ref: "missing" })).toHaveProperty("error");
      expect(await store.waitOn({ task_id: t.id, agent_id: "a", wait_kind: "ci_check", wake_mode: "email" })).toHaveProperty("error");
      const w = await store.waitOn({ task_id: t.id, agent_id: "a", wait_kind: "task_done", target_ref: other.id, resume_ref: "branch:uw/x" });
      expect(w).toMatchObject({ task_id: t.id, agent_id: "a", wait_kind: "task_done", target_ref: other.id, wake_mode: "inbox", resume_ref: "branch:uw/x", resolved_at: null });
      expect(await store.listWaits({ task_id: t.id })).toHaveLength(1);
      expect(await store.cancelWait(w.id, "someone-else")).toHaveProperty("error");
      const cancelled = await store.cancelWait(w.id, "a");
      expect(cancelled.resolved_at).toBeTruthy();
      expect(cancelled.resolution).toMatchObject({ reason: "cancelled" });
      expect(await store.listWaits({ task_id: t.id })).toHaveLength(0);
      expect(await store.listWaits({ task_id: t.id, include_resolved: true })).toHaveLength(1);
    });

    it("ac2: claim refused on blockers auto-registers one all_blockers wait (opt-out honoured)", async () => {
      const a = await store.createTask({ id: uid("a"), title: "blocker" });
      const b = await store.createTask({ id: uid("b"), title: "dependent", blocked_by: [a.id] });
      const first = await store.claimTask(b.id, "agent-1");
      expect(first.error).toContain("blocked by unfinished tasks");
      expect(first.wait).toMatchObject({ task_id: b.id, agent_id: "agent-1", wait_kind: "all_blockers", wake_mode: "inbox" });
      const again = await store.claimTask(b.id, "agent-1");
      expect(again.wait).toMatchObject({ id: first.wait.id, deduped: true });
      expect(await store.listWaits({ task_id: b.id })).toHaveLength(1);
      const optOut = await store.claimTask(b.id, "agent-2", undefined, undefined, { auto_wait: false });
      expect(optOut.error).toBeTruthy();
      expect(optOut.wait).toBeUndefined();
      expect(await store.listWaits({ agent_id: "agent-2" })).toHaveLength(0);
    });

    it("ac2/ac3: blocked artifact waits on blockers; completing them resolves, audits, and delivers to inbox", async () => {
      const a = await store.createTask({ id: uid("a"), title: "blocker 1" });
      const c = await store.createTask({ id: uid("c"), title: "blocker 2" });
      const b = await store.createTask({ id: uid("b"), title: "dependent", blocked_by: [a.id, c.id] });
      const inboxAgent = uid("agent");
      const art1 = await store.postArtifact({ task_id: b.id, agent_id: inboxAgent, kind: "blocked", content: "need a + c" });
      expect(art1.wait).toMatchObject({ wait_kind: "all_blockers", blocker_artifact_id: art1.id, wake_mode: "inbox" });
      const art2 = await store.postArtifact({ task_id: b.id, agent_id: inboxAgent, kind: "blocked", content: "still blocked" });
      expect(art2.wait).toMatchObject({ id: art1.wait.id, blocker_artifact_id: art2.id, deduped: true });
      const progress = await store.recordProgress({ task_id: b.id, agent_id: inboxAgent, status: "blocked", summary: "waiting on blockers" });
      expect(progress.wait).toMatchObject({ id: art1.wait.id, deduped: true });
      expect(await store.listWaits({ task_id: b.id })).toHaveLength(1);

      await finish(a.id);
      expect((await store.listWaits({ task_id: b.id }))[0].resolved_at).toBeNull();
      await finish(c.id);
      const [resolved] = await store.listWaits({ task_id: b.id, include_resolved: true });
      expect(resolved.resolved_at).toBeTruthy();
      expect(resolved.resolution).toMatchObject({ reason: "all_blockers_done", last_blocker_id: c.id });
      const ev = (await events("wait_resolved")).find((e: any) => e.entity_id === resolved.id);
      expect(data(ev)).toMatchObject({ task_id: b.id, agent_id: inboxAgent, wake_mode: "inbox", wait_kind: "all_blockers", blocker_artifact_id: art2.id });
      const mail = await store.inbox(inboxAgent);
      expect(mail.some((m: any) => m.body.includes(`wait ${resolved.id} resolved`) && m.task_id === b.id)).toBe(true);
    });

    it("ac2/ac3: submit_job auto-registers job_done; finishing the job resolves and wakes the submitter", async () => {
      const t = await store.createTask({ id: uid("t"), title: "with job" });
      const submitter = uid("sub");
      const job = await store.submitJob({ task_id: t.id, agent_id: submitter, type: "test", command: "npm test" });
      expect(job.wait).toMatchObject({ wait_kind: "job_done", target_ref: job.id, agent_id: submitter });
      const quiet = await store.submitJob({ task_id: t.id, agent_id: submitter, type: "test", command: "npm test", auto_wait: false });
      expect(quiet.wait).toBeUndefined();
      expect(await store.listWaits({ task_id: t.id })).toHaveLength(1);
      // drain other queued jobs (Postgres DB may be shared) until ours is leased
      const runner = uid("runner");
      let leased: any;
      for (let i = 0; i < 200 && leased?.id !== job.id; i++) {
        leased = await store.nextJob(runner);
        if (!leased) break;
        if (leased.id !== job.id) await store.finishJob(leased.id, "done", "", runner, leased.lease_token);
      }
      expect(leased?.id).toBe(job.id);
      await store.finishJob(job.id, "failed", "boom", runner, leased.lease_token);
      const [w] = await store.listWaits({ task_id: t.id, include_resolved: true });
      expect(w.resolution).toMatchObject({ reason: "job_done", job_id: job.id, job_status: "failed" });
      expect((await store.inbox(submitter)).some((m: any) => m.body.includes(job.id))).toBe(true);
    });

    it("ac3: passing ci_check / review evidence resolves matching waits; failing runs do not", async () => {
      const t = await store.createTask({ id: uid("t"), title: "ci" });
      const anyCheck = await store.waitOn({ task_id: t.id, agent_id: "a", wait_kind: "ci_check" });
      const named = await store.waitOn({ task_id: t.id, agent_id: "a", wait_kind: "ci_check", target_ref: "build" });
      const review = await store.waitOn({ task_id: t.id, agent_id: "a", wait_kind: "pr_review", wake_mode: "partyline" });
      await store.reportEvidence({ task_id: t.id, agent_id: "ci", kind: "ci_check", command: "build", exit_code: 1, output: "red" });
      expect(await store.listWaits({ task_id: t.id })).toHaveLength(3);
      await store.reportEvidence({ task_id: t.id, agent_id: "ci", kind: "ci_check", command: "lint", exit_code: 0, output: "green" });
      let open = (await store.listWaits({ task_id: t.id })).map((w: any) => w.id).sort();
      expect(open).toEqual([named.id, review.id].sort());
      await store.reportEvidence({ task_id: t.id, agent_id: "ci", kind: "ci_check", command: "build", exit_code: 0, output: "green" });
      await store.reportEvidence({ task_id: t.id, agent_id: "rev", kind: "review", output: "LGTM" });
      expect(await store.listWaits({ task_id: t.id })).toHaveLength(0);
      const all = await store.listWaits({ task_id: t.id, include_resolved: true });
      expect(all.find((w: any) => w.id === anyCheck.id).resolution).toMatchObject({ reason: "ci_check", command: "lint" });
      expect(all.find((w: any) => w.id === review.id).resolution).toMatchObject({ reason: "pr_review" });
      // partyline waits emit the audit event but no inbox message
      expect((await events("wait_resolved")).some((e: any) => e.entity_id === review.id)).toBe(true);
    });

    it("ac3: task_done waits resolve on completion; waits on an already-done target resolve immediately", async () => {
      const target = await store.createTask({ id: uid("tgt"), title: "target" });
      const waiter = await store.createTask({ id: uid("w"), title: "waiter" });
      const w = await store.waitOn({ task_id: waiter.id, agent_id: "a", wait_kind: "task_done", target_ref: target.id });
      expect(w.resolved_at).toBeNull();
      await finish(target.id);
      const [done] = await store.listWaits({ task_id: waiter.id, include_resolved: true });
      expect(done.resolution).toMatchObject({ reason: "task_done", target_task_id: target.id });
      const late = await store.waitOn({ task_id: waiter.id, agent_id: "b", wait_kind: "task_done", target_ref: target.id });
      expect(late.resolved_at).toBeTruthy();
      expect(late.resolution).toMatchObject({ already: true });
    });

    it("ac3/ac4: redispatch waits reopen a parked task; bare blocked waits clear when reopened", async () => {
      const a = await store.createTask({ id: uid("a"), title: "blocker" });
      const b = await store.createTask({ id: uid("b"), title: "parked", blocked_by: [a.id] });
      const art = await store.postArtifact({ task_id: b.id, agent_id: "w", kind: "blocked", content: "x", wake_mode: "redispatch" });
      expect(art.wait).toMatchObject({ wait_kind: "all_blockers", wake_mode: "redispatch" });
      await store.setTaskStatus(b.id, "blocked", "ops");
      await finish(a.id);
      expect((await store.getTask(b.id)).status).toBe("open");

      const lone = await store.createTask({ id: uid("lone"), title: "no blockers" });
      const bare = await store.postArtifact({ task_id: lone.id, agent_id: "w", kind: "blocked", content: "need human" });
      expect(bare.wait).toMatchObject({ wait_kind: "external_context", target_ref: "blocked" });
      await store.setTaskStatus(lone.id, "blocked", "ops");
      await store.setTaskStatus(lone.id, "open", "human");
      const [w] = await store.listWaits({ task_id: lone.id, include_resolved: true });
      expect(w.resolution).toMatchObject({ reason: "task_reopened" });
    });

    it("ac4: an explicit wait_for predicate overrides the derived wait", async () => {
      const t = await store.createTask({ id: uid("t"), title: "t" });
      const res = await store.postArtifact({ task_id: t.id, agent_id: "w", kind: "blocked", content: "ci red",
        wait_for: { kind: "ci_check", target_ref: "e2e", resume_ref: "branch:uw/t" } });
      expect(res.wait).toMatchObject({ wait_kind: "ci_check", target_ref: "e2e", resume_ref: "branch:uw/t", blocker_artifact_id: res.id });
      const bad = await store.postArtifact({ task_id: t.id, agent_id: "w", kind: "blocked", content: "x", wait_for: { kind: "job_done" } as any });
      expect(bad.wait).toHaveProperty("error");
      expect(await store.postArtifact({ task_id: t.id, agent_id: "w", kind: "blocked", content: "x", auto_wait: false })).not.toHaveProperty("wait");
    });

    it("review fixes: clearing blocked_by resolves all_blockers; re-registration keeps wake_mode; claimed redispatch falls back to inbox", async () => {
      const a = await store.createTask({ id: uid("a"), title: "blocker" });
      const b = await store.createTask({ id: uid("b"), title: "dependent", blocked_by: [a.id] });
      const agent = uid("agent");
      const worker = await store.postArtifact({ task_id: b.id, agent_id: agent, kind: "blocked", content: "x", wake_mode: "redispatch" });
      expect(worker.wait.wake_mode).toBe("redispatch");
      const refused = await store.claimTask(b.id, agent);
      expect(refused.wait).toMatchObject({ id: worker.wait.id, wake_mode: "redispatch", deduped: true });
      await store.updateTask(b.id, { blocked_by: [] }, "groomer");
      const [w] = await store.listWaits({ task_id: b.id, include_resolved: true });
      expect(w.resolution).toMatchObject({ reason: "all_blockers_done", cleared_by: "groomer" });

      const c = await store.createTask({ id: uid("c"), title: "claimed waiter" });
      const holder = uid("holder");
      expect(await store.claimTask(c.id, holder)).not.toHaveProperty("error");
      await store.waitOn({ task_id: c.id, agent_id: holder, wait_kind: "pr_review", wake_mode: "redispatch" });
      await store.reportEvidence({ task_id: c.id, agent_id: "rev", kind: "review", output: "LGTM" });
      expect((await store.inbox(holder)).some((m: any) => m.body.includes("pr_review"))).toBe(true);
    });

    it("review fixes: ci_check evidence without an explicit exit 0 does not resolve", async () => {
      const t = await store.createTask({ id: uid("t"), title: "ci" });
      await store.waitOn({ task_id: t.id, agent_id: "a", wait_kind: "ci_check" });
      await store.reportEvidence({ task_id: t.id, agent_id: "ci", kind: "ci_check", output: "pending?" });
      expect(await store.listWaits({ task_id: t.id })).toHaveLength(1);
    });

    it("closing the waiting task retires its open waits without waking anyone", async () => {
      const t = await store.createTask({ id: uid("t"), title: "t", ac_ids: ["ac"] });
      await store.waitOn({ task_id: t.id, agent_id: "impl", wait_kind: "ci_check" });
      await store.reportEvidence({ task_id: t.id, agent_id: "impl", kind: "test_run", exit_code: 0, ac_ids: ["ac"] });
      await store.completeTask(t.id, "impl");
      const [w] = await store.listWaits({ task_id: t.id, include_resolved: true });
      expect(w.resolution).toMatchObject({ reason: "task_closed" });
      const ev = (await events("wait_resolved")).find((e: any) => e.entity_id === w.id);
      expect(data(ev)).toMatchObject({ delivered: false });
    });
  });
}
