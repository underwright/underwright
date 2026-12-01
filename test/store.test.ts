import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";

// Contract suite: the same expectations run against every backend
// (docs/store-backends.md). SQLite always runs; Postgres runs when
// UNDERWRIGHT_TEST_DATABASE_URL points at a dedicated test database —
// the suite deletes all rows between tests, so never point it at a
// production store.

const DB = "/tmp/uw-test-store.db";
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;

let store: IStore;

const PG_WIPE = [
  "task_dependencies", "task_ledger", "evidence", "artifacts", "claims",
  "watches", "locks", "messages", "jobs", "events", "helpers", "provider_quota", "tasks",
];

function contract(name: string, open: () => Promise<IStore> | IStore, enabled = true) {
  describe.skipIf(!enabled)(name, () => {
    beforeEach(async () => {
      // isolate: tests opt into a policy explicitly
      process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
      rmSync(DB, { force: true });
      rmSync(`${DB}-wal`, { force: true });
      rmSync(`${DB}-shm`, { force: true });
      store = await open();
      if (store instanceof PgStore) {
        for (const table of PG_WIPE) await store.query(`DELETE FROM ${table}`);
      }
    });
    afterEach(() => store.close());

    describe("claims", () => {
      it("grants exclusive claims and rejects second agent", async () => {
        const t = await store.createTask({ title: "x" });
        const a = await store.claimTask(t.id, "agent-A");
        expect(a).not.toHaveProperty("error");
        const b = await store.claimTask(t.id, "agent-B");
        expect(b).toHaveProperty("error");
      });

      it("allows reclaim after lease expiry", async () => {
        const t = await store.createTask({ title: "x" });
        await store.claimTask(t.id, "agent-A", -1); // already-expired lease
        const b = await store.claimTask(t.id, "agent-B");
        expect(b).not.toHaveProperty("error");
      });

      it("release returns task to open", async () => {
        const t = await store.createTask({ title: "x" });
        await store.claimTask(t.id, "agent-A");
        await store.releaseTask(t.id, "agent-A");
        expect((await store.getTask(t.id)).status).toBe("open");
      });
    });

    describe("evidence gate", () => {
      it("refuses completion with unproven ACs and lists them", async () => {
        const t = await store.createTask({ title: "x", ac_ids: ["ac1", "ac2"] });
        const r = await store.completeTask(t.id, "agent-A");
        expect(r.error).toContain("ac1");
        expect(r.error).toContain("ac2");
      });

      it("completes when every AC has evidence", async () => {
        const t = await store.createTask({ title: "x", ac_ids: ["ac1"] });
        await store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "test_run", exit_code: 0, ac_ids: ["ac1"] });
        expect(await store.completeTask(t.id, "agent-A")).toHaveProperty("completed", t.id);
      });

      it("refuses completion with no ACs and no evidence", async () => {
        const t = await store.createTask({ title: "x" });
        expect(await store.completeTask(t.id, "agent-A")).toHaveProperty("error");
      });
    });

    describe("helper index", () => {
      it("registers helpers discoverable via search", async () => {
        await store.registerHelper({ agent_id: "a", path: "src/u/log.ts", symbol: "log", kind: "util", summary: "structured logger" });
        const hits = await store.searchContext("logger");
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0].entity_type).toBe("helper");
      });
    });

    describe("jobs", () => {
      it("queues, starts, finishes", async () => {
        const j = await store.submitJob({ agent_id: "a", type: "test", command: "echo hi" });
        const started = await store.nextJob("runner");
        expect(started.id).toBe(j.id);
        await store.finishJob(j.id, "done", "hi", "runner", started.lease_token);
        expect((await store.getJob(j.id)).status).toBe("done");
      });

      it("marks provider_quota from the spec harness on legacy-runner finishes, not the claimer id", async () => {
        const j = await store.submitJob({ agent_id: "uw-watch", type: "agent",
          agent: { harness: "claude-sdk", executable: "claude", args: [], prompt: "x" } } as any);
        const started = await store.nextJob("uw-runner");
        await store.finishJob(j.id, "failed",
          "You've hit your weekly limit · resets Nov 21, 4am (America/New_York)", "uw-runner", started.lease_token);
        const marked = await store.query("SELECT provider, state, reason FROM provider_quota");
        expect(marked).toEqual([{ provider: "claude-sdk", state: "exhausted", reason: "rate_limit" }]);
      });
    });

    describe("definition of done", () => {
      it("warns (not blocks) when policy missing requirements at warn level", async () => {
        process.env.UNDERWRIGHT_POLICY = new URL("../underwright.policy.json", import.meta.url).pathname;
        const t = await store.createTask({ title: "feat", type: "feature" });
        await store.claimTask(t.id, "agent-A");
        await store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "test_run", exit_code: 0 });
        const r = await store.completeTask(t.id, "agent-A") as any;
        expect(r).toHaveProperty("completed", t.id);
        expect(r.warnings?.join(" ")).toContain("coverage");
        delete process.env.UNDERWRIGHT_POLICY;
      });

      it("blocks at block level, incl. self-review", async () => {
        const dir = mkdtempSync("/tmp/uwpol-");
        writeFileSync(`${dir}/pol.json`, JSON.stringify({
          dod: { bug: { evidence: ["test_run", "review"] } },
          enforcement: "block",
        }));
        process.env.UNDERWRIGHT_POLICY = `${dir}/pol.json`;
        const t = await store.createTask({ title: "fix", type: "bug" });
        await store.claimTask(t.id, "agent-A");
        await store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "test_run", exit_code: 0 });
        // self-review doesn't count
        await store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "review" });
        let r = await store.completeTask(t.id, "agent-A") as any;
        expect(r.error).toContain("other than the claim holder");
        // independent review passes
        await store.reportEvidence({ task_id: t.id, agent_id: "agent-B", kind: "review" });
        r = await store.completeTask(t.id, "agent-A") as any;
        expect(r).toHaveProperty("completed", t.id);
        delete process.env.UNDERWRIGHT_POLICY;
      });

      it("enforces tdd ordering: a failing test_run must precede the passing one", async () => {
        const dir = mkdtempSync("/tmp/uwpol-");
        writeFileSync(`${dir}/pol.json`, JSON.stringify({
          dod: { tdd: { evidence: ["test_run"], tdd: true } },
          enforcement: "block",
        }));
        process.env.UNDERWRIGHT_POLICY = `${dir}/pol.json`;
        // evidence timestamps may share a tick; separate reports to fix their order.
        const spin = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end); };

        const greenFirst = await store.createTask({ title: "green first", type: "tdd", ac_ids: ["red-before-green"] });
        await store.claimTask(greenFirst.id, "agent-A");
        await store.reportEvidence({ task_id: greenFirst.id, agent_id: "agent-A", kind: "test_run", exit_code: 0, ac_ids: ["red-before-green"] });
        spin(5);
        await store.reportEvidence({ task_id: greenFirst.id, agent_id: "agent-A", kind: "test_run", exit_code: 1, ac_ids: ["red-before-green"] });
        expect(((await store.completeTask(greenFirst.id, "agent-A")) as any).error).toContain("tdd ordering violated");

        const redFirst = await store.createTask({ title: "red first", type: "tdd", ac_ids: ["red-before-green"] });
        await store.claimTask(redFirst.id, "agent-A");
        await store.reportEvidence({ task_id: redFirst.id, agent_id: "agent-A", kind: "test_run", exit_code: 1, ac_ids: ["red-before-green"] });
        spin(5);
        await store.reportEvidence({ task_id: redFirst.id, agent_id: "agent-A", kind: "test_run", exit_code: 0, ac_ids: ["red-before-green"] });
        expect(await store.completeTask(redFirst.id, "agent-A")).toHaveProperty("completed", redFirst.id);
        delete process.env.UNDERWRIGHT_POLICY;
      });
    });

    describe("definition of ready", () => {
      it("blocks claim until triaged under dor policy", async () => {
        process.env.UNDERWRIGHT_POLICY = new URL("../underwright.policy.json", import.meta.url).pathname;
        const t = await store.createTask({ title: "untriaged" });
        const r = await store.claimTask(t.id, "agent-A") as any;
        expect(r.error).toContain("not ready");
        await store.updateTask(t.id, { type: "bug", ac_ids: ["a1"], estimate: "S" }, "triage-bot");
        expect(await store.claimTask(t.id, "agent-A")).not.toHaveProperty("error");
        delete process.env.UNDERWRIGHT_POLICY;
      });
    });

    describe("resource locks", () => {
      it("blocks second agent on same resource, allows others", async () => {
        expect(await store.claimResources(["src/db/**"], "agent-A")).not.toHaveProperty("error");
        const r = await store.claimResources(["src/db/**"], "agent-B") as any;
        expect(r.error).toBe("locked");
        expect(r.conflicts[0].agent_id).toBe("agent-A");
        expect(await store.claimResources(["src/api/**"], "agent-B")).not.toHaveProperty("error");
      });
      it("batch check returns only active locks; release frees them", async () => {
        await store.claimResources(["a.ts", "b.ts"], "agent-A");
        expect(((await store.checkLocks(["a.ts", "b.ts", "c.ts"])) as any[]).length).toBe(2);
        await store.releaseResources(["a.ts"], "agent-A");
        expect(((await store.checkLocks(["a.ts"])) as any[]).length).toBe(0);
      });
      it("claim_task auto-locks ownership paths and warns on conflict", async () => {
        const t = await store.createTask({ title: "x", ownership: { paths: ["src/x/**"] } });
        await store.claimResources(["src/x/**"], "agent-B");
        const r = await store.claimTask(t.id, "agent-A") as any;
        expect(r.task_id).toBe(t.id);
        expect(r.warning).toContain("agent-B");
      });
    });

    describe("mailbox", () => {
      it("send, inbox marks read, watcher notified on status change", async () => {
        await store.sendMessage("agent-B", "agent-A", "blocked on you", "task-1");
        const msgs = await store.inbox("agent-B") as any[];
        expect(msgs.length).toBe(1);
        expect(msgs[0].body).toBe("blocked on you");
        expect(((await store.inbox("agent-B")) as any[]).length).toBe(0);
        const t = await store.createTask({ title: "w" });
        await store.watchTask("agent-C", t.id);
        await store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "test_run", output: "ok" });
        await store.setTaskStatus(t.id, "in_review", "agent-A");
        const note = await store.inbox("agent-C") as any[];
        expect(note.length).toBe(1);
        expect(note[0].body).toContain("in_review");
      });
    });

    describe("watch analytics (gh-322)", () => {
      const agentSpec = (executable: string) => ({ executable, args: [], prompt: "p" });

      it("query() escape hatch runs ?-placeholder SQL on any backend", async () => {
        const t = await store.createTask({ title: "q" });
        const rows = await store.query("SELECT COUNT(*) AS c FROM tasks WHERE id=?", [t.id]);
        expect(Number(rows[0].c)).toBe(1);
      });

      it("watchCandidates surfaces unclassified finished jobs until classified", async () => {
        const t = await store.createTask({ title: "w" });
        const j = await store.submitJob({ agent_id: "a", task_id: t.id, type: "agent", agent: agentSpec("x") });
        const started = await store.nextJob("runner");
        await store.finishJob(j.id, "failed", "boom", "runner", started.lease_token);
        const cands = await store.watchCandidates(60, 10);
        expect(cands.map((c: any) => c.id)).toContain(j.id);
        const cand = cands.find((c: any) => c.id === j.id);
        expect(JSON.parse(cand.agent_spec).executable).toBe("x");
        await store.log("job", j.id, "watch_classified", "watch");
        expect((await store.watchCandidates(60, 10)).map((c: any) => c.id)).not.toContain(j.id);
      });

      it("isWatchSkipListed tracks blocked vs updated events, per actor", async () => {
        const t = await store.createTask({ title: "s" });
        expect(await store.isWatchSkipListed(t.id, null)).toBe(false);
        await store.postArtifact({ task_id: t.id, agent_id: "a", kind: "blocked", content: "stuck" });
        expect(await store.isWatchSkipListed(t.id, null)).toBe(true);
        expect(await store.isWatchSkipListed(t.id, "a")).toBe(true);
        expect(await store.isWatchSkipListed(t.id, "someone-else")).toBe(false);
        await store.updateTask(t.id, { title: "s2" }, "a");
        expect(await store.isWatchSkipListed(t.id, null)).toBe(false);
      });

      it("blockedTaskSnapshots reports blocked tasks with dependency state", async () => {
        const free = await store.createTask({ title: "free" });
        await store.setTaskStatus(free.id, "blocked", "a");
        await store.postArtifact({ task_id: free.id, agent_id: "a", kind: "blocked", content: "waiting on human" });
        const stuckBlocker = await store.createTask({ title: "blocker" });
        const dependent = await store.createTask({ title: "dep", blocked_by: [stuckBlocker.id] });
        await store.setTaskStatus(dependent.id, "blocked", "a");
        const snaps = await store.blockedTaskSnapshots();
        const freeSnap = snaps.find((s: any) => s.id === free.id);
        expect(freeSnap.content).toBe("waiting on human");
        expect(Number(freeSnap.deps_done)).toBe(1);
        expect(Number(snaps.find((s: any) => s.id === dependent.id)?.deps_done)).toBe(0);
      });

      it("modelEscalationCandidates finds unhandled needs-stronger-model blocks", async () => {
        const t = await store.createTask({ title: "m" });
        const a = await store.postArtifact({ task_id: t.id, agent_id: "a", kind: "blocked", content: "needs-stronger-model: beyond this tier" });
        expect((await store.modelEscalationCandidates()).map((c: any) => c.task_id)).toContain(t.id);
        await store.log("artifact", a.id, "model_escalated", "router");
        expect((await store.modelEscalationCandidates()).map((c: any) => c.task_id)).not.toContain(t.id);
      });

      it("latestAgentSpec returns the most recent agent job spec, else null", async () => {
        const t = await store.createTask({ title: "spec" });
        expect(await store.latestAgentSpec(t.id)).toBeNull();
        await store.submitJob({ agent_id: "a", task_id: t.id, type: "agent", agent: agentSpec("one") });
        await store.submitJob({ agent_id: "a", task_id: t.id, type: "agent", agent: agentSpec("two") });
        expect(JSON.parse((await store.latestAgentSpec(t.id))!).executable).toBe("two");
      });

      it("watchBudgetStats counts inflight and daily agent jobs and notified halts", async () => {
        const day = new Date().toISOString().slice(0, 10);
        expect(await store.watchBudgetStats(day)).toMatchObject({ inflight: 0, jobs_today: 0, halts_notified: [] });
        await store.submitJob({ agent_id: "a", type: "agent", agent: agentSpec("x") });
        const s = await store.watchBudgetStats(day);
        expect(s.inflight).toBe(1);
        expect(s.jobs_today).toBe(1);
        await store.log("watch", `${day}:budget`, "watch_budget_halt", "watch", { halted: "daily_cap" });
        expect((await store.watchBudgetStats(day)).halts_notified).toContain("daily_cap");
      });

      it("watchRateStats counts agent jobs in the rolling window", async () => {
        const t = await store.createTask({ title: "r" });
        const j = await store.submitJob({ agent_id: "a", task_id: t.id, type: "agent", agent: agentSpec("x") });
        const started = await store.nextJob("runner");
        await store.finishJob(j.id, "failed", "boom", "runner", started.lease_token);
        const s = await store.watchRateStats(60);
        expect(s.jobs).toBeGreaterThanOrEqual(1);
        expect(s.finished).toBeGreaterThanOrEqual(1);
        expect(s.failed).toBeGreaterThanOrEqual(1);
        expect((await store.watchRateStats(1e9)).jobs).toBeGreaterThanOrEqual(s.jobs);
      });
    });
  });
}

contract("sqlite backend", () => new SqliteStore(DB));
contract("pg backend", () => PgStore.connect(PG_URL!), !!PG_URL);
