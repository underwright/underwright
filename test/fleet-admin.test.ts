// gh-755: fleet status, pause/resume/drain. The scenario runs on SQLite and,
// when UNDERWRIGHT_TEST_DATABASE_URL is set, on Postgres.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { handleDashboardRequest } from "../src/dashboard.js";
import { formatFleetStatus, type FleetNode } from "../src/fleet-status.js";
import { outOfRotationAgent } from "../src/node-protocol.js";
import { snapshotFleet } from "../src/starvation.js";

const cleanup: (() => unknown)[] = [];
const saved = { policy: process.env.UNDERWRIGHT_POLICY, throttle: process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS };
let ws = "", repo = "";
beforeEach(() => {
  process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
  // Unique per test: the Postgres database is shared between tests and files.
  ws = `ws-${randomUUID().slice(0, 8)}`; repo = `acme/${ws}`;
  const dir = mkdtempSync(join(tmpdir(), "uw-755-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "policy.json"), JSON.stringify({
    dod: {}, enforcement: "observe",
    dispatch: { enabled: true, default_workspace: "", workspaces: { [repo]: ws, "acme/aura": "aura" }, harness_order: ["claude"] },
    dispatcher: { enabled: true, idle_minutes: 60 },
  }));
  process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
});
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  for (const [k, v] of [["UNDERWRIGHT_POLICY", saved.policy], ["UNDERWRIGHT_DISPATCH_THROTTLE_MS", saved.throttle]] as const)
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

const pgUrl = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
const backends: [string, () => Promise<any>][] = [["sqlite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-755-db-"));
  const store = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  return store;
}]];
if (pgUrl) backends.push(["postgres", async () => {
  const store = await PgStore.connect(pgUrl);
  cleanup.push(() => store.close());
  return store;
}]);

const ready = { id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } };
async function enroll(store: any, o: { name?: string; workspaces?: string[]; attested?: string[]; harnesses?: any[] } = {}) {
  const name = o.name ?? `box-${randomUUID().slice(0, 8)}`;
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, platform: "linux", arch: "x64", device_secret_hash: createHash("sha256").update(secret).digest("hex") });
  const { node_id } = await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent", "run-script"], workspace_ids: o.workspaces ?? [ws] }, "admin");
  cleanup.push(() => store.revokeNode(node_id, "test-cleanup"));
  const { token } = await store.exchangeNodeEnrollment(e.id, secret);
  const { session_id } = await store.startNodeSession(token);
  const caps = await store.putNodeCapabilities(token, session_id, 1, {
    max_concurrency: 3, supported_operation_kinds: ["launch-agent", "run-script"],
    approved_workspace_ids: o.attested ?? o.workspaces ?? [ws], harnesses: o.harnesses ?? [ready],
  });
  expect(caps.error).toBeUndefined();
  await store.nodeHeartbeat(token, session_id, { capabilities_version: 1 });
  return { id: node_id as string, name, poll: (held: string[] = []) => store.pollNodeJob(token, session_id, 0, undefined, held), token, session_id };
}
const task = (store: any, over: object = {}) => store.createTask({ title: "work", estimate: "S", ac_ids: ["a"], spec_ref: `https://github.com/${repo}/issues/1`, ...over });
const status = async (store: any, id: string): Promise<FleetNode> => (await store.fleetStatus()).nodes.find((n: any) => n.id === id);
const workOn = (n: FleetNode, workspace: string) => n.work.find(w => w.workspace_id === workspace)!;

describe.each(backends)("fleet admin (%s)", (_name, open) => {
  it("pause blocks queued and pull-through leases, stays visible, and resume restores both", async () => {
    const store = await open();
    const node = await enroll(store);
    const t = await task(store);
    const script = await store.submitNodeTask({ target_node_id: node.id, node_spec: { version: 1, kind: "run-script", payload: {} } });

    const paused = await store.setNodeOperationalState(node.name, { state: "paused", actor: "alan", reason: "build freeze" });
    expect(paused).toMatchObject({ node_id: node.id, from: "running", operational_state: "paused" });
    expect(await node.poll()).toMatchObject({ empty: true });
    expect(await store.getJob(script.id)).toMatchObject({ status: "queued" });

    const n = await status(store, node.id);
    expect(n).toMatchObject({ operational_state: "paused", operational_reason: "build freeze", operational_actor: "alan", liveness: "online", drained: true });
    expect(n.capacity.free).toBe(0);
    expect(workOn(n, ws)).toMatchObject({ eligible: false, blockers: [{ code: "paused" }] });
    expect((await store.listNodes()).find((x: any) => x.id === node.id)).toMatchObject({ operational_state: "paused", liveness: "online" });
    // New submissions are refused, both aimed at the node and auto-routed.
    expect(await store.submitNodeTask({ target_node_id: node.id, node_spec: { version: 1, kind: "run-script", payload: {} } })).toMatchObject({ status_code: 409 });
    expect(await store.submitNodeTask({ node_spec: { version: 1, kind: "run-script", workspace_id: ws, payload: {} } })).toMatchObject({ status_code: 404 });

    await store.setNodeOperationalState(node.id, { state: "running", actor: "alan" });
    expect(workOn(await status(store, node.id), ws)).toMatchObject({ eligible: true, harnesses: ["claude"], ready_tasks: { count: 1, by_estimate: { S: 1 }, sample: [t.id] } });
    const first = await node.poll();
    expect(first.id).toBe(script.id);
    expect((await node.poll([first.id])).task_id).toBe(t.id);
  });

  it("drain leases nothing new while the active job is redelivered, renewed and finished", async () => {
    const store = await open();
    const node = await enroll(store);
    const t = await task(store);
    const job = await node.poll();
    expect(job.task_id).toBe(t.id);
    const next = await task(store);

    expect(await store.setNodeOperationalState(node.id, { state: "draining", actor: "alan", reason: "patching" })).toMatchObject({ active_jobs: 1 });
    expect(await node.poll([job.id])).toMatchObject({ empty: true });
    expect((await node.poll()).id).toBe(job.id);
    expect((await store.renewNodeJob(node.token, node.session_id, job.id, job.lease_token)).error).toBeUndefined();
    const busy = await status(store, node.id);
    expect(busy).toMatchObject({ operational_state: "draining", drained: false });
    expect(busy.active_jobs).toMatchObject([{ id: job.id, task_id: t.id, status: "running" }]);

    expect(await store.finishNodeJob(node.token, node.session_id, job.id, job.lease_token, "done", "UW-RESULT ok")).toMatchObject({ status: "done" });
    expect(await node.poll()).toMatchObject({ empty: true });
    expect(await status(store, node.id)).toMatchObject({ drained: true, active_jobs: [] });
    expect((await store.getTask(next.id)).status).toBe("open");
  });

  it("audits every transition with actor and reason, and refuses bad ones", async () => {
    const store = await open();
    const node = await enroll(store);
    const set = (state: string, extra: object = {}) => store.setNodeOperationalState(node.id, { state, actor: "alan", ...extra });
    expect(await set("paused")).toMatchObject({ status_code: 400, error: expect.stringMatching(/reason required/) });
    await set("paused", { reason: "r1" });
    expect(await set("paused", { reason: "again" })).toMatchObject({ unchanged: true, reason: "r1" });
    await set("draining", { reason: "r2" });
    await set("running", { reason: "r3" });
    expect(await store.setNodeOperationalState("no-such-node", { state: "running", actor: "alan" })).toMatchObject({ status_code: 404 });

    const audit = (await store.auditLog(1000)).filter((e: any) => e.entity_id === node.id && ["paused", "drain_started", "resumed"].includes(e.action));
    const seen = audit.map((e: any) => ({ action: e.action, actor: e.actor, data: typeof e.data === "string" ? JSON.parse(e.data) : e.data }))
      .sort((a: any, b: any) => a.data.reason.localeCompare(b.data.reason));
    expect(seen).toEqual([
      { action: "paused", actor: "alan", data: { from: "running", to: "paused", reason: "r1", active_jobs: [] } },
      { action: "drain_started", actor: "alan", data: { from: "paused", to: "draining", reason: "r2", active_jobs: [] } },
      { action: "resumed", actor: "alan", data: { from: "draining", to: "running", reason: "r3", active_jobs: [] } },
    ]);

    const twin = await enroll(store, { name: node.name });
    expect(await store.setNodeOperationalState(node.name, { state: "paused", actor: "a", reason: "r" })).toMatchObject({ status_code: 409 });
    await store.revokeNode(twin.id, "admin");
    expect(await store.setNodeOperationalState(twin.id, { state: "paused", actor: "a", reason: "r" })).toMatchObject({ status_code: 404 });
  });

  it("tells missing workspace, missing auth, exhausted quota and eligible work apart", async () => {
    const store = await open();
    const resets_at = new Date(Date.now() + 3_600_000).toISOString();
    const dell = await enroll(store);
    expect(workOn(await status(store, dell.id), ws).eligible).toBe(true);
    expect(workOn(await status(store, dell.id), "aura").blockers).toEqual([
      { code: "missing_workspace", detail: "workspace aura is not configured on the host and not approved in the node policy" }]);

    const cloneMissing = await enroll(store, { attested: [] });
    expect(await status(store, cloneMissing.id)).toMatchObject({ workspaces: { missing: [ws] } });
    expect(workOn(await status(store, cloneMissing.id), ws).blockers.map(b => b.code)).toEqual(["missing_workspace"]);

    const mixed = await enroll(store, { harnesses: [
      { id: "claude", installed: true, auth_status: "missing" },
      { id: "codex", installed: true, auth_status: "ready", quota: { state: "exhausted", resets_at } },
      { id: "grok", installed: false }] });
    expect(workOn(await status(store, mixed.id), ws).blockers.map(b => [b.code, b.harness, b.resets_at])).toEqual([
      ["missing_harness_auth", "claude", undefined], ["quota_exhausted", "codex", resets_at], ["missing_harness", "grok", undefined]]);
    const bare = await enroll(store, { harnesses: [] });
    expect(workOn(await status(store, bare.id), ws).blockers.map(b => b.code)).toEqual(["missing_harness"]);

    const text = formatFleetStatus(await store.fleetStatus());
    expect(text).toContain(`can work on ${ws} (${repo}): claude`);
    expect(text).toContain("claude: auth_status is missing");
  });

  it("mailbox dispatch skips agents on a paused node", async () => {
    const store = await open();
    const node = await enroll(store);
    const agent = `claude@${node.name}`;
    const held = await task(store);
    const other = await task(store);
    await store.claimTask(held.id, agent);
    await store.setNodeOperationalState(node.id, { state: "paused", actor: "alan", reason: "freeze" });
    const released = await store.releaseTask(held.id, agent);
    expect(released.dispatched).toBeUndefined();
    expect((await store.getTask(other.id)).status).toBe("open");
    // Control: the same release hands out work once the node is back.
    await store.setNodeOperationalState(node.id, { state: "running", actor: "alan" });
    await store.claimTask(held.id, agent);
    expect((await store.releaseTask(held.id, agent)).dispatched?.agent_id).toBe(agent);
  });

  it("dashboard shows state and gates the controls on admin", async () => {
    const store = await open();
    const node = await enroll(store);
    const url = (p: string) => new URL(`http://plane.test${p}`);
    const post = (op: string, body: Record<string, string>, ctx: object) =>
      handleDashboardRequest(store, "POST", url(`/fleet/nodes/${node.id}/${op}`), new URLSearchParams(body), "tok", undefined, ctx);
    expect(await post("pause", { reason: "x" }, { adminConfigured: false })).toMatchObject({ status: 503 });
    expect((await status(store, node.id)).operational_state).toBe("running");
    expect(await post("pause", {}, { adminConfigured: true })).toMatchObject({ status: 400 });
    expect(await post("pause", { reason: "<b>freeze</b>" }, { adminConfigured: true })).toEqual({ redirect: "/fleet" });

    const page = async (path: string, ctx: object) => (await handleDashboardRequest(store, "GET", url(path), new URLSearchParams(), "tok", undefined, ctx)).html!;
    const html = await page("/fleet", { adminConfigured: true });
    expect(html).toContain(`data-node-id="${node.id}" data-operational-state="paused"`);
    expect(html).toContain("&lt;b&gt;freeze&lt;/b&gt;");
    expect(html).not.toContain("<b>freeze</b>");
    expect(html).toContain(`/fleet/nodes/${node.id}/resume`);
    expect(await page("/fleet", { adminConfigured: false })).not.toContain(`/fleet/nodes/${node.id}/resume`);
    expect(await page("/board", {})).toContain("&lt;b&gt;freeze&lt;/b&gt;");
  });
});

it("starvation monitor does not count a paused node as capable", async () => {
  const store = await backends[0][1]();
  const node = await enroll(store);
  await node.poll();
  expect((await snapshotFleet(store, 6)).snapshot).toMatchObject({ nodes_approved: 1, nodes_capable: 1 });
  await store.setNodeOperationalState(node.id, { state: "paused", actor: "a", reason: "r" });
  expect((await snapshotFleet(store, 6)).snapshot).toMatchObject({ nodes_approved: 1, nodes_capable: 0 });
});

it("agents without a parked host, or sharing a name with a live node, stay dispatchable", () => {
  const parked = outOfRotationAgent([
    { name: "dell", state: "approved", operational_state: "paused" },
    { name: "yoga", state: "approved", operational_state: "paused" }, { name: "yoga", state: "approved", operational_state: "running" }]);
  expect(["claude@dell", "claude@yoga", "dell", "human"].map(parked)).toEqual([true, false, false, false]);
});

it("migrates a v16 database: existing nodes keep running", () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-755-mig-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "s.db");
  new SqliteStore(path).close();
  const raw = new Database(path);
  for (const c of ["operational_state", "operational_reason", "operational_actor", "operational_at"]) raw.exec(`ALTER TABLE nodes DROP COLUMN ${c}`);
  raw.exec("INSERT INTO nodes(id,name,state,policy_json,created_at) VALUES ('node-old','old','approved','{}','2026-01-01T00:00:00Z'); PRAGMA user_version = 16;");
  raw.close();
  const store: any = new SqliteStore(path);
  try { expect(store.listNodes()[0]).toMatchObject({ id: "node-old", operational_state: "running" }); } finally { store.close(); }
});
