import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import {
  autoBlockContent, blockedFlow, blockedStock, causeCleared, classifyBlockedTask,
  HISTORICAL_TIMEOUT_CEILING_MS, parseAutoBlock, planTransientReprobe, REPROBE_BATCH,
  reprobeDue, transientCauseOf, type BlockArtifactRow,
} from "../src/blocked-reprobe.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("transient auto-block classification (gh-796)", () => {
  const now = Date.parse("2026-12-31T12:00:00.000Z");

  it("parses the historical auto-block sentence and the re-probe sentence", () => {
    const historical = "Auto-blocked after 3 consecutive dispatch failures (last: timeout, job job-9). Reopen with reopen_task once the failure mode is fixed.";
    expect(parseAutoBlock(historical)).toEqual({ outcome: "timeout", jobId: "job-9" });
    expect(parseAutoBlock(autoBlockContent(3, "lease_lost/outcome_unknown", "job-a"))).toEqual({
      outcome: "lease_lost/outcome_unknown", jobId: "job-a",
    });
  });

  it("classifies timeout, quota, lease loss, and harness outcomes as transient and work failures as work", () => {
    expect(transientCauseOf("timeout")).toBe("timeout");
    expect(transientCauseOf("quota_exhausted")).toBe("quota");
    expect(transientCauseOf("lease_lost/requeued")).toBe("lease_lost");
    expect(transientCauseOf("env_broken")).toBe("harness");
    expect(transientCauseOf("work_failed")).toBeNull();
    expect(transientCauseOf("exit_nonzero")).toBeNull();
  });

  it("lets needs-human and spec-gap win over an auto-block on the same task", () => {
    const rows: BlockArtifactRow[] = [
      { task_id: "t1", task_title: "burner", content: autoBlockContent(3, "timeout", "job-1"), blocked_at: "2026-12-01T00:00:00.000Z" },
      { task_id: "t1", task_title: "burner", artifact_title: "needs-human", content: "needs-human: spec contradicts itself", blocked_at: "2026-12-02T00:00:00.000Z" },
    ];
    expect(classifyBlockedTask(rows, now)?.klass).toBe("needs_human");
    expect(classifyBlockedTask([
      { task_id: "t2", content: "spec gap: acceptance criteria missing", blocked_at: "2026-12-01T00:00:00.000Z" },
    ], now)?.klass).toBe("spec_gap");
    expect(classifyBlockedTask([
      { task_id: "t3", content: autoBlockContent(3, "exit_nonzero", "job-3"), blocked_at: "2026-12-01T00:00:00.000Z" },
    ], now)?.klass).toBe("work");
  });

  it("clears a timeout when the dispatch budget exceeds the killing ceiling, or the harness has completed since", () => {
    const low = { now, budgetSeconds: 600, killedTimeoutMs: 600_000, harnessHealthy: false, quotaExhausted: false, harnessBroken: false };
    expect(causeCleared("timeout", low).cleared).toBe(false);
    expect(causeCleared("timeout", { ...low, budgetSeconds: 3600 }).cleared).toBe(true);
    expect(causeCleared("timeout", { ...low, budgetSeconds: 3600 }).why).toContain("3600s exceeds the 600s ceiling");
    expect(causeCleared("timeout", { ...low, harnessHealthy: true }).cleared).toBe(true);
    expect(causeCleared("timeout", { ...low, killedTimeoutMs: null, budgetSeconds: 3600 }).why).toContain(String(HISTORICAL_TIMEOUT_CEILING_MS / 1000));
  });

  it("holds quota and a quarantined harness, and clears them once the window passes", () => {
    const base = { now, budgetSeconds: 3600, killedTimeoutMs: null, harnessHealthy: false, quotaExhausted: true, harnessBroken: false };
    expect(causeCleared("quota", base).cleared).toBe(false);
    expect(causeCleared("quota", { ...base, quotaExhausted: false }).cleared).toBe(true);
    expect(causeCleared("lease_lost", { ...base, harnessBroken: true }).cleared).toBe(false);
    expect(causeCleared("lease_lost", { ...base, harnessBroken: false }).cleared).toBe(true);
    expect(causeCleared("harness", { ...base, harnessBroken: true }).cleared).toBe(false);
    expect(causeCleared("harness", { ...base, harnessBroken: false }).cleared).toBe(true);
  });

  it("waits out the backoff and caps a due sweep at one batch", () => {
    const parked = now - 2 * HOUR;
    expect(reprobeDue(parked, 0, null, parked + 15 * 60_000 - 1)).toBe(false);
    expect(reprobeDue(parked, 0, null, parked + 15 * 60_000)).toBe(true);
    expect(reprobeDue(parked, 1, now, now + HOUR - 1)).toBe(false);
    expect(reprobeDue(parked, 1, now, now + HOUR)).toBe(true);
    const artifacts: BlockArtifactRow[] = [];
    for (let i = 0; i < REPROBE_BATCH + 5; i++) {
      artifacts.push({
        task_id: `t${String(i).padStart(2, "0")}`,
        content: autoBlockContent(3, "timeout", `job-${i}`),
        blocked_at: new Date(now - 2 * HOUR).toISOString(),
      });
    }
    artifacts.push({ task_id: "human", content: "needs-human: do not touch", blocked_at: new Date(now - 40 * DAY).toISOString() });
    const plan = planTransientReprobe({
      now, artifacts, attempts: new Map(), jobs: new Map(), lastDoneMsByAgent: new Map(),
      quota: [], broken: [], budgetSeconds: () => 3600,
    });
    expect(plan.reopen).toHaveLength(REPROBE_BATCH);
    expect(plan.reopen.some(r => r.taskId === "human")).toBe(false);
    expect(plan.skipped).toBeGreaterThan(0);
  });

  it("names the oldest transient class and counts age buckets", () => {
    const rows: BlockArtifactRow[] = [
      { task_id: "old", task_title: "old timeout", content: autoBlockContent(3, "timeout", "j1"), blocked_at: new Date(now - 40 * DAY).toISOString() },
      { task_id: "new", task_title: "fresh quota", content: autoBlockContent(3, "quota_exhausted", "j2"), blocked_at: new Date(now - HOUR).toISOString() },
      { task_id: "human", content: "needs-stronger-model", blocked_at: new Date(now - 10 * DAY).toISOString() },
    ];
    const stock = blockedStock(rows, now);
    expect(stock.by_class).toMatchObject({ transient: 2, needs_human: 1 });
    expect(stock.by_cause).toMatchObject({ timeout: 1, quota: 1 });
    expect(stock.by_age).toMatchObject({ lt_1d: 1, d7_30: 1, gte_30d: 1 });
    expect(stock.oldest_transient).toMatchObject({ cause: "timeout", task_id: "old", age_days: 40 });
    const flow = blockedFlow([
      { entity_type: "task", action: "blocked" },
      { entity_type: "task", action: "blocked" },
      { entity_type: "task", action: "blocked" },
      { entity_type: "task", action: "blocked" },
      { entity_type: "task", action: "unblocked" },
      { entity_type: "task", action: "status:open", data: { reopened: true } },
      { entity_type: "artifact", action: "blocked" },
      { entity_type: "task", action: "status:open", data: { reopened: false } },
    ]);
    expect(flow).toMatchObject({ blocked: 4, unblocked: 1, reopened: 1, ratio: 0.5 });
    expect(blockedFlow([]).ratio).toBeNull();
  });
});

function policyJson(timeouts: Record<string, number>) {
  return JSON.stringify({ dod: {}, enforcement: "observe", dispatch: { timeouts } });
}

const OPEN_BUDGET = { S: 1800, M: 3600, L: 7200, XL: 14400 };
const TIGHT_BUDGET = { S: 600, M: 600, L: 600, XL: 600 };

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} transient re-probe (gh-796)`, () => {
    let store: IStore;
    let dir: string;
    let policyPath: string;
    const oldPolicy = process.env.UNDERWRIGHT_POLICY;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-reprobe-"));
      policyPath = join(dir, "policy.json");
      writeFileSync(policyPath, policyJson(OPEN_BUDGET));
      process.env.UNDERWRIGHT_POLICY = policyPath;
      store = backend === "sqlite"
        ? new SqliteStore(join(dir, "store.db"))
        : await PgStore.connect(process.env.DATABASE_URL!);
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    async function insertJob(id: string, taskId: string, outcome: string, finishedAt: string, extra: { metadata?: string; agent?: string } = {}) {
      const agent = extra.agent ?? "grok@dell";
      const metadata = extra.metadata ?? null;
      const dedupe = `dispatch:${taskId}`;
      if (backend === "sqlite") {
        const db = new Database(join(dir, "store.db"));
        db.prepare(`INSERT INTO jobs (id,task_id,agent_id,type,command,dedupe_key,status,outcome_reason,finished_at,result_metadata)
          VALUES (?,?,?,'node','',?,'failed',?,?,?)`).run(id, taskId, agent, dedupe, outcome, finishedAt, metadata);
        db.close();
      } else {
        await (store as any).sql`INSERT INTO jobs (id,task_id,agent_id,type,command,dedupe_key,status,outcome_reason,finished_at,result_metadata)
          VALUES (${id},${taskId},${agent},'node','',${dedupe},'failed',${outcome},${finishedAt},${metadata})`;
      }
    }

    async function ceiling(taskId: string, outcome: string, jobId: string) {
      await (store as any).dispatchFailStreakCeiling(
        { task_id: taskId, agent_id: "grok@dell", dedupe_key: `dispatch:${taskId}` },
        "test", jobId, outcome);
    }

    async function timeoutBlocked(title: string) {
      const t = await store.createTask({ title, estimate: "M" });
      const dedupe = `dispatch:${t.id}`;
      for (let i = 1; i <= 3; i++) {
        await insertJob(`${t.id}-j${i}`, t.id, "timeout", `2026-12-13T0${i}:00:00.000Z`, { metadata: '{"timeout_ms":600000}' });
      }
      await ceiling(t.id, "timeout", `${t.id}-j3`);
      expect(await store.getTask(t.id)).toMatchObject({ status: "blocked" });
      void dedupe;
      return t;
    }

    function dataOf(event: any) {
      return typeof event.data === "string" ? JSON.parse(event.data) : (event.data ?? {});
    }

    it("reopens a timeout auto-block on the same sweep that leaves needs-human, spec-gap, and work failures parked", async () => {
      const timeout = await timeoutBlocked("timeout burner");
      const human = await store.createTask({ title: "ask a person" });
      expect(await store.setTaskStatus(human.id, "blocked", "agent")).not.toHaveProperty("error");
      await store.postArtifact({ task_id: human.id, agent_id: "agent", kind: "blocked", title: "needs-human", content: "needs-human: the spec contradicts itself" });
      const gap = await store.createTask({ title: "missing ac" });
      expect(await store.setTaskStatus(gap.id, "blocked", "agent")).not.toHaveProperty("error");
      await store.postArtifact({ task_id: gap.id, agent_id: "agent", kind: "blocked", content: "spec gap: acceptance criteria missing" });
      const work = await store.createTask({ title: "real failure" });
      expect(await store.setTaskStatus(work.id, "blocked", "agent")).not.toHaveProperty("error");
      await store.postArtifact({ task_id: work.id, agent_id: "agent", kind: "blocked", title: "dispatch-fail-ceiling", content: autoBlockContent(3, "work_failed", "job-w") });
      // A needs-human artifact on top of an auto-block also stays parked.
      const both = await timeoutBlocked("timeout plus human");
      await store.postArtifact({ task_id: both.id, agent_id: "agent", kind: "blocked", content: "needs-stronger-model" });

      const now = Date.now() + 20 * 60_000;
      const result = await store.sweepTransientBlocks(now);
      const reopened = result.reopened.map(r => r.task_id);
      expect(reopened).toContain(timeout.id);
      expect(reopened).not.toContain(human.id);
      expect(reopened).not.toContain(gap.id);
      expect(reopened).not.toContain(work.id);
      expect(reopened).not.toContain(both.id);
      expect(await store.getTask(timeout.id)).toMatchObject({ status: "open" });
      for (const id of [human.id, gap.id, work.id, both.id]) {
        expect(await store.getTask(id), id).toMatchObject({ status: "blocked" });
      }
      const events = (await store.auditLog(200)).filter((e: any) => e.entity_id === timeout.id && e.action === "status:open");
      expect(events).toHaveLength(1);
      expect(events[0].actor).toBe("transient-reprobe");
      const data = dataOf(events[0]);
      expect(data).toMatchObject({ from: "blocked", reopened: true });
      expect(String(data.reason)).toContain("transient timeout cleared");
      expect(String(data.reason)).toContain("exceeds the 600s ceiling");
      // The same sweep does not write a reopen for the needs-human task.
      const humanOpen = (await store.auditLog(200)).filter((e: any) => e.entity_id === human.id && e.action === "status:open");
      expect(humanOpen).toHaveLength(0);
    });

    it("does not re-probe a timeout auto-block inside the backoff window", async () => {
      const t = await timeoutBlocked("too soon");
      const result = await store.sweepTransientBlocks(Date.now() + 60_000);
      expect(result.reopened.map(r => r.task_id)).not.toContain(t.id);
      expect(result.held.map(r => r.task_id)).not.toContain(t.id);
      expect(await store.getTask(t.id)).toMatchObject({ status: "blocked" });
      const probes = (await store.auditLog(100)).filter((e: any) => e.entity_id === t.id && e.action === "transient_reprobe");
      expect(probes).toHaveLength(0);
    });

    it("holds a timeout while the ceiling still covers the budget", async () => {
      const t = await timeoutBlocked("still tight");
      writeFileSync(policyPath, policyJson(TIGHT_BUDGET));
      const result = await store.sweepTransientBlocks(Date.now() + 20 * 60_000);
      expect(result.reopened.map(r => r.task_id)).not.toContain(t.id);
      expect(result.held.map(r => r.task_id)).toContain(t.id);
      expect(await store.getTask(t.id)).toMatchObject({ status: "blocked" });
      const probes = (await store.auditLog(100)).filter((e: any) => e.entity_id === t.id && e.action === "transient_reprobe");
      expect(probes).toHaveLength(1);
      expect(dataOf(probes[0]).cleared).toBe(false);
    });

    it("reopens quota and lease-loss only after the cause clears, and refuses unfinished blockers", async () => {
      const quotaHeld = await store.createTask({ title: "quota held" });
      await insertJob("job-qh", quotaHeld.id, "quota_exhausted", "2026-12-13T01:00:00.000Z", { agent: "reprobe-quota@dell" });
      expect(await store.setTaskStatus(quotaHeld.id, "blocked", "agent")).not.toHaveProperty("error");
      await store.postArtifact({ task_id: quotaHeld.id, agent_id: "agent", kind: "blocked", title: "dispatch-fail-ceiling", content: autoBlockContent(3, "quota_exhausted", "job-qh") });
      const quotaClear = await store.createTask({ title: "quota clear" });
      await insertJob("job-qc", quotaClear.id, "quota_exhausted", "2026-12-13T01:00:00.000Z", { agent: "reprobe-free@dell" });
      expect(await store.setTaskStatus(quotaClear.id, "blocked", "agent")).not.toHaveProperty("error");
      await store.postArtifact({ task_id: quotaClear.id, agent_id: "agent", kind: "blocked", title: "dispatch-fail-ceiling", content: autoBlockContent(3, "quota_exhausted", "job-qc") });
      const leased = await store.createTask({ title: "lease quarantined" });
      await insertJob("job-ll", leased.id, "lease_lost/outcome_unknown", "2026-12-13T01:00:00.000Z", { agent: "reprobe-claude@dell" });
      expect(await store.setTaskStatus(leased.id, "blocked", "agent")).not.toHaveProperty("error");
      await store.postArtifact({ task_id: leased.id, agent_id: "agent", kind: "blocked", title: "dispatch-fail-ceiling", content: autoBlockContent(3, "lease_lost/outcome_unknown", "job-ll") });
      const leasedOk = await store.createTask({ title: "lease clear" });
      await insertJob("job-ok", leasedOk.id, "lease_lost/requeued", "2026-12-13T01:00:00.000Z", { agent: "reprobe-agy@dell" });
      expect(await store.setTaskStatus(leasedOk.id, "blocked", "agent")).not.toHaveProperty("error");
      await store.postArtifact({ task_id: leasedOk.id, agent_id: "agent", kind: "blocked", title: "dispatch-fail-ceiling", content: autoBlockContent(3, "lease_lost/requeued", "job-ok") });
      const blocker = await store.createTask({ title: "unfinished blocker" });
      const dependent = await store.createTask({ title: "still blocked by dep", blocked_by: [blocker.id] });
      // Stored status stays open until an explicit block; getTask only
      // overlays "blocked" while unfinished deps remain. The sweep reads
      // the stored status.
      expect(await store.setTaskStatus(dependent.id, "blocked", "agent")).not.toHaveProperty("error");
      await store.postArtifact({ task_id: dependent.id, agent_id: "agent", kind: "blocked", title: "dispatch-fail-ceiling", content: autoBlockContent(3, "timeout", "job-missing") });

      const future = new Date(Date.now() + 7 * DAY).toISOString();
      const observed = new Date().toISOString();
      if (backend === "sqlite") {
        const db = new Database(join(dir, "store.db"));
        db.prepare(`INSERT INTO provider_quota(provider,state,resets_at,observed_at,source_job_id,reason) VALUES (?,?,?,?,?,?)`)
          .run("reprobe-quota", "exhausted", future, observed, "job-qh", "rate_limit");
        db.prepare(`INSERT INTO harness_health(node_id,harness,state,retry_at,updated_at) VALUES (?,?,?,?,?)`)
          .run("node-1", "reprobe-claude", "broken", future, observed);
        db.close();
      } else {
        await (store as any).sql`INSERT INTO provider_quota(provider,state,resets_at,observed_at,source_job_id,reason)
          VALUES ('reprobe-quota','exhausted',${future},${observed},'job-qh','rate_limit')
          ON CONFLICT(provider) DO UPDATE SET state='exhausted', resets_at=${future}, observed_at=${observed}`;
        await (store as any).sql`INSERT INTO harness_health(node_id,harness,state,retry_at,updated_at)
          VALUES ('node-1','reprobe-claude','broken',${future},${observed})
          ON CONFLICT(node_id,harness) DO UPDATE SET state='broken', retry_at=${future}, updated_at=${observed}`;
      }

      const now = Date.now() + 20 * 60_000;
      const result = await store.sweepTransientBlocks(now);
      const reopened = result.reopened.map(r => r.task_id);
      expect(reopened).toContain(quotaClear.id);
      expect(reopened).toContain(leasedOk.id);
      expect(reopened).not.toContain(quotaHeld.id);
      expect(reopened).not.toContain(leased.id);
      expect(reopened).not.toContain(dependent.id);
      expect(await store.getTask(quotaHeld.id)).toMatchObject({ status: "blocked" });
      expect(await store.getTask(leased.id)).toMatchObject({ status: "blocked" });
      expect(await store.getTask(dependent.id)).toMatchObject({ status: "blocked" });
      expect(result.held.find(h => h.task_id === dependent.id)?.reason).toMatch(/unfinished blockers/);

      if (backend === "sqlite") {
        const db = new Database(join(dir, "store.db"));
        db.prepare(`UPDATE artifacts SET created_at=? WHERE task_id=?`).run(new Date(Date.now() - 40 * DAY).toISOString(), quotaHeld.id);
        db.close();
        const digest = await store.digest({ since: "7d" });
        expect(digest.summary).toContain("Blocked stock by class:");
        expect(digest.summary).toContain("Blocked stock by age:");
        expect(digest.blocked_stock.oldest_transient).toMatchObject({ cause: "quota", task_id: quotaHeld.id });
        expect(digest.blocked_stock.oldest_transient?.age_days).toBeGreaterThanOrEqual(39);
        expect(digest.summary).toContain(`Weekly: oldest transient class is quota — ${quotaHeld.id}`);
        expect(digest.blocked_flow.reopened).toBeGreaterThanOrEqual(2);
      }

      const again = await store.sweepTransientBlocks(now);
      expect(again.reopened.map(r => r.task_id)).not.toContain(quotaClear.id);
      expect(await store.getTask(quotaClear.id)).toMatchObject({ status: "open" });
    });
  });
}
