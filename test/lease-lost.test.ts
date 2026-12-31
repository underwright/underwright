// gh-802: lease_lost must be a retry, not a task failure.
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { serveHttp } from "../src/server.js";
import { runNode } from "../src/node-run.js";
import { saveNodeCredential } from "../src/node-client.js";
import {
  buildLeaseLostReport,
  computeNodeLeaseLoss,
  evaluateLeaseLostWindow,
  formatHeartbeatSnapshot,
  parseHeartbeatSnapshot,
  probeWorktreeBranchState,
  withLeaseLostResumeSpec,
} from "../src/lease-lost.js";
import { dorNodesFromFleet, formatFleetStatus } from "../src/fleet-status.js";

const cleanup: (() => unknown)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
afterEach(async () => {
  vi.useRealTimers();
  for (const f of cleanup.splice(0).reverse()) await f();
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function tempPolicy(obj: object) {
  const dir = mkdtempSync(join(tmpdir(), "uw-802-pol-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "policy.json");
  writeFileSync(path, JSON.stringify(obj));
  process.env.UNDERWRIGHT_POLICY = path;
  return path;
}

function initGitRepo(repoDir: string, branch?: string) {
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
  writeFileSync(join(repoDir, "README.md"), "base\n");
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
  if (branch) {
    execFileSync("git", ["-C", repoDir, "checkout", "-q", "-b", branch]);
    writeFileSync(join(repoDir, "work.txt"), "wip\n");
    execFileSync("git", ["-C", repoDir, "add", "."]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "wip"]);
  }
  return execFileSync("git", ["-C", repoDir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
}

const pgUrl = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
const backends: [string, () => Promise<any>][] = [["sqlite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-802-db-"));
  const store = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  return store;
}]];
if (pgUrl) {
  backends.push(["postgres", async () => {
    const store = await PgStore.connect(pgUrl);
    cleanup.push(() => store.close());
    return store;
  }]);
}

async function enroll(store: any, name = `node-${randomUUID().slice(0, 6)}`, ws = "ws-1") {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  const approved = await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent", "run-script"], workspace_ids: [ws] }, "admin");
  cleanup.push(() => store.revokeNode(approved.node_id, "test-cleanup"));
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    max_concurrency: 2,
    supported_operation_kinds: ["launch-agent", "run-script"],
    approved_workspace_ids: [ws],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  await store.nodeHeartbeat(issued.token, session.session_id, { capabilities_version: 1, phase: "idle" });
  return { ...issued, session, name };
}

describe("gh-802 pure helpers", () => {
  it("round-trips heartbeat snapshot with branch state and output tail", () => {
    const snap = formatHeartbeatSnapshot({
      at: "2026-12-31T21:00:00.000Z",
      branch: { name: "uw/gh-802", state: "present", head: "a1b2c3d", dirty: true, commits: 2 },
      output: "running build\nall good",
    });
    const parsed = parseHeartbeatSnapshot(snap);
    expect(parsed).toEqual({
      at: "2026-12-31T21:00:00.000Z",
      branch: { name: "uw/gh-802", state: "present", head: "a1b2c3d", dirty: true, commits: 2 },
      output: "running build\nall good",
    });
  });

  it("probes real git workspace branch state (present vs missing)", () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-802-git-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const head = initGitRepo(dir, "uw/gh-802");
    expect(probeWorktreeBranchState(dir, "job-1", "gh-802")).toMatchObject({
      name: "uw/gh-802",
      state: "present",
      head,
    });
    expect(probeWorktreeBranchState(dir, "job-1", "gh-999")).toEqual({
      name: "uw/gh-999",
      state: "missing",
    });
  });

  it("builds non-empty lease_lost report and bounded resume prompt", () => {
    const snap = formatHeartbeatSnapshot({
      at: "2026-12-31T21:05:00.000Z",
      branch: { name: "uw/gh-802", state: "present", head: "deadbee", dirty: false },
      output: "tests 12/12",
    });
    const report = buildLeaseLostReport({
      jobId: "job-11111111",
      taskId: "gh-802",
      nodeId: "node-1",
      nodeName: "yoga",
      existingResult: snap,
      successorJobId: "job-22222222",
      evidenceCount: 1,
      ledgerLast: { status: "progress", summary: "implemented drain" },
    });
    expect(report.outcomeReason).toBe("lease_lost/requeued");
    expect(report.result).toContain("last_heartbeat: 2026-12-31T21:05:00.000Z");
    expect(report.result).toContain("uw/gh-802 (present, head=deadbee, dirty=no)");
    expect(report.result).toContain("tests 12/12");
    expect(report.metadata).toMatchObject({
      outcome_reason: "lease_lost/requeued",
      retry_disposition: "requeue_no_strike",
      successor_job_id: "job-22222222",
      last_heartbeat_at: "2026-12-31T21:05:00.000Z",
      branch: { name: "uw/gh-802", state: "present", head: "deadbee", dirty: false },
    });

    const specJson = withLeaseLostResumeSpec(
      JSON.stringify({ version: 1, kind: "launch-agent", workspace_id: "ws", payload: { workspace_id: "ws", harness: "claude", prompt: "base prompt" } }),
      { priorJobId: "job-11111111", lastHeartbeatAt: "2026-12-31T21:05:00.000Z", branch: report.metadata.branch as any },
    );
    const parsed = JSON.parse(specJson);
    expect(parsed.payload.prompt).toContain("RESUMING AFTER LEASE_LOST");
    expect(parsed.payload.prompt).toContain("uw/gh-802");
  });

  it("evaluates 7d lease_lost share (<2%) and empty-result failure checks", () => {
    const ok = evaluateLeaseLostWindow([
      ...Array.from({ length: 99 }, () => ({ status: "done", outcome_reason: null, result: "ok", target_node_id: "n1" })),
      { status: "failed", outcome_reason: "lease_lost/requeued", result: "snap", target_node_id: "n1" },
    ]);
    expect(ok.share_ok).toBe(true);
    expect(ok.empty_ok).toBe(true);

    const bad = evaluateLeaseLostWindow([
      ...Array.from({ length: 90 }, () => ({ status: "done", outcome_reason: null, result: "ok", target_node_id: "n1" })),
      ...Array.from({ length: 10 }, () => ({ status: "failed", outcome_reason: "lease_lost/outcome_unknown", result: "", target_node_id: "n1" })),
    ]);
    expect(bad.share_ok).toBe(false);
    expect(bad.empty_ok).toBe(false);
    expect(bad.empty_result_failed).toBe(10);
  });

  it("computes per-node 24h/7d lease_lost stats and threshold", () => {
    const now = Date.now();
    const rows = [
      ...Array.from({ length: 6 }, () => ({ target_node_id: "n1", outcome_reason: "lease_lost/requeued", finished_at: new Date(now - 3600_000).toISOString() })),
      { target_node_id: "n1", outcome_reason: null, finished_at: new Date(now - 3600_000).toISOString() },
      { target_node_id: "n1", outcome_reason: "lease_lost/outcome_unknown", finished_at: new Date(now - 3 * 86400_000).toISOString() },
    ];
    const stats = computeNodeLeaseLoss(rows, "n1", now);
    expect(stats.lost_24h).toBe(6);
    expect(stats.finished_24h).toBe(7);
    expect(stats.lost_7d).toBe(7);
    expect(stats.exceeded).toBe(true);
  });
});

describe.each(backends)("gh-802 store parity (%s)", (_name, open) => {
  it("requeues dispatch:* launch-agent on sweepExpiredNodeJobs without unique-index violation, zero strike, and rich result", async () => {
    tempPolicy({ dod: {}, enforcement: "observe", dispatcher: { enabled: false } });
    const store = await open();
    const ws = `ws-${randomUUID().slice(0, 6)}`;
    const node = await enroll(store, `n-${randomUUID().slice(0, 6)}`, ws);
    const task = await store.createTask({ title: "requeue dispatch job", estimate: "S", ac_ids: ["a1"] });
    const submitted = await store.submitNodeTask({
      target_node_id: node.node_id,
      task_id: task.id,
      agent_id: `claude@${node.name}`,
      node_spec: { version: 1, kind: "launch-agent", workspace_id: ws, payload: { workspace_id: ws, harness: "claude", prompt: "solve it" } },
    });
    // Exercise the fleet-global dispatch:* unique index (jobs_active_dispatch_task) as well.
    await store.nodeQuery("UPDATE jobs SET dedupe_key=? WHERE id=?", [`dispatch:${task.id}`, submitted.id]);
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.id).toBe(submitted.id);

    // Push a heartbeat snapshot via renew before dropping.
    const snap = formatHeartbeatSnapshot({
      at: "2026-12-31T21:15:00.000Z",
      branch: { name: `uw/${task.id}`, state: "present", head: "cafe123", dirty: false, commits: 1 },
      output: "commit 1 done",
    });
    const renewed = await store.renewNodeJob(node.token, node.session.session_id, leased.id, leased.lease_token, snap);
    expect(renewed.error).toBeUndefined();

    // Expire lease and clear active_job_ids (simulating dead daemon).
    await store.nodeHeartbeat(node.token, node.session.session_id, { active_job_ids: [], phase: "idle" });
    await store.nodeQuery("UPDATE jobs SET lease_expires=? WHERE id=?", [new Date(Date.now() - 60_000).toISOString(), leased.id]);
    const swept = await store.sweepExpiredNodeJobs();
    expect(swept.expired).toContain(leased.id);
    expect(swept.retried).toHaveLength(1);

    const oldJob = await store.getJob(leased.id);
    expect(oldJob.status).toBe("failed");
    expect(oldJob.outcome_reason).toBe("lease_lost/requeued");
    expect(oldJob.result).toContain("last_heartbeat: 2026-12-31T21:15:00.000Z");
    expect(oldJob.result).toContain(`uw/${task.id} (present, head=cafe123`);
    expect(oldJob.result).toContain("commit 1 done");

    const nextJob = await store.getJob(swept.retried[0]);
    expect(nextJob.status).toBe("queued");
    expect(nextJob.retry_of).toBe(leased.id);
    expect(nextJob.dedupe_key).toBe(`dispatch:${task.id}`);
    const nextSpec = typeof nextJob.node_spec === "string" ? JSON.parse(nextJob.node_spec) : nextJob.node_spec;
    expect(nextSpec.payload.prompt).toContain("RESUMING AFTER LEASE_LOST");
    expect(nextSpec.payload.prompt).toContain("cafe123");

    // Zero strike increment: task remains open.
    expect((await store.getTask(task.id)).status).toBe("open");
  });

  it("finishNodeJob accepts daemon-reported lease_lost, requeues with zero strike, and skips provider quarantine", async () => {
    tempPolicy({ dod: {}, enforcement: "observe", dispatcher: { enabled: false } });
    const store = await open();
    const ws = `ws-${randomUUID().slice(0, 6)}`;
    const node = await enroll(store, `n-${randomUUID().slice(0, 6)}`, ws);
    const task = await store.createTask({ title: "drain reported", estimate: "S", ac_ids: ["a1"] });
    const submitted = await store.submitNodeTask({
      target_node_id: node.node_id,
      task_id: task.id,
      agent_id: `claude@${node.name}`,
      node_spec: { version: 1, kind: "launch-agent", workspace_id: ws, payload: { workspace_id: ws, harness: "claude", prompt: "solve it" } },
    });
    // Exercise the fleet-global dispatch:* unique index (jobs_active_dispatch_task) as well.
    await store.nodeQuery("UPDATE jobs SET dedupe_key=? WHERE id=?", [`dispatch:${task.id}`, submitted.id]);
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);

    const finished = await store.finishNodeJob(
      node.token, node.session.session_id, leased.id, leased.lease_token,
      "failed",
      `lease_lost: daemon shutdown drain timeout\nlast_heartbeat: 2026-12-31T21:20:00.000Z\nbranch: uw/${task.id} (present, head=abc1234)`,
      {
        outcome_reason: "lease_lost",
        daemon_shutdown: true,
        last_heartbeat_at: "2026-12-31T21:20:00.000Z",
        branch: { name: `uw/${task.id}`, state: "present", head: "abc1234" },
      },
    );
    expect(finished.error).toBeUndefined();
    expect(finished.successor).toBeTruthy();

    const oldJob = await store.getJob(leased.id);
    expect(oldJob.outcome_reason).toBe("lease_lost/requeued");
    expect(oldJob.result).toContain("abc1234");
    const retry = await store.getJob(finished.successor);
    expect(retry.status).toBe("queued");
    expect(retry.retry_of).toBe(leased.id);
    expect((await store.getTask(task.id)).status).toBe("open");
  });

  it("fleetStatus surfaces per-node lease_lost rate and raises excessive_lease_loss blocker (>5/day)", async () => {
    const ws = `ws-${randomUUID().slice(0, 6)}`;
    tempPolicy({
      dod: {}, enforcement: "observe",
      dispatch: { enabled: true, default_workspace: "", workspaces: { [`acme/${ws}`]: ws }, harness_order: ["claude"] },
    });
    const store = await open();
    const flaky = await enroll(store, `flaky-${randomUUID().slice(0, 6)}`, ws);
    const healthy = await enroll(store, `ok-${randomUUID().slice(0, 6)}`, ws);
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 6; i++) {
      await store.nodeQuery(
        "INSERT INTO jobs (id,agent_id,type,command,target_node_id,status,outcome_reason,result,finished_at) VALUES (?,?,'node','',?,'failed','lease_lost/requeued','snap',?)",
        [`job-fl-${randomUUID().slice(0, 8)}`, `claude@${flaky.name}`, flaky.node_id, nowIso],
      );
    }
    await store.nodeQuery(
      "INSERT INTO jobs (id,agent_id,type,command,target_node_id,status,outcome_reason,result,finished_at) VALUES (?,?,'node','',?,'done',NULL,'ok',?)",
      [`job-ok-${randomUUID().slice(0, 8)}`, `claude@${healthy.name}`, healthy.node_id, nowIso],
    );

    const fleet = await store.fleetStatus();
    const fnFlaky = fleet.nodes.find((n: any) => n.id === flaky.node_id)!;
    const fnHealthy = fleet.nodes.find((n: any) => n.id === healthy.node_id)!;
    expect(fnFlaky.lease_loss.lost_24h).toBe(6);
    expect(fnFlaky.lease_loss.exceeded).toBe(true);
    expect(fnFlaky.work.find((w: any) => w.workspace_id === ws)!.blockers.some((b: any) => b.code === "excessive_lease_loss")).toBe(true);
    expect(fnHealthy.lease_loss.exceeded).toBe(false);
    expect(formatFleetStatus(fleet)).toContain("excessive_lease_loss");
    const dor = dorNodesFromFleet({ nodes: [fnFlaky, fnHealthy] });
    expect(dor[0].online).toBe(false);
    expect(dor[1].online).toBe(true);
  });
});

describe("gh-802 daemon bounded drain & mid-job kill integration", () => {
  it("drains short jobs cleanly on SIGTERM and reports long jobs as lease_lost/requeued before exiting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-802-daemon-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    tempPolicy({ dod: {}, enforcement: "observe", dispatcher: { enabled: false, node_retry: { kinds: ["launch-agent", "run-script"], max_attempts: 3 } } });

    const dbPath = join(dir, "store.db");
    const store = new SqliteStore(dbPath);
    cleanup.push(() => store.close());
    const http = await serveHttp(dbPath, "127.0.0.1", 0, "admin-secret");
    cleanup.push(() => new Promise<void>(r => { http.close(() => r()); http.closeAllConnections(); }));
    const url = `http://127.0.0.1:${(http.address() as any).port}`;

    const repoDir = join(dir, "repo");
    const taskLong = store.createTask({ title: "long task", estimate: "S", ac_ids: ["a1"] });
    const head = initGitRepo(repoDir, `uw/${taskLong.id}`);

    const node = await enroll(store, "daemon-box", "ws");
    const nodeDir = join(dir, "node-state");
    saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, nodeDir);

    // 1. Short job completes inside bounded drain -> done, zero lease_lost.
    const jShort = store.submitNodeTask({
      target_node_id: node.node_id,
      node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: {} },
    });
    const sd1 = new AbortController();
    let started1 = false;
    const run1 = runNode({
      dir: nodeDir, signal: sd1.signal, heartbeatMs: 40, capabilitiesMs: 5000, renewMs: 100, drainTimeoutMs: 2000,
      config: { workspaces: { ws: repoDir } },
      probe: () => ({ protocol_version: 1, harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] }),
      executor: async () => { started1 = true; await new Promise(r => setTimeout(r, 120)); return { status: "done", result: "finished cleanly in drain" }; },
    });
    await vi.waitFor(() => expect(started1).toBe(true), { timeout: 10_000 });
    sd1.abort();
    await run1;
    expect(store.getJob(jShort.id)).toMatchObject({ status: "done", result: "finished cleanly in drain" });

    // 2. Long job exceeds drainTimeoutMs -> daemon reports lease_lost/requeued with branch + heartbeat before exit.
    const jLong = store.submitNodeTask({
      target_node_id: node.node_id,
      task_id: taskLong.id,
      agent_id: `claude@${node.name}`,
      node_spec: { version: 1, kind: "launch-agent", workspace_id: "ws", payload: { workspace_id: "ws", harness: "claude", prompt: "long work" } },
    });
    (store as any).db.prepare("UPDATE jobs SET dedupe_key=? WHERE id=?").run(`dispatch:${taskLong.id}`, jLong.id);
    const sd2 = new AbortController();
    let started2 = false;
    const run2 = runNode({
      dir: nodeDir, signal: sd2.signal, heartbeatMs: 40, capabilitiesMs: 5000, renewMs: 100, drainTimeoutMs: 150,
      config: { workspaces: { ws: repoDir } },
      probe: () => ({ protocol_version: 1, harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] }),
      executor: async (_job, sig) => {
        started2 = true;
        await new Promise<void>(r => sig?.addEventListener("abort", () => r(), { once: true }));
        return { status: "failed", result: "interrupted mid-work" };
      },
    });
    await vi.waitFor(() => expect(started2).toBe(true), { timeout: 10_000 });
    sd2.abort();
    await run2;
    const closed = store.getJob(jLong.id);
    expect(closed.status).toBe("failed");
    expect(closed.outcome_reason).toBe("lease_lost/requeued");
    expect(closed.result).toContain("last_heartbeat:");
    expect(closed.result).toContain(`uw/${taskLong.id}`);
    expect(closed.result).toContain(head);
    const retries = (store as any).db.prepare("SELECT id, status, retry_of FROM jobs WHERE retry_of=?").all(jLong.id);
    expect(retries).toHaveLength(1);
    expect(retries[0].status).toBe("queued");
    expect(store.getTask(taskLong.id).status).toBe("open");
  }, 20_000);
});
