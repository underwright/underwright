/** gh-252: failsafe daemon-admin channel + daemon.lock liveness. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { readNodeCredential, saveNodeCredential } from "../src/node-client.js";
import { runNode } from "../src/node-run.js";
import { serveHttp } from "../src/server.js";
import { configHash } from "../src/node-executors.js";
import { nodeCredentialFingerprint, nodePolicySchema, nodeSpecAllowed, projectNode } from "../src/node-protocol.js";
import { acquireDaemonLock, checkAdminOp, clearDaemonLock, inspectDaemonLock, lockOwnerAlive } from "../src/node-admin.js";
import { processStart } from "../src/node-journal.js";
import { renderDashboard } from "../src/dashboard.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const deadPid = () => {
  // A pid that existed and is now gone.
  const child = spawn(process.execPath, ["-e", "0"]);
  return new Promise<number>(resolve => child.on("exit", () => resolve(child.pid!)));
};

describe("daemon.lock liveness", () => {
  it("reaps a legacy bare-pid lock whose process is dead", async () => {
    const dir = tmp("uw-lock-");
    writeFileSync(join(dir, "daemon.lock"), String(await deadPid()));
    const logs: string[] = [];
    const release = acquireDaemonLock(dir, m => logs.push(m));
    expect(logs.join()).toContain("pid_dead");
    const owner = JSON.parse(readFileSync(join(dir, "daemon.lock"), "utf8"));
    expect(owner).toMatchObject({ pid: process.pid });
    release();
    expect(existsSync(join(dir, "daemon.lock"))).toBe(false);
  });

  it("reaps a lock carrying our own pid from a previous incarnation (container PID reuse)", () => {
    const dir = tmp("uw-lock-");
    writeFileSync(join(dir, "daemon.lock"), String(process.pid));
    const logs: string[] = [];
    acquireDaemonLock(dir, m => logs.push(m))();
    expect(logs.join()).toContain("own_pid_recycled");
  });

  it("reaps a live pid whose process start time no longer matches (recycled pid)", () => {
    const dir = tmp("uw-lock-");
    // process.ppid is alive; the recorded start time is not its start time.
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: process.ppid, process_start: "1" }));
    if (processStart(process.ppid) === undefined) return; // non-Linux: no /proc identity
    expect(lockOwnerAlive({ pid: process.ppid, process_start: "1" }).reason).toBe("pid_recycled");
    const logs: string[] = [];
    acquireDaemonLock(dir, m => logs.push(m))();
    expect(logs.join()).toContain("pid_recycled");
  });

  it("refuses while a live daemon holds the lock (other process, or this one)", () => {
    const dir = tmp("uw-lock-");
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: process.ppid, process_start: processStart(process.ppid) }));
    expect(() => acquireDaemonLock(dir)).toThrow(/already running/);
    rmSync(join(dir, "daemon.lock"));
    const release = acquireDaemonLock(dir);
    expect(() => acquireDaemonLock(dir)).toThrow(/already running/);
    expect(inspectDaemonLock(dir).reason).toBe("held_by_self");
    expect(clearDaemonLock(dir).action).toBe("kept");
    // Lock deleted out from under the daemon: clear-lock re-takes it.
    rmSync(join(dir, "daemon.lock"));
    expect(clearDaemonLock(dir)).toMatchObject({ action: "reclaimed", after: { reason: "held_by_self" } });
    release();
  });
});

describe("admin op gates", () => {
  const withAdmin = JSON.stringify({ features: ["daemon-admin"] });
  it("allowed_admin_ops defaults closed; each op is its own opt-in; needs the daemon feature", () => {
    const policy = nodePolicySchema.parse({ allowed_task_types: ["run-script"], workspace_ids: [] });
    expect(policy.allowed_admin_ops).toEqual([]);
    const spec = { kind: "daemon-admin", payload: { op: "report" } };
    expect(nodeSpecAllowed(policy, spec, withAdmin)).toBe(false);
    // allowed_task_types never implies an admin op.
    expect(nodeSpecAllowed({ ...policy, allowed_task_types: ["daemon-admin"] }, spec, withAdmin)).toBe(false);
    const open = { ...policy, allowed_admin_ops: ["report" as const] };
    expect(nodeSpecAllowed(open, spec, withAdmin)).toBe(true);
    expect(nodeSpecAllowed(open, { kind: "daemon-admin", payload: { op: "restart-self" } }, withAdmin)).toBe(false);
    expect(nodeSpecAllowed(open, spec, JSON.stringify({ features: [] }))).toBe(false);
    // Independent of harness/workspace/quota state: no harnesses, stale caps.
    expect(nodeSpecAllowed(open, spec, JSON.stringify({ features: ["daemon-admin"], harnesses: [], supported_operation_kinds: ["run-script"] }), "2000-01-01T00:00:00Z")).toBe(true);
  });

  it("submit gate: admin scope, explicit target, well-formed payload", () => {
    expect(checkAdminOp({ kind: "daemon-admin", payload: { op: "report" } }, "n", "claude@yoga")).toMatchObject({ status_code: 403 });
    expect(checkAdminOp({ kind: "daemon-admin", payload: { op: "report" } }, undefined, "admin")).toMatchObject({ status_code: 400 });
    expect(checkAdminOp({ kind: "daemon-admin", payload: { op: "rm -rf" } }, "n", "admin")).toMatchObject({ status_code: 400 });
    expect(checkAdminOp({ kind: "daemon-admin", payload: { op: "re-enroll" } }, "n", "admin")).toMatchObject({ status_code: 400 });
    expect(checkAdminOp({ kind: "daemon-admin", payload: { op: "update-config", config: { workspaces: { w: "rel" } } } }, "n", "admin")).toMatchObject({ status_code: 400 });
    expect(checkAdminOp({ kind: "daemon-admin", payload: { op: "re-enroll", rotate: true } }, "n", "admin")).toMatchObject({ op: "re-enroll", summary: { rotate: true } });
  });

  it("projects admin-channel state onto the node and the dashboard pane", () => {
    const n = projectNode({ id: "n1", name: "yoga", state: "approved", policy_json: JSON.stringify({ allowed_admin_ops: ["report", "clear-lock"] }), capabilities_json: JSON.stringify({ features: ["daemon-admin"] }) });
    expect(n).toMatchObject({ admin_channel: true, allowed_admin_ops: ["report", "clear-lock"] });
    const html = renderDashboard({ nodes: [n] } as any);
    expect(html).toContain("report, clear-lock");
  });
});

// ── end to end: real HTTP control plane (SQLite) + real daemon ──────────────

const caps = (store: any, id: string) =>
  JSON.parse(store.nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [id])[0]?.capabilities_json ?? "{}");
const job = (store: any, id: string) => store.nodeQuery("SELECT status,result,result_metadata,started_at FROM jobs WHERE id=?", [id])[0];
const admin = (op: string, extra: Record<string, unknown> = {}) => ({ version: 1 as const, kind: "daemon-admin" as const, payload: { op, ...extra } });

async function harness(initialConfig?: (ws: string) => Record<string, unknown>) {
  const dir = tmp("uw-admin-");
  const ws = tmp("uw-admin-ws-");
  const path = join(dir, "store.db");
  const store: any = new SqliteStore(path);
  cleanup.push(() => store.close());
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "yoga", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: ["ws"] }, "admin");
  const node = await store.exchangeNodeEnrollment(e.id, secret);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const configPath = join(dir, "node-executors.json");
  const initial = initialConfig ? initialConfig(ws) : { workspaces: { ws }, scripts: { hang: { executable: "sleep", args: ["30"] } } };
  writeFileSync(configPath, JSON.stringify(initial, null, 2) + "\n");
  const shutdown = new AbortController();
  const running = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 600_000, renewMs: 50, config: initial as any, configPath });
  cleanup.push(async () => { shutdown.abort(); await running.catch(() => undefined); });
  await vi.waitFor(() => expect(caps(store, node.node_id).features).toContain("daemon-admin"), { timeout: 10_000 });
  const allow = (ops: string[]) => store.setNodePolicy(node.node_id, { allowed_task_types: ["run-script"], workspace_ids: ["ws"], allowed_admin_ops: ops }, "admin");
  return { store, dir, ws, node, configPath, initial, running, shutdown, url, allow };
}

it("report: policy-gated, delivered while the only worker slot is wedged, audited end to end", async () => {
  const { store, node, initial, allow } = await harness();
  // Closed by default: refused at submit, audited.
  expect(await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("report"), agent_id: "admin" })).toMatchObject({ status_code: 403 });
  expect(await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("report"), agent_id: "claude@yoga" })).toMatchObject({ status_code: 403, error: "daemon-admin requires admin scope" });
  expect(await store.submitNodeTask({ node_spec: admin("report"), agent_id: "admin" })).toMatchObject({ status_code: 400 });
  await allow(["report"]);

  // Wedge the single slot (concurrency 1) with a long job, and queue a second
  // normal job behind it: the admin op must still run, ahead of the queue.
  const hang = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "hang" } } });
  await vi.waitFor(() => expect(job(store, hang.id).status).toBe("running"), { timeout: 10_000 });
  const queuedBehind = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "hang" } } });
  const report = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("report", { journal_lines: 5 }), agent_id: "admin" });
  expect(report).toMatchObject({ status: "queued" });
  await vi.waitFor(() => expect(job(store, report.id).status).toBe("done"), { timeout: 10_000 });
  expect(job(store, queuedBehind.id).status).toBe("queued");
  expect(job(store, hang.id).status).toBe("running");

  const body = JSON.parse(job(store, report.id).result);
  expect(body).toMatchObject({ node_id: node.node_id, pid: process.pid, config_hash: configHash(initial), supported_operation_kinds: ["run-script"] });
  expect(body.active_job_ids).toEqual(expect.arrayContaining([hang.id, report.id]));
  expect(body.capabilities.last_attestation).toMatchObject({ status: 200 });
  expect(body.logs.source).toMatch(/telemetry\.jsonl|journalctl/);
  expect(JSON.parse(job(store, report.id).result_metadata)).toMatchObject({ admin_op: "report", config_hash: configHash(initial) });

  const audit = JSON.stringify(store.auditLog(300));
  for (const action of ["admin_op_denied", "admin_op_submitted", "admin_op_applied", "policy_updated"]) expect(audit).toContain(action);
  expect(audit).toContain("allowed_admin_ops");
});

it("update-config repairs a node whose config is the broken thing; clear-lock confirms ownership", async () => {
  // Broken: the only script points at a binary that does not exist.
  const { store, node, configPath, ws, dir, allow } = await harness(ws => ({ workspaces: { ws }, scripts: { smoke: { executable: "/nonexistent/uw-bin" } } }));
  await allow(["update-config", "clear-lock"]);
  const broken = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "smoke" } } });
  await vi.waitFor(() => expect(job(store, broken.id).status).toBe("failed"), { timeout: 10_000 });

  const fixed = { workspaces: { ws }, scripts: { smoke: { executable: "echo", args: ["fixed-ok"] } } };
  const push = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("update-config", { config: fixed }), agent_id: "admin" });
  await vi.waitFor(() => expect(job(store, push.id).status).toBe("done"), { timeout: 10_000 });
  expect(JSON.parse(job(store, push.id).result_metadata)).toMatchObject({ admin_op: "update-config", config_applied: true, pushed_hash: configHash(fixed) });
  expect(JSON.parse(readFileSync(configPath, "utf8")).scripts.smoke.executable).toBe("echo");
  const rerun = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "smoke" } } });
  await vi.waitFor(() => expect(job(store, rerun.id).status).toBe("done"), { timeout: 10_000 });
  expect(job(store, rerun.id).result).toContain("fixed-ok");

  // Lock file clobbered by a stray process write: clear-lock reclaims it.
  writeFileSync(join(dir, "daemon.lock"), "999999999");
  const clear = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("clear-lock"), agent_id: "admin" });
  await vi.waitFor(() => expect(job(store, clear.id).status).toBe("done"), { timeout: 10_000 });
  expect(job(store, clear.id).result).toContain("reclaimed");
  expect(JSON.parse(readFileSync(join(dir, "daemon.lock"), "utf8")).pid).toBe(process.pid);
});

it("re-enroll rotates the credential in place; restart-self ends the daemon with restart and frees the lock", async () => {
  const { store, node, dir, running, allow } = await harness();
  await allow(["re-enroll", "restart-self"]);
  const before = nodeCredentialFingerprint(readNodeCredential(dir).token);
  const rot = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("re-enroll", { rotate: true }), agent_id: "admin" });
  await vi.waitFor(() => expect(job(store, rot.id).status).toBe("done"), { timeout: 10_000 });
  const after = nodeCredentialFingerprint(readNodeCredential(dir).token);
  expect(after).not.toBe(before);
  expect(JSON.parse(job(store, rot.id).result_metadata)).toMatchObject({ admin_op: "re-enroll", rotated: true, previous_fingerprint: before, credential_fingerprint: after });

  // Repoint to an unreachable origin is refused; the credential stays put.
  const bad = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("re-enroll", { url: "http://127.0.0.1:1" }), agent_id: "admin" });
  await vi.waitFor(() => expect(job(store, bad.id).status).toBe("failed"), { timeout: 15_000 });
  expect(job(store, bad.id).result).toContain("unreachable");

  const restart = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("restart-self"), agent_id: "admin" });
  await expect(running).resolves.toEqual({ restart: true });
  expect(job(store, restart.id).status).toBe("done");
  expect(existsSync(join(dir, "daemon.lock"))).toBe(false);
  const applied = store.auditLog(300).filter((e: any) => e.action === "admin_op_applied").map((e: any) => JSON.parse(e.data));
  expect(applied).toEqual(expect.arrayContaining([expect.objectContaining({ job_id: restart.id, op: "restart-self" }), expect.objectContaining({ job_id: rot.id, op: "re-enroll", rotated: true })]));
}, 30_000);

it("admin_only polls never lease board work; an op removed from policy after submit is refused at lease time", async () => {
  const { store, node, dir, allow, shutdown, running } = await harness();
  shutdown.abort(); await running;
  const token = readNodeCredential(dir).token;
  const { session_id } = await store.startNodeSession(token);
  const normal = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "hang" } } });
  expect(await store.pollNodeJob(token, session_id, 0, undefined, [], true)).toMatchObject({ empty: true });
  expect(job(store, normal.id).status).toBe("queued");

  await allow(["report"]);
  const queued = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("report"), agent_id: "admin" });
  await allow([]);
  expect(await store.pollNodeJob(token, session_id, 0, undefined, [], true)).toMatchObject({ empty: true });
  expect(store.nodeQuery("SELECT status,outcome_reason FROM jobs WHERE id=?", [queued.id])[0]).toMatchObject({ status: "failed", outcome_reason: "policy_denied" });
  expect(JSON.stringify(store.auditLog(300))).toContain("policy_denied_at_lease");

  // Priority: an admin op queued after normal work is leased first.
  await allow(["report"]);
  const first = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: admin("report"), agent_id: "admin" });
  expect((await store.pollNodeJob(token, session_id, 0)).id).toBe(first.id);
});

// ── Postgres parity: same submit gate, priority, capacity bypass, audit ─────
it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)("PgStore parity: daemon-admin gate, admin_only poll, priority + capacity bypass, lease-time recheck, finish audit", async () => {
  const { PgStore } = await import("../src/pstore.js");
  const { defaultInventoryProbe } = await import("../src/node-run.js");
  const { nodeHash, nodeSecret } = await import("../src/node-protocol.js");
  const store: any = await PgStore.connect(process.env.UNDERWRIGHT_TEST_DATABASE_URL!);
  let nodeId: string | undefined;
  try {
    const secret = nodeSecret();
    const e: any = await store.createNodeEnrollment({ version: 1, name: "admin-parity", platform: "linux", arch: "x64", device_secret_hash: nodeHash(secret) });
    const base = { allowed_task_types: ["run-script"] as ["run-script"], workspace_ids: ["ws"] };
    nodeId = (await store.approveNodeEnrollment(e.id, e.code, base, "admin")).node_id;
    const issued = await store.exchangeNodeEnrollment(e.id, secret);
    const { session_id } = await store.startNodeSession(issued.token);
    const inventory = { ...defaultInventoryProbe(), max_concurrency: 1, supported_operation_kinds: ["run-script"], approved_workspace_ids: ["ws"], features: ["daemon-admin"] };
    expect(await store.putNodeCapabilities(issued.token, session_id, 1, inventory)).not.toHaveProperty("error");
    const spec = admin("report");
    expect(await store.submitNodeTask({ target_node_id: nodeId, node_spec: spec, agent_id: "admin" })).toMatchObject({ status_code: 403 });
    expect(await store.submitNodeTask({ target_node_id: nodeId, node_spec: spec, agent_id: "claude@yoga" })).toMatchObject({ status_code: 403 });
    expect(await store.setNodePolicy(nodeId, { ...base, allowed_admin_ops: ["report"] }, "admin")).toMatchObject({ policy: { allowed_admin_ops: ["report"] } });

    // Fill the single slot with normal work, queue another behind it.
    const w1 = await store.submitNodeTask({ target_node_id: nodeId, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "x" } } });
    const w2 = await store.submitNodeTask({ target_node_id: nodeId, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "x" } } });
    expect(await store.pollNodeJob(issued.token, session_id, 0, undefined, [], true)).toMatchObject({ empty: true });
    const leased1 = await store.pollNodeJob(issued.token, session_id, 0);
    expect(leased1.id).toBe(w1.id);
    const a = await store.submitNodeTask({ target_node_id: nodeId, node_spec: spec, agent_id: "admin" });
    expect(a).toMatchObject({ status: "queued" });
    // Slot full (w1 running, held): the admin op is still leased, ahead of w2.
    const leasedAdmin = await store.pollNodeJob(issued.token, session_id, 0, undefined, [w1.id], true);
    expect(leasedAdmin.id).toBe(a.id);
    expect(await store.finishNodeJob(issued.token, session_id, a.id, leasedAdmin.lease_token, "done", "{}", { admin_op: "report", config_hash: "abc" })).toMatchObject({ status: "done" });

    // Lease-time recheck after the op leaves policy.
    const b = await store.submitNodeTask({ target_node_id: nodeId, node_spec: spec, agent_id: "admin" });
    await store.setNodePolicy(nodeId, base, "admin");
    expect(await store.pollNodeJob(issued.token, session_id, 0, undefined, [w1.id], true)).toMatchObject({ empty: true });
    const rowB = (await store.nodeQuery("SELECT status,outcome_reason FROM jobs WHERE id=?", [b.id]))[0];
    expect(rowB).toMatchObject({ status: "failed", outcome_reason: "policy_denied" });
    expect((await store.nodeQuery("SELECT status FROM jobs WHERE id=?", [w2.id]))[0].status).toBe("queued");

    const audit = JSON.stringify(await store.auditLog(1000));
    for (const action of ["admin_op_denied", "admin_op_submitted", "admin_op_applied", "policy_denied_at_lease"]) expect(audit).toContain(action);
  } finally { if (nodeId) await store.revokeNode(nodeId, "test-cleanup"); await store.close(); }
}, 30_000);
