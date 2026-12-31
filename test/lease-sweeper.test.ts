import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { startLeaseSweeper } from "../src/sweeper.js";
import { serve, serveHttp } from "../src/server.js";

beforeEach(() => {
  vi.stubEnv("UNDERWRIGHT_POLICY", "/tmp/uw-lease-no-policy.json");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function sweepContract(open: () => Promise<IStore>) {
  let store: IStore;
  beforeEach(async () => { store = await open(); });
  afterEach(async () => { await store.close(); });

  it("reclaims expired claims, reopens tasks and emits one event and watcher message", async () => {
    const task = await store.createTask({ title: "expired lease" });
    await store.claimTask(task.id, "old-holder", -1);
    const expiry = (await store.getTask(task.id)).claim.lease_expires;
    await store.watchTask("observer", task.id);

    expect(await store.sweepExpiredClaims()).toEqual({ reclaimed: [task.id] });
    expect(await store.getTask(task.id)).toMatchObject({ status: "open", claim: null });
    const events = (await store.auditLog(100)).filter(e => e.entity_id === task.id && e.action === "lease_expired");
    expect(events).toHaveLength(1);
    const data = typeof events[0].data === "string" ? JSON.parse(events[0].data) : events[0].data;
    expect(events[0]).toMatchObject({ entity_type: "task", actor: "lease-sweeper" });
    expect(data).toMatchObject({ agent_id: "old-holder", reopened: true });
    expect(new Date(data.lease_expires).getTime()).toBe(new Date(expiry).getTime());
    const messages = await store.inbox("observer");
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toContain("lease expired");
    expect(await store.sweepExpiredClaims()).toEqual({ reclaimed: [] });
    expect(await store.inbox("observer")).toEqual([]);
    expect(await store.claimTask(task.id, "new-holder")).not.toHaveProperty("error");
  });

  it("gh-405: reaps queued jobs whose parent task is done, without touching open-task work", async () => {
    const closed = await store.createTask({ title: "closed parent" });
    const open = await store.createTask({ title: "open parent" });
    const closedJob = await store.submitJob({ agent_id: "test", task_id: closed.id, type: "build", command: "echo stale" });
    const openJob = await store.submitJob({ agent_id: "test", task_id: open.id, type: "build", command: "echo live" });
    await store.setTaskStatus(closed.id, "done", "test");

    expect(await store.sweepClosedTaskJobs()).toEqual({ reaped: [closedJob.id] });
    expect(await store.getJob(closedJob.id)).toMatchObject({ status: "failed", outcome_reason: "task_closed" });
    expect(await store.getJob(openJob.id)).toMatchObject({ status: "queued", outcome_reason: null });
    expect(await store.sweepClosedTaskJobs()).toEqual({ reaped: [] });
    const events = (await store.auditLog(100)).filter(e => e.entity_id === closedJob.id && e.action === "failed" && e.actor === "job-sweeper");
    expect(events).toHaveLength(1);
  });

  it("leaves active and renewed claims intact", async () => {
    const active = await store.createTask({ title: "active" });
    const renewed = await store.createTask({ title: "renewed" });
    await store.claimTask(active.id, "active-holder");
    await store.claimTask(renewed.id, "renewed-holder", -1);
    await store.renewLease(renewed.id, "renewed-holder");
    expect(await store.sweepExpiredClaims()).toEqual({ reclaimed: [] });
    for (const task of [active, renewed]) {
      expect(await store.getTask(task.id)).toMatchObject({ status: "claimed", claim: { task_id: task.id } });
    }
  });

  it("removes expired claims without reopening tasks in other states", async () => {
    const ids: string[] = [];
    for (const status of ["in_review", "blocked", "done"] as const) {
      const task = await store.createTask({ title: status });
      ids.push(task.id);
      await store.claimTask(task.id, "holder", -1);
      await store.reportEvidence({ task_id: task.id, agent_id: "holder", kind: "test_run", output: "ok" });
      await store.setTaskStatus(task.id, status, "reviewer");
    }
    expect((await store.sweepExpiredClaims()).reclaimed.sort()).toEqual(ids.sort());
    for (const id of ids) {
      const task = await store.getTask(id);
      expect(task.status).toBe(task.title);
      expect(task.claim).toBeNull();
    }
  });

  it("concurrent sweepers emit only one expiration for a claim", async () => {
    const task = await store.createTask({ title: "concurrent sweeps" });
    await store.claimTask(task.id, "holder", -1);
    const results = await Promise.all([store.sweepExpiredClaims(), store.sweepExpiredClaims()]);
    expect(results.flatMap(r => r.reclaimed)).toEqual([task.id]);
    expect((await store.auditLog(100)).filter(e => e.entity_id === task.id && e.action === "lease_expired")).toHaveLength(1);
  });

  // gh-282: the sweeper completed an epic 52s after its agent posted a
  // blocked ledger entry, with dod: [] and no evidence per ac_id.
  const parkedWithEvidence = async (title: string, ac_ids: string[]) => {
    const task = await store.createTask({ title, ac_ids });
    await store.claimTask(task.id, "worker");
    await store.reportEvidence({ task_id: task.id, agent_id: "worker", kind: "test_run", output: "ok", ac_ids });
    return task.id as string;
  };
  const park = async (id: string) => {
    await store.releaseTask(id, "worker");
    await store.setTaskStatus(id, "in_review", "worker");
  };
  const tick = () => new Promise(r => setTimeout(r, 5));
  const completions = async (id: string) =>
    (await store.auditLog(500)).filter(e => e.entity_id === id && e.action === "completed");

  it("gh-282: sweeper cannot complete a task whose latest ledger entry is blocked", async () => {
    const id = await parkedWithEvidence("blocked epic", ["ac1"]);
    await store.recordProgress({ task_id: id, agent_id: "worker", status: "progress", summary: "half done" });
    await tick();
    await store.recordProgress({ task_id: id, agent_id: "worker", status: "blocked", summary: "6 of 9 children open" });
    await park(id);

    const res = await store.completeTask(id, "sweeper", true);
    expect(res.error).toContain("latest ledger status is blocked");
    expect((await store.getTask(id)).status).toBe("in_review");
    expect(await completions(id)).toHaveLength(0);

    // The real sweeper loop leaves it parked too.
    const stop = startLeaseSweeper(store, 60_000, () => {});
    await stop();
    expect((await store.getTask(id)).status).not.toBe("done");
    expect(await completions(id)).toHaveLength(0);
  });

  it("gh-282: sweeper may close once a later ledger entry supersedes blocked", async () => {
    const id = await parkedWithEvidence("unblocked", ["ac1"]);
    await store.recordProgress({ task_id: id, agent_id: "worker", status: "blocked", summary: "waiting" });
    await tick();
    await store.recordProgress({ task_id: id, agent_id: "worker", status: "done", summary: "unblocked and delivered" });
    await park(id);
    expect(await store.completeTask(id, "sweeper", true)).toMatchObject({ completed: id });
    expect((await store.getTask(id)).status).toBe("done");
  });

  it("gh-282: sweeper completion still requires evidence for every ac_id", async () => {
    const partial = await store.createTask({ title: "partial", ac_ids: ["ac1", "ac2"] });
    await store.reportEvidence({ task_id: partial.id, agent_id: "worker", kind: "test_run", output: "ok", ac_ids: ["ac1"] });
    await store.setTaskStatus(partial.id, "in_review", "worker");
    expect((await store.completeTask(partial.id, "sweeper", true)).error).toContain("unproven acceptance criteria: ac2");

    // No ac_ids at all: vacuously "proven" → the dod: [] completion. Refused.
    const noAcs = await store.createTask({ title: "no acs" });
    await store.reportEvidence({ task_id: noAcs.id, agent_id: "worker", kind: "test_run", output: "ok" });
    await store.setTaskStatus(noAcs.id, "in_review", "worker");
    expect((await store.completeTask(noAcs.id, "sweeper", true)).error).toContain("has no ac_ids");

    for (const id of [partial.id, noAcs.id]) {
      expect((await store.getTask(id)).status).toBe("in_review");
      expect(await completions(id)).toHaveLength(0);
    }
  });

  it("gh-282: agents are not affected by the sweeper-only gate", async () => {
    const id = await parkedWithEvidence("agent completes", ["ac1"]);
    await store.recordProgress({ task_id: id, agent_id: "worker", status: "blocked", summary: "was stuck" });
    expect(await store.completeTask(id, "worker")).toMatchObject({ completed: id });
  });
}

describe("SQLite lease sweeper", () => {
  sweepContract(async () => new SqliteStore(":memory:"));

  it("rolls back claims, task state and events when notification fails", () => {
    const store = new SqliteStore(":memory:");
    try {
      const task = store.createTask({ title: "atomic expiry" });
      store.claimTask(task.id, "holder", -1);
      store.watchTask("observer", task.id);
      const notify = vi.spyOn(store as any, "notifyWatchers")
        .mockImplementationOnce(() => { throw new Error("notification failed"); });
      expect(() => store.sweepExpiredClaims()).toThrow("notification failed");
      expect(store.getTask(task.id)).toMatchObject({ status: "claimed", claim: { agent_id: "holder" } });
      expect(store.auditLog().filter(e => e.action === "lease_expired")).toEqual([]);
      notify.mockRestore();
      expect(store.sweepExpiredClaims()).toEqual({ reclaimed: [task.id] });
      expect(store.inbox("observer")).toHaveLength(1);
    } finally { store.close(); }
  });

  it("expires leases at the exact boundary", () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    try {
      const task = store.createTask({ title: "boundary" });
      store.claimTask(task.id, "holder", 1);
      vi.advanceTimersByTime(999);
      expect(store.sweepExpiredClaims()).toEqual({ reclaimed: [] });
      vi.advanceTimersByTime(1);
      expect(store.sweepExpiredClaims()).toEqual({ reclaimed: [task.id] });
    } finally { store.close(); }
  });
});

describe.skipIf(!process.env.DATABASE_URL)("Postgres lease sweeper", () => {
  sweepContract(() => PgStore.connect(process.env.DATABASE_URL!));
});

describe("background lease sweeper", () => {
  it("runs immediately, prevents overlap, retries errors and stops cleanly", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const sweep = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValue({ reclaimed: [] });
    const onError = vi.fn();
    const stop = startLeaseSweeper({ sweepExpiredClaims: sweep }, 100, onError);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(sweep).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "temporary failure" }));
    await vi.advanceTimersByTimeAsync(100);
    expect(sweep).toHaveBeenCalledTimes(3);
    await stop();
    await vi.advanceTimersByTimeAsync(300);
    expect(sweep).toHaveBeenCalledTimes(3);
  });

  it("sweeps idle dispatcher assignments after reclaiming leases", async () => {
    vi.useFakeTimers();
    const sweepExpiredClaims = vi.fn().mockResolvedValue({ reclaimed: ["t1"] });
    const sweepIdleDispatches = vi.fn().mockResolvedValue({ reassigned: [], logged: [] });
    const stop = startLeaseSweeper({ sweepExpiredClaims, sweepIdleDispatches }, 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sweepExpiredClaims).toHaveBeenCalledTimes(1);
    expect(sweepIdleDispatches).toHaveBeenCalledTimes(1);
    await stop();
  });

  it("sweeps expired node jobs after idle dispatch", async () => {
    vi.useFakeTimers();
    const sweepExpiredClaims = vi.fn().mockResolvedValue({ reclaimed: [] });
    const sweepIdleDispatches = vi.fn().mockResolvedValue({ reassigned: [], logged: [] });
    const sweepExpiredNodeJobs = vi.fn().mockResolvedValue({ expired: ["job-1"] });
    const stop = startLeaseSweeper({ sweepExpiredClaims, sweepIdleDispatches, sweepExpiredNodeJobs }, 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sweepExpiredNodeJobs).toHaveBeenCalledTimes(1);
    await stop();
  });

  it("re-probes transient auto-blocks after closed-task reaping", async () => {
    vi.useFakeTimers();
    const sweepExpiredClaims = vi.fn().mockResolvedValue({ reclaimed: [] });
    const sweepClosedTaskJobs = vi.fn().mockResolvedValue({ reaped: [] });
    const sweepTransientBlocks = vi.fn().mockResolvedValue({ reopened: [], held: [], skipped: 0 });
    const stop = startLeaseSweeper({ sweepExpiredClaims, sweepClosedTaskJobs, sweepTransientBlocks }, 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sweepClosedTaskJobs).toHaveBeenCalledTimes(1);
    expect(sweepTransientBlocks).toHaveBeenCalledTimes(1);
    await stop();
  });

  it("keeps sweeping when transient re-probe throws", async () => {
    vi.useFakeTimers();
    const sweepExpiredClaims = vi.fn().mockResolvedValue({ reclaimed: [] });
    const sweepTransientBlocks = vi.fn().mockRejectedValue(new Error("reprobe down"));
    const reconcileInReview = vi.fn().mockResolvedValue({ reconciled: [] });
    const onError = vi.fn();
    const stop = startLeaseSweeper({ sweepExpiredClaims, sweepTransientBlocks, reconcileInReview }, 60_000, onError);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "reprobe down" }));
    expect(reconcileInReview).toHaveBeenCalled();
    await stop();
  });

  it("sweeps queued jobs for closed tasks after expired node jobs", async () => {
    vi.useFakeTimers();
    const sweepExpiredClaims = vi.fn().mockResolvedValue({ reclaimed: [] });
    const sweepExpiredNodeJobs = vi.fn().mockResolvedValue({ expired: [] });
    const sweepClosedTaskJobs = vi.fn().mockResolvedValue({ reaped: ["job-stale"] });
    const stop = startLeaseSweeper({ sweepExpiredClaims, sweepExpiredNodeJobs, sweepClosedTaskJobs }, 60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(sweepClosedTaskJobs).toHaveBeenCalledTimes(1);
    await stop();
  });

  it("reports lease and idle sweep failures separately", async () => {
    vi.useFakeTimers();
    const sweepExpiredClaims = vi.fn().mockRejectedValue(new Error("lease down"));
    const sweepIdleDispatches = vi.fn().mockRejectedValue(new Error("idle down"));
    const onError = vi.fn();
    const stop = startLeaseSweeper({ sweepExpiredClaims, sweepIdleDispatches }, 60_000, onError);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError.mock.calls.map(c => c[0].message)).toEqual(["lease down", "idle down"]);
    await stop();
  });

  it("waits for an in-flight sweep before shutdown", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const sweep = vi.fn(() => new Promise<any>(resolve => { finish = () => resolve({ reclaimed: [] }); }));
    const stop = startLeaseSweeper({ sweepExpiredClaims: sweep });
    const stopped = vi.fn();
    const pending = stop().then(stopped);
    await Promise.resolve();
    expect(stopped).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(stopped).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("stdio server sweeps periodically and clears its timer on close", async () => {
  vi.stubEnv("DATABASE_URL", "");
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "uw-sweep-stdio-"));
  const store = new SqliteStore(join(dir, "store.db"));
  const task = store.createTask({ title: "abandoned after startup" });
  store.claimTask(task.id, "holder", 1);
  const server = await serve(join(dir, "store.db"));
  try {
    expect(store.getTask(task.id).status).toBe("claimed");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.getTask(task.id)).toMatchObject({ status: "open", claim: null });
  } finally {
    await server.close();
    expect(vi.getTimerCount()).toBe(0);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("HTTP server sweeps on startup without requiring an MCP request", async () => {
  vi.stubEnv("DATABASE_URL", "");
  const dir = mkdtempSync(join(tmpdir(), "uw-sweep-http-"));
  // gh-283: serveHttp refuses a missing UNDERWRIGHT_POLICY — give it a
  // default-equivalent policy file instead.
  writeFileSync(join(dir, "policy.json"), JSON.stringify({ dod: {}, enforcement: "observe" }));
  vi.stubEnv("UNDERWRIGHT_POLICY", join(dir, "policy.json"));
  const store = new SqliteStore(join(dir, "store.db"));
  const task = store.createTask({ title: "abandoned before startup" });
  store.claimTask(task.id, "holder", -1);
  let http: Awaited<ReturnType<typeof serveHttp>> | undefined;
  try {
    http = await serveHttp(join(dir, "store.db"), "127.0.0.1", 0);
    expect(store.getTask(task.id)).toMatchObject({ status: "open", claim: null });
  } finally {
    if (http) {
      const closed = once(http, "close");
      http.close();
      await closed;
    }
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("gh-286 in_review guard and reconciliation (SQLite)", () => {
  let dir: string;
  let store: SqliteStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "uw-gh286-"));
    store = new SqliteStore(join(dir, "store.db"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const raw = (id: string) => (store.db.prepare("SELECT status FROM tasks WHERE id=?").get(id) as any).status;
  const fossil = (title: string) => {
    const t = store.createTask({ title }) as any;
    // what production looks like: parked in_review with no evidence
    store.db.prepare("UPDATE tasks SET status='in_review' WHERE id=?").run(t.id);
    return t.id as string;
  };

  it("refuses to move a task without completion evidence into in_review", () => {
    const t = store.createTask({ title: "no evidence" }) as any;
    const res = store.setTaskStatus(t.id, "in_review", "agent") as any;
    expect(res.error).toContain("in_review is reserved for delivered work");
    expect(raw(t.id)).toBe("open");
    store.reportEvidence({ task_id: t.id, agent_id: "agent", kind: "test_run", output: "ok" });
    expect(store.setTaskStatus(t.id, "in_review", "agent")).toEqual({ id: t.id, status: "in_review" });
  });

  it("refuses in_review when a blocked artifact was posted after the latest evidence", () => {
    const t = store.createTask({ title: "blocked after evidence" }) as any;
    store.reportEvidence({ task_id: t.id, agent_id: "agent", kind: "test_run", output: "ok" });
    store.db.prepare("UPDATE evidence SET created_at=? WHERE task_id=?").run("2026-01-01T00:00:00.000Z", t.id);
    store.postArtifact({ task_id: t.id, agent_id: "agent", kind: "blocked", content: "stuck" });
    expect((store.setTaskStatus(t.id, "in_review", "agent") as any).error).toBeDefined();
  });

  it("reconciles evidence-less in_review tasks to blocked, leaves delivered and claimed ones", () => {
    const fossilA = fossil("fossil a");
    const fossilB = fossil("fossil b");
    store.postArtifact({ task_id: fossilB, agent_id: "agent", kind: "blocked", content: "refused" });
    const delivered = store.createTask({ title: "delivered" }) as any;
    store.reportEvidence({ task_id: delivered.id, agent_id: "agent", kind: "test_run", output: "ok" });
    store.setTaskStatus(delivered.id, "in_review", "agent");
    const held = fossil("held");
    store.db.prepare("INSERT INTO claims (task_id, agent_id, lease_expires, scope) VALUES (?,?,?,'{}')")
      .run(held, "worker", new Date(Date.now() + 60_000).toISOString());

    const digestBefore = store.digest({}) as any;
    expect(digestBefore.board_totals.in_review_undelivered).toBe(3);
    expect(digestBefore.summary).toContain("Fossilized: 3 in_review without completion evidence");

    expect(store.reconcileInReview().reconciled.sort()).toEqual([fossilA, fossilB].sort());
    expect(raw(fossilA)).toBe("blocked");
    expect(raw(fossilB)).toBe("blocked");
    expect(raw(delivered.id)).toBe("in_review");
    expect(raw(held)).toBe("in_review");
    const ev = store.db.prepare("SELECT action, actor FROM events WHERE entity_id=? ORDER BY id DESC LIMIT 1").get(fossilA) as any;
    expect(ev).toEqual({ action: "reconciled", actor: "sweeper" });
    // idempotent
    expect(store.reconcileInReview().reconciled).toEqual([]);
    expect((store.digest({}) as any).board_totals.in_review_undelivered).toBe(1); // only the claimed one
  });

  it("the lease sweeper runs reconciliation every tick", async () => {
    const id = fossil("swept");
    const stop = startLeaseSweeper(store, 60_000, () => {});
    await stop();
    expect(raw(id)).toBe("blocked");
  });
});
