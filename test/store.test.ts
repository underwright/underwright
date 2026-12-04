import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteStore } from "../src/store.js";
import { rmSync } from "node:fs";

// Contract suite: the same expectations run against any backend.
// Point DATABASE_URL at Postgres/Lakebase to exercise PgStore identically.

const DB = "/tmp/uw-test-store.db";
let store: SqliteStore;

beforeEach(() => {
  rmSync(DB, { force: true });
  rmSync(`${DB}-wal`, { force: true });
  rmSync(`${DB}-shm`, { force: true });
  // isolate: tests opt into a policy explicitly
  process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
  store = new SqliteStore(DB);
});
afterEach(() => store.close());

describe("claims", () => {
  it("grants exclusive claims and rejects second agent", () => {
    const t = store.createTask({ title: "x" });
    const a = store.claimTask(t.id, "agent-A");
    expect(a).not.toHaveProperty("error");
    const b = store.claimTask(t.id, "agent-B");
    expect(b).toHaveProperty("error");
  });

  it("allows reclaim after lease expiry", () => {
    const t = store.createTask({ title: "x" });
    store.claimTask(t.id, "agent-A", -1); // already-expired lease
    const b = store.claimTask(t.id, "agent-B");
    expect(b).not.toHaveProperty("error");
  });

  it("release returns task to open", () => {
    const t = store.createTask({ title: "x" });
    store.claimTask(t.id, "agent-A");
    store.releaseTask(t.id, "agent-A");
    expect(store.getTask(t.id).status).toBe("open");
  });
});

describe("claim generation fencing (gh-80)", () => {
  const ready = (title = "x", ac_ids = ["ac1"]) =>
    store.createTask({ title, ac_ids, type: "feature", estimate: "S" }) as any;
  const proven = (id: string, agent = "agent-A") =>
    store.reportEvidence({ task_id: id, agent_id: agent, kind: "test_run", exit_code: 0, ac_ids: ["ac1"] });

  it("claim_task mints a generation and each acquisition bumps it", () => {
    const t = ready();
    const a = store.claimTask(t.id, "agent-A") as any;
    expect(a.generation).toBeTruthy();
    const b = store.claimTask(t.id, "agent-A") as any; // same-agent refresh
    expect(b.generation).toBeTruthy();
    expect(b.generation).not.toBe(a.generation);
  });

  it("rejects renew_lease on an expired claim until reclaimed", () => {
    const t = ready();
    store.claimTask(t.id, "agent-A", -1);
    const r = store.renewLease(t.id, "agent-A") as any;
    expect(r.error).toMatch(/claim expired/);
    const fresh = store.claimTask(t.id, "agent-A") as any;
    expect(fresh).not.toHaveProperty("error");
    const ok = store.renewLease(t.id, "agent-A", 1800, fresh.generation) as any;
    expect(ok.lease_expires).toBeTruthy();
  });

  it("rejects a stale generation on renew_lease, release_task and complete_task", () => {
    const t = ready();
    const stale = (store.claimTask(t.id, "agent-A") as any).generation;
    const fresh = (store.claimTask(t.id, "agent-A") as any).generation; // new epoch
    proven(t.id);
    expect((store.renewLease(t.id, "agent-A", 1800, stale) as any).error).toMatch(/stale claim generation/);
    expect((store.releaseTask(t.id, "agent-A", false, stale) as any).error).toMatch(/stale claim generation/);
    expect((store.completeTask(t.id, "agent-A", { claimGeneration: stale }) as any).error).toMatch(/stale claim generation/);
    // The live token still works everywhere.
    expect((store.renewLease(t.id, "agent-A", 1800, fresh) as any)).not.toHaveProperty("error");
    expect((store.completeTask(t.id, "agent-A", { claimGeneration: fresh }) as any)).toHaveProperty("completed", t.id);
  });

  it("refuses completion on an expired claim before the sweep", () => {
    const t = ready();
    const gen = (store.claimTask(t.id, "agent-A", -1) as any).generation;
    proven(t.id);
    expect((store.completeTask(t.id, "agent-A") as any).error).toMatch(/claim expired/);
    expect((store.completeTask(t.id, "agent-A", { claimGeneration: gen }) as any).error).toMatch(/claim expired/);
    expect(store.getTask(t.id).status).not.toBe("done");
  });

  it("refuses completion by an expired holder after the sweep reclaims the claim", () => {
    const t = ready();
    const gen = (store.claimTask(t.id, "agent-A", -1) as any).generation;
    proven(t.id);
    expect(store.sweepExpiredClaims()).toEqual({ reclaimed: [t.id] });
    // Claim row is gone: both a fencing-token and a tokenless call are rejected.
    expect((store.completeTask(t.id, "agent-A", { claimGeneration: gen }) as any).error).toMatch(/not claimed/);
    expect((store.completeTask(t.id, "agent-A") as any).error).toMatch(/not claimed/);
    expect(store.getTask(t.id).status).not.toBe("done");
  });

  it("refuses completion of a task that was never claimed", () => {
    const t = ready();
    proven(t.id);
    expect((store.completeTask(t.id, "agent-A") as any).error).toMatch(/not claimed/);
    expect(store.getTask(t.id).status).not.toBe("done");
  });

  it("documents the system exception: allowUnclaimed closes parked work", () => {
    const t = ready();
    proven(t.id);
    expect(store.completeTask(t.id, "sweeper", { scoped: true, allowUnclaimed: true }))
      .toHaveProperty("completed", t.id);
  });
});

describe("evidence gate", () => {
  it("refuses completion with unproven ACs and lists them", () => {
    const t = store.createTask({ title: "x", ac_ids: ["ac1", "ac2"] });
    store.claimTask(t.id, "agent-A");
    const r = store.completeTask(t.id, "agent-A");
    expect(r.error).toContain("ac1");
    expect(r.error).toContain("ac2");
  });

  it("completes when every AC has evidence", () => {
    const t = store.createTask({ title: "x", ac_ids: ["ac1"] });
    store.claimTask(t.id, "agent-A");
    store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "test_run", exit_code: 0, ac_ids: ["ac1"] });
    expect(store.completeTask(t.id, "agent-A")).toHaveProperty("completed", t.id);
  });

  it("refuses completion with no ACs and no evidence", () => {
    const t = store.createTask({ title: "x" });
    expect(store.completeTask(t.id, "agent-A")).toHaveProperty("error");
  });
});

describe("helper index", () => {
  it("registers helpers discoverable via search", () => {
    store.registerHelper({ agent_id: "a", path: "src/u/log.ts", symbol: "log", kind: "util", summary: "structured logger" });
    const hits = store.searchContext("logger");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].entity_type).toBe("helper");
  });
});

describe("jobs", () => {
  it("queues, starts, finishes", () => {
    const j = store.submitJob({ agent_id: "a", type: "test", command: "echo hi" });
    const started = store.nextJob("runner");
    expect(started.id).toBe(j.id);
    store.finishJob(j.id, "done", "hi", "runner", started.lease_token);
    expect(store.getJob(j.id).status).toBe("done");
  });

  it("marks provider_quota from the spec harness on legacy-runner finishes, not the claimer id", () => {
    const j = store.submitJob({ agent_id: "uw-watch", type: "agent",
      agent: { harness: "claude-sdk", executable: "claude", args: [], prompt: "x" } } as any);
    const started = store.nextJob("uw-runner");
    store.finishJob(j.id, "failed",
      "You've hit your weekly limit · resets Nov 21, 4am (America/New_York)", "uw-runner", started.lease_token);
    const marked = (store as any).db.prepare("SELECT provider, state, reason FROM provider_quota").all();
    expect(marked).toEqual([{ provider: "claude-sdk", state: "exhausted", reason: "rate_limit" }]);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("pg backend", () => {
  it("PgStore implements the same contract", async () => {
    const { PgStore } = await import("../src/pstore.js");
    const pg = await PgStore.connect(process.env.DATABASE_URL!);
    const t = await pg.createTask({ title: "pg-contract", ac_ids: ["a1"] });
    expect(t.id).toMatch(/^task-/);
    expect(await pg.claimTask(t.id, "a")).not.toHaveProperty("error");
    expect((await pg.claimTask(t.id, "b")) as any).toHaveProperty("error");
    await pg.reportEvidence({ task_id: t.id, agent_id: "a", kind: "test_run", exit_code: 0, ac_ids: ["a1"] });
    expect(await pg.completeTask(t.id, "a")).toHaveProperty("completed", t.id);
    await pg.close();
  });
});

describe("definition of done", () => {
  it("warns (not blocks) when policy missing requirements at warn level", async () => {
    process.env.UNDERWRIGHT_POLICY = new URL("../underwright.policy.json", import.meta.url).pathname;
    const t = store.createTask({ title: "feat", type: "feature", estimate: "S", ac_ids: ["a1"] });
    store.claimTask(t.id, "agent-A");
    store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "test_run", exit_code: 0, ac_ids: ["a1"] });
    const r = store.completeTask(t.id, "agent-A") as any;
    expect(r).toHaveProperty("completed", t.id);
    expect(r.warnings?.join(" ")).toContain("coverage");
    delete process.env.UNDERWRIGHT_POLICY;
  });

  it("blocks at block level, incl. self-review", () => {
    const { mkdtempSync, writeFileSync } = require("node:fs");
    const dir = mkdtempSync("/tmp/uwpol-");
    writeFileSync(`${dir}/pol.json`, JSON.stringify({
      dod: { bug: { evidence: ["test_run", "review"] } },
      enforcement: "block",
    }));
    process.env.UNDERWRIGHT_POLICY = `${dir}/pol.json`;
    const t = store.createTask({ title: "fix", type: "bug" });
    store.claimTask(t.id, "agent-A");
    store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "test_run", exit_code: 0 });
    // self-review doesn't count
    store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "review" });
    let r = store.completeTask(t.id, "agent-A") as any;
    expect(r.error).toContain("other than the claim holder");
    // independent review passes
    store.reportEvidence({ task_id: t.id, agent_id: "agent-B", kind: "review" });
    r = store.completeTask(t.id, "agent-A") as any;
    expect(r).toHaveProperty("completed", t.id);
    delete process.env.UNDERWRIGHT_POLICY;
  });

  it("enforces tdd ordering: a failing test_run must precede the passing one", () => {
    const { mkdtempSync, writeFileSync } = require("node:fs");
    const dir = mkdtempSync("/tmp/uwpol-");
    writeFileSync(`${dir}/pol.json`, JSON.stringify({
      dod: { tdd: { evidence: ["test_run"], tdd: true } },
      enforcement: "block",
    }));
    process.env.UNDERWRIGHT_POLICY = `${dir}/pol.json`;
    // evidence timestamps are millisecond-precision; separate reports to fix their order.
    const spin = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end); };

    const greenFirst = store.createTask({ title: "green first", type: "tdd", ac_ids: ["red-before-green"] });
    store.claimTask(greenFirst.id, "agent-A");
    store.reportEvidence({ task_id: greenFirst.id, agent_id: "agent-A", kind: "test_run", exit_code: 0, ac_ids: ["red-before-green"] });
    spin(5);
    store.reportEvidence({ task_id: greenFirst.id, agent_id: "agent-A", kind: "test_run", exit_code: 1, ac_ids: ["red-before-green"] });
    expect((store.completeTask(greenFirst.id, "agent-A") as any).error).toContain("tdd ordering violated");

    const redFirst = store.createTask({ title: "red first", type: "tdd", ac_ids: ["red-before-green"] });
    store.claimTask(redFirst.id, "agent-A");
    store.reportEvidence({ task_id: redFirst.id, agent_id: "agent-A", kind: "test_run", exit_code: 1, ac_ids: ["red-before-green"] });
    spin(5);
    store.reportEvidence({ task_id: redFirst.id, agent_id: "agent-A", kind: "test_run", exit_code: 0, ac_ids: ["red-before-green"] });
    expect(store.completeTask(redFirst.id, "agent-A")).toHaveProperty("completed", redFirst.id);
    delete process.env.UNDERWRIGHT_POLICY;
  });
});

describe("definition of ready", () => {
  it("blocks claim until triaged under dor policy", () => {
    process.env.UNDERWRIGHT_POLICY = new URL("../underwright.policy.json", import.meta.url).pathname;
    const t = store.createTask({ title: "untriaged" });
    const r = store.claimTask(t.id, "agent-A") as any;
    expect(r.error).toContain("not ready");
    store.updateTask(t.id, { type: "bug", ac_ids: ["a1"], estimate: "S" }, "triage-bot");
    expect(store.claimTask(t.id, "agent-A")).not.toHaveProperty("error");
    delete process.env.UNDERWRIGHT_POLICY;
  });
});

describe("resource locks", () => {
  it("blocks second agent on same resource, allows others", () => {
    expect(store.claimResources(["src/db/**"], "agent-A")).not.toHaveProperty("error");
    const r = store.claimResources(["src/db/**"], "agent-B") as any;
    expect(r.error).toBe("locked");
    expect(r.conflicts[0].agent_id).toBe("agent-A");
    expect(store.claimResources(["src/api/**"], "agent-B")).not.toHaveProperty("error");
  });
  it("batch check returns only active locks; release frees them", () => {
    store.claimResources(["a.ts", "b.ts"], "agent-A");
    expect((store.checkLocks(["a.ts", "b.ts", "c.ts"]) as any[]).length).toBe(2);
    store.releaseResources(["a.ts"], "agent-A");
    expect((store.checkLocks(["a.ts"]) as any[]).length).toBe(0);
  });
  it("claim_task auto-locks ownership paths and warns on conflict", () => {
    const t = store.createTask({ title: "x", ownership: { paths: ["src/x/**"] } });
    store.claimResources(["src/x/**"], "agent-B");
    const r = store.claimTask(t.id, "agent-A") as any;
    expect(r.task_id).toBe(t.id);
    expect(r.warning).toContain("agent-B");
  });
});

describe("mailbox", () => {
  it("send, inbox marks read, watcher notified on status change", () => {
    store.sendMessage("agent-B", "agent-A", "blocked on you", "task-1");
    const msgs = store.inbox("agent-B") as any[];
    expect(msgs.length).toBe(1);
    expect(msgs[0].body).toBe("blocked on you");
    expect((store.inbox("agent-B") as any[]).length).toBe(0);
    const t = store.createTask({ title: "w" });
    store.watchTask("agent-C", t.id);
    store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "test_run", output: "ok" });
    store.setTaskStatus(t.id, "in_review", "agent-A");
    const note = store.inbox("agent-C") as any[];
    expect(note.length).toBe(1);
    expect(note[0].body).toContain("in_review");
  });
});
