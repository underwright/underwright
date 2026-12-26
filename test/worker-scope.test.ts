// gh-154: worker bridge scope by task type — permission matrix on both backends.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { createWorkerServer } from "../src/node-worker.js";
import { groomPatch, selfPatch, workerScope } from "../src/worker-scope.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const launchSpec = { version: 1, kind: "launch-agent", workspace_id: "w", payload: { workspace_id: "w", harness: "codex", prompt: "go" } };

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} worker scope (gh-154)`, () => {
    let store: any;
    let dir: string;
    let oldPolicy: string | undefined;
    let nodeId: string | undefined;
    const u = () => randomUUID().slice(0, 8);
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-wscope-"));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(process.env.DATABASE_URL!);
    });
    afterEach(async () => {
      if (nodeId) await store.revokeNode(nodeId, "test-cleanup");
      nodeId = undefined;
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    /** Launch a worker for `taskId` and return its bridge token. */
    async function worker(taskId: string, agentId: string) {
      const secret = randomBytes(32).toString("hex");
      const e = await store.createNodeEnrollment({ version: 1, name: "n-" + u(), device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
      await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["w"] }, "admin");
      const issued = await store.exchangeNodeEnrollment(e.id, secret);
      nodeId = issued.node_id;
      const session = await store.startNodeSession(issued.token);
      await store.putNodeCapabilities(issued.token, session.session_id, 1, { protocol_version: 1, harnesses: [{ id: "codex", installed: true, auth_status: "ready", quota: { state: "available" } }] });
      await store.submitNodeTask({ task_id: taskId, agent_id: agentId, target_node_id: issued.node_id, node_spec: launchSpec });
      const job = await store.pollNodeJob(issued.token, session.session_id, 0);
      const w = await store.issueNodeWorker(issued.token, session.session_id, job.id, job.lease_token);
      expect(w.error).toBeUndefined();
      return { token: w.token as string, job };
    }

    async function auditFor(entityId: string) {
      return ((await store.auditLog(1000)) as any[]).filter(e => e.entity_id === entityId);
    }

    it("groom scope: board-wide reads, DoR update on subjects only, refused elsewhere", async () => {
      const groom = `groom-${u()}`, subject = `subj-${u()}`, other = `other-${u()}`, agent = `claude@test-${u()}`;
      await store.createTask({ id: groom, title: "groom backlog", type: "triage" });
      await store.createTask({ id: subject, title: "subject", blocked_by: [groom] });
      await store.createTask({ id: other, title: "not a subject" });
      const { token, job } = await worker(groom, agent);
      const call = (name: string, args: Record<string, unknown> = {}) => store.workerTool(token, name, args);

      expect(await call("board")).toMatchObject({ scope: "groom" });
      expect(await call("claim_task")).toMatchObject({ task_id: groom, agent_id: agent });
      // Board-wide reads.
      const listed = await call("list_tasks");
      expect(listed.map((t: any) => t.id)).toEqual(expect.arrayContaining([groom, subject, other]));
      expect(await call("get_task", { task_id: other })).toMatchObject({ id: other });

      // Subject update allowed — DoR fields, no claim on the subject.
      const updated = await call("update_task", { task_id: subject, type: "bug", estimate: "S", ac_ids: ["ac-1"], severity: "high", description: "groomed" });
      expect(updated.error).toBeUndefined();
      expect(updated).toMatchObject({ id: subject, type: "bug", estimate: "S", ac_ids: ["ac-1"], severity: "high", description: "groomed" });
      expect((await store.getTask(subject)).claim).toBeFalsy();

      // Audit names both the groom task and the subject, under the worker's agent_id.
      const events = await auditFor(subject);
      const ev = events.find(e => e.action === "subject_updated");
      expect(ev).toBeTruthy();
      expect(ev.actor).toBe(agent);
      const data = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
      expect(data).toMatchObject({ groom_task_id: groom, subject_task_id: subject, job_id: job.id });
      expect(data.fields.sort()).toEqual(["ac_ids", "description", "estimate", "severity", "type"]);
      expect(events.some(e => e.action === "updated" && e.actor === agent)).toBe(true);

      // Non-subject refused, own task refused, non-DoR fields refused — no writes.
      expect(await call("update_task", { task_id: other, estimate: "S" })).toMatchObject({ status_code: 403 });
      expect((await store.getTask(other)).estimate).toBe("");
      // gh-637: own task is a self patch now (SELF_PATCH_FIELDS only).
      expect(await call("update_task", { task_id: groom, estimate: "S" })).toMatchObject({ id: groom, estimate: "S" });
      expect(await call("update_task", { task_id: groom, type: "bug" })).toMatchObject({ status_code: 403 });
      expect(await call("update_task", { task_id: subject, title: "hijack" })).toMatchObject({ status_code: 403 });
      expect(await call("update_task", { task_id: subject, blocked_by: [] })).toMatchObject({ status_code: 403 });
      expect((await store.getTask(subject)).title).toBe("subject");
      expect((await store.getTask(subject)).blocked_by).toEqual([groom]);
      // Agent impersonation still refused; lifecycle tools stay on the own task.
      expect(await call("update_task", { task_id: subject, agent_id: "someone-else", estimate: "L" })).toMatchObject({ status_code: 403 });
      expect(await call("claim_task", { task_id: subject })).toMatchObject({ status_code: 403 });
      expect(await call("post_artifact", { task_id: other, kind: "note", content: "x" })).toMatchObject({ status_code: 403 });
    });

    it("review workers can read their subject's evidence and artifacts, but not writes or unrelated tasks", async () => {
      const subject = `subj-${u()}`, review = `review-${u()}`, other = `other-${u()}`, agent = `claude@test-${u()}`;
      await store.createTask({ id: subject, title: "implementation", type: "feature" });
      await store.reportEvidence({ task_id: subject, agent_id: "impl@test", kind: "test_run", command: "npm test", exit_code: 0, output: "ok" });
      await store.postArtifact({ task_id: subject, agent_id: "impl@test", kind: "note", title: "handoff", content: "implementation notes" });
      await store.createTask({ id: review, title: "review subject", type: "review", review_of: subject });
      await store.createTask({ id: other, title: "unrelated" });
      const { token } = await worker(review, agent);
      const call = (name: string, args: Record<string, unknown> = {}) => store.workerTool(token, name, args);

      expect(await call("get_task", { task_id: subject })).toMatchObject({ id: subject });
      const evidence = await call("get_evidence", { task_id: subject });
      expect(evidence.some((e: any) => e.command === "npm test")).toBe(true);
      const artifacts = await call("list_artifacts", { task_id: subject });
      expect(artifacts.some((a: any) => a.title === "handoff")).toBe(true);

      expect(await call("get_evidence", { task_id: other })).toMatchObject({ status_code: 403 });
      expect(await call("list_artifacts", { task_id: other })).toMatchObject({ status_code: 403 });
      expect(await call("post_artifact", { task_id: subject, kind: "note", content: "write attempt" })).toMatchObject({ status_code: 403 });
    });

    it("implementation tasks keep task-scoped tools (regression)", async () => {
      const impl = `impl-${u()}`, other = `other-${u()}`, agent = `claude@test-${u()}`;
      await store.createTask({ id: impl, title: "implement", type: "feature" });
      await store.createTask({ id: other, title: "blocked by impl", blocked_by: [impl] });
      const { token } = await worker(impl, agent);
      const call = (name: string, args: Record<string, unknown> = {}) => store.workerTool(token, name, args);

      const board = await call("board");
      expect(board.scope).toBe("task");
      expect(board.tasks.map((t: any) => t.id)).toEqual([impl]);
      expect(await call("get_task")).toMatchObject({ id: impl });
      expect(await call("get_task", { task_id: other })).toMatchObject({ error: "worker scope mismatch", status_code: 403 });
      expect(await call("list_tasks")).toMatchObject({ status_code: 403 });
      // Even a task it blocks is not a subject for an implementation task.
      expect(await call("update_task", { task_id: other, estimate: "S" })).toMatchObject({ status_code: 403 });
      expect((await store.getTask(other)).estimate).toBe("");
      expect((await store.getTask(impl)).estimate).toBe("");

      // gh-642: the worker may still record dependency edges on its own task —
      // blocked_by only, refs resolved to task ids, impersonation refused.
      const dep = `dep-${u()}`;
      await store.createTask({ id: dep, title: "dep" });
      await store.createTask({ id: "gh-777", title: "issue 777" });
      const edged = await call("update_task", { task_id: impl, blocked_by: ["#777", dep] });
      expect(edged.error).toBeUndefined();
      expect(edged.blocked_by).toEqual(expect.arrayContaining(["gh-777", dep]));
      expect(await call("update_task", { task_id: impl, blocked_by: [dep], title: "hijack" })).toMatchObject({ status_code: 403 });
      expect(await call("update_task", { task_id: impl, actor: "not-me", blocked_by: [dep] })).toMatchObject({ status_code: 403 });
      expect(await call("update_task", { task_id: impl, blocked_by: ["#nonexistent-zzz"] })).toHaveProperty("error");
      const last = await call("update_task", { task_id: impl, blocked_by: [dep] });
      expect(last.error).toBeUndefined();
      // gh-637: blocked_by is additive on self update — earlier edges are kept.
      expect((await store.getTask(impl)).blocked_by).toEqual(expect.arrayContaining(["gh-777", dep]));
    });

    it("gh-637: any worker records blockers on its own task and messages the human", async () => {
      const impl = `impl-${u()}`, gate = `gate-${u()}`, dep = `dep-${u()}`, other = `other-${u()}`, agent = `claude@test-${u()}`;
      await store.createTask({ id: gate, title: "groom gate" });
      await store.createTask({ id: dep, title: "external blocker" });
      await store.createTask({ id: other, title: "unrelated" });
      await store.createTask({ id: impl, title: "implement", type: "feature" });
      await store.updateTask(impl, { blocked_by: [gate] }, "test");
      const { token, job } = await worker(impl, agent);
      const call = (name: string, args: Record<string, unknown> = {}) => store.workerTool(token, name, args);

      // blocked_by is additive — the existing edge survives.
      const updated = await call("update_task", { task_id: impl, blocked_by: [dep], estimate: "L", ac_ids: ["ac-x"] });
      expect(updated.error).toBeUndefined();
      expect([...updated.blocked_by].sort()).toEqual([dep, gate].sort());
      expect(updated).toMatchObject({ estimate: "L", ac_ids: ["ac-x"] });
      expect((await store.getTask(dep)).blocks).toContain(impl);
      const ev = (await auditFor(impl)).find(e => e.action === "worker_self_updated");
      expect(ev?.actor).toBe(agent);
      const data = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
      expect(data).toMatchObject({ job_id: job.id, fields: expect.arrayContaining(["blocked_by", "estimate", "ac_ids"]) });
      // Empty list cannot drop edges.
      expect((await call("update_task", { blocked_by: [] })).blocked_by.sort()).toEqual([dep, gate].sort());

      // Refusals: other fields, bad values, unknown/self deps, other tasks — no writes.
      expect(await call("update_task", { title: "hijack" })).toMatchObject({ status_code: 403 });
      expect(await call("update_task", { estimate: "XL" })).toMatchObject({ status_code: 403 });
      expect(await call("update_task", { blocked_by: "dep" })).toMatchObject({ status_code: 403 });
      expect((await call("update_task", { blocked_by: ["no-such-task"] })).error).toBeTruthy();
      expect((await call("update_task", { blocked_by: [impl] })).error).toBeTruthy();
      expect(await call("update_task", { task_id: other, blocked_by: [dep] })).toMatchObject({ status_code: 403 });
      expect((await store.getTask(other)).blocked_by).toEqual([]);
      expect((await store.getTask(impl)).title).toBe("implement");

      // send_message always lands in the human's inbox from the worker, tagged with its task.
      const body = `blocked on creds ${u()}`;
      const sent = await call("send_message", { body, to: "someone-else", from: "spoof" });
      expect(sent.error).toBeUndefined();
      const inbox = await store.inbox("human", false);
      const m = inbox.find((x: any) => x.body === body);
      expect(m).toMatchObject({ from_agent: agent, task_id: impl });
    });
  });
}

it("bridge registers groom tools only for groom-scoped workers", () => {
  const tools = (scope: "task" | "groom") => Object.keys((createWorkerServer({} as any, "t", scope) as any)._registeredTools).sort();
  // gh-642 + gh-637: task scope gets update_task (self patch) too.
  expect(tools("task")).toContain("update_task");
  expect(tools("task")).not.toContain("list_tasks");
  expect(tools("task")).toEqual(expect.arrayContaining(["board", "get_task", "claim_task", "complete_task", "report_evidence", "update_task", "send_message"]));
  expect(tools("groom")).toEqual(expect.arrayContaining(["list_tasks", "update_task", ...tools("task")]));
});

it("scope and patch helpers", () => {
  expect(workerScope({ type: "triage" })).toBe("groom");
  expect(workerScope({ type: "groom" })).toBe("groom");
  for (const type of ["feature", "bug", "review", "docs", undefined]) expect(workerScope({ type })).toBe("task");
  expect(groomPatch({ task_id: "x", estimate: "M" })).toEqual({ patch: { estimate: "M" } });
  expect(groomPatch({ task_id: "x" }).error).toContain("at least one");
  expect(groomPatch({ spec_ref: "y" }).error).toContain("refused: spec_ref");
  expect(groomPatch({ ac_ids: "nope" }).error).toContain("ac_ids");
  expect(selfPatch({ blocked_by: ["b"] }, ["a"])).toEqual({ patch: { blocked_by: ["a", "b"] } });
  expect(selfPatch({ blocked_by: ["a"] }, ["a"])).toEqual({ patch: { blocked_by: ["a"] } });
  expect(selfPatch({ type: "bug" }).error).toContain("refused: type");
  expect(selfPatch({}).error).toContain("at least one");
});
