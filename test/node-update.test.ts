/** gh-279: control-plane-triggered node self-update (interface/stub seam).
 *  OSS ships the job kind, gates, receipt/audit path and the receipt-then-
 *  restart mechanism — never an updater. Tests inject a fake applyUpdate the
 *  same way underwright-pro will inject the real one. */
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { saveNodeCredential } from "../src/node-client.js";
import { runNode } from "../src/node-run.js";
import { serveHttp } from "../src/server.js";
import { BUILD_INFO } from "../src/build-info.js";
import { createExecutorRegistry, planTask, PolicyError } from "../src/node-executors.js";
import { nodePolicySchema, nodeSpecAllowed } from "../src/node-protocol.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const caps = (store: any, id: string) =>
  JSON.parse(store.nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [id])[0]?.capabilities_json ?? "{}");
const capsVersion = (store: any, id: string) =>
  store.nodeQuery("SELECT capabilities_version FROM nodes WHERE id=?", [id])[0]?.capabilities_version ?? 0;
const job = (store: any, id: string) => store.nodeQuery("SELECT status,result,result_metadata FROM jobs WHERE id=?", [id])[0];
const auditText = (store: any) => JSON.stringify(store.auditLog(200));

async function harness() {
  const dir = tmp("uw-update-");
  const ws = tmp("uw-update-ws-");
  const path = join(dir, "store.db");
  const store: any = new SqliteStore(path);
  cleanup.push(() => store.close());
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "desktop", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: ["ws"] }, "admin");
  const node = await store.exchangeNodeEnrollment(e.id, secret);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const config = { workspaces: { ws } };
  return { store, dir, ws, node, config };
}

it("update job: receipt + restart + re-attestation close the loop (ac1)", async () => {
  const { store, dir, node, config } = await harness();
  await store.setNodePolicy(node.node_id, { allowed_task_types: ["run-script"], workspace_ids: ["ws"], allow_remote_update: true }, "admin");
  const applied: any[] = [];
  const applyUpdate = async (plan: any) => {
    applied.push(plan);
    return {
      status: "done" as const,
      result: `updated to ${plan.version}`,
      metadata: { update_applied: true, previous_version: BUILD_INFO.version, target_version: plan.version, target_build_time: "2030-01-01T00:00:00.000Z" },
    };
  };
  const running = runNode({ dir, heartbeatMs: 50, capabilitiesMs: 600_000, renewMs: 50, config, applyUpdate });
  cleanup.push(async () => running.catch(() => undefined));
  await vi.waitFor(() => expect(caps(store, node.node_id).features).toContain("update"), { timeout: 10_000 });

  const spec = { version: 1 as const, kind: "update" as const, payload: { version: "9.9.9-test" } };
  const submitted = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec, agent_id: "admin" });
  expect(submitted).toMatchObject({ status: "queued" });
  await vi.waitFor(() => expect(job(store, submitted.id).status).toBe("done"), { timeout: 10_000 });

  // The injected updater saw the validated plan; the receipt carries its report.
  expect(applied).toEqual([{ version: "9.9.9-test" }]);
  const meta = JSON.parse(job(store, submitted.id).result_metadata);
  expect(meta).toMatchObject({ update_applied: true, previous_version: BUILD_INFO.version, target_version: "9.9.9-test", target_build_time: "2030-01-01T00:00:00.000Z" });

  // Receipt uploaded first, then the daemon stops for a supervised restart.
  await expect(running).resolves.toBe("restart");
  const text = auditText(store);
  for (const action of ["update_submitted", "update_applied"]) expect(text).toContain(action);
  expect(text).toContain("9.9.9-test");

  // The "restarted" daemon re-attests — in production the new process reads the
  // new dist's build stamp; here it proves the attestation path carries
  // daemon_version + build_time for the control plane to verify.
  const versionBefore = capsVersion(store, node.node_id);
  const shutdown = new AbortController();
  const second = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 40, renewMs: 50, config, applyUpdate });
  cleanup.push(async () => { shutdown.abort(); await second.catch(() => undefined); });
  await vi.waitFor(() => expect(capsVersion(store, node.node_id)).toBeGreaterThan(versionBefore), { timeout: 10_000 });
  const attested = caps(store, node.node_id);
  expect(attested).toMatchObject({ daemon_version: BUILD_INFO.version, build_time: BUILD_INFO.build_time });
  expect(attested.features).toContain("update");
  expect(store.listNodes()[0]).toMatchObject({ daemon_version: BUILD_INFO.version, build_time: BUILD_INFO.build_time });
});

it("no version targets latest; all gates enforced (ac2)", async () => {
  const { store, dir, node, config } = await harness();
  const spec = { version: 1 as const, kind: "update" as const, payload: {} };
  // Gate 1: node policy has not opted in.
  expect(await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec, agent_id: "admin" })).toMatchObject({ status_code: 403 });
  // Gate 2: admin scope only.
  expect(await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec, agent_id: "claude@desktop" })).toMatchObject({ error: "update requires admin scope", status_code: 403 });
  // Gate 3: never auto-routed — an explicit target is required.
  expect(await store.submitNodeTask({ node_spec: spec, agent_id: "admin" })).toMatchObject({ status_code: 400 });
  // Gate 4: schema-invalid targets are refused at submit with the zod issues.
  for (const version of ["../../etc", "0.1.3; rm -rf /", "https://evil.example/x.tgz", "a b"]) {
    const bad = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { ...spec, payload: { version } }, agent_id: "admin" });
    expect(bad).toMatchObject({ status_code: 400, error: "invalid update spec" });
  }
  await store.setNodePolicy(node.node_id, { allowed_task_types: ["run-script"], workspace_ids: ["ws"], allow_remote_update: true }, "admin");

  const applied: any[] = [];
  const running = runNode({
    dir, heartbeatMs: 50, capabilitiesMs: 600_000, renewMs: 50, config,
    applyUpdate: async (plan: any) => { applied.push(plan); return { status: "done" as const, result: "updated", metadata: { update_applied: true } }; },
  });
  cleanup.push(async () => running.catch(() => undefined));
  await vi.waitFor(() => expect(caps(store, node.node_id).features).toContain("update"), { timeout: 10_000 });
  const submitted = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec, agent_id: "admin" });
  await vi.waitFor(() => expect(job(store, submitted.id).status).toBe("done"), { timeout: 10_000 });
  expect(applied).toEqual([{ version: null }]);
  const submittedAudit = store.auditLog(200).find((e: any) => JSON.stringify(e).includes("update_submitted"));
  expect(JSON.parse(submittedAudit.data)).toMatchObject({ target: "latest" });
});

it("failed update reports failure and the node keeps running its dist (ac3)", async () => {
  const { store, dir, ws, node, config } = await harness();
  await store.setNodePolicy(node.node_id, { allowed_task_types: ["run-script"], workspace_ids: ["ws"], allow_remote_update: true }, "admin");
  let settled = false;
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 40, renewMs: 50,
    config: { ...config, scripts: { alive: { executable: "echo", args: ["still-here"] } } },
    applyUpdate: async () => ({ status: "failed" as const, result: "npm install failed: EACCES", metadata: { update_applied: false } }),
  }).finally(() => { settled = true; });
  cleanup.push(async () => { shutdown.abort(); await running.catch(() => undefined); });
  await vi.waitFor(() => expect(caps(store, node.node_id).features).toContain("update"), { timeout: 10_000 });

  const submitted = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "update", payload: { version: "9.9.9-test" } }, agent_id: "admin" });
  await vi.waitFor(() => expect(job(store, submitted.id).status).toBe("failed"), { timeout: 10_000 });
  expect(job(store, submitted.id).result).toContain("EACCES");
  expect(JSON.parse(job(store, submitted.id).result_metadata)).toMatchObject({ update_applied: false });
  expect(auditText(store)).toContain("update_failed");

  // No brick: the daemon is still polling and executes ordinary work.
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(settled).toBe(false);
  const run = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "alive" } } });
  await vi.waitFor(() => expect(job(store, run.id)).toMatchObject({ status: "done" }), { timeout: 10_000 });
  expect(job(store, run.id).result).toContain("still-here");
});

it("a daemon without an injected updater neither attests nor applies (ac4)", async () => {
  const { store, dir, node, config } = await harness();
  await store.setNodePolicy(node.node_id, { allowed_task_types: ["run-script"], workspace_ids: ["ws"], allow_remote_update: true }, "admin");
  const shutdown = new AbortController();
  const running = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 40, renewMs: 50, config });
  cleanup.push(async () => { shutdown.abort(); await running.catch(() => undefined); });
  await vi.waitFor(() => expect(capsVersion(store, node.node_id)).toBeGreaterThan(0), { timeout: 10_000 });
  expect(caps(store, node.node_id).features ?? []).not.toContain("update");
  // The control plane refuses to queue the job — the node cannot apply it.
  const spec = { version: 1 as const, kind: "update" as const, payload: {} };
  expect(await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec, agent_id: "admin" })).toMatchObject({ status_code: 403, error: "operation not permitted" });
});

it("registry: invalid spec fails with issues; update is never spawned (ac4)", async () => {
  const policy = { allowed_task_types: [], workspace_ids: [] };
  const applyUpdate = vi.fn(async () => ({ status: "done" as const, result: "applied" }));
  const registry = createExecutorRegistry(policy, { workspaces: {}, applyUpdate });
  const res = await registry.execute({ id: "j", type: "update", params: { version: "x y", extra: 1 } });
  expect(res.status).toBe("failed");
  expect(res.result).toContain("update spec rejected");
  expect((res.metadata as any).issues.length).toBeGreaterThan(0);
  expect(applyUpdate).not.toHaveBeenCalled();
  // A runner without the hook refuses instead of doing anything.
  const bare = createExecutorRegistry(policy, { workspaces: {} });
  expect((await bare.execute({ id: "j", type: "update", params: {} })).result).toContain("cannot apply update");
  expect(() => planTask({ id: "j", type: "update", params: {} }, { allowed_task_types: ["update"], workspace_ids: [] }, { workspaces: {} })).toThrow(PolicyError);
  expect((await registry.execute({ id: "j", type: "update", params: { version: "0.1.3-rc.1" } })).status).toBe("done");
});

it("policy: allow_remote_update defaults false and gates update routing", () => {
  expect(nodePolicySchema.parse({ allowed_task_types: [], workspace_ids: [] }).allow_remote_update).toBe(false);
  const spec = { kind: "update", payload: {} };
  const withFeature = JSON.stringify({ features: ["update"] });
  expect(nodeSpecAllowed({ allowed_task_types: ["update"], workspace_ids: [] }, spec, withFeature)).toBe(false);
  expect(nodeSpecAllowed({ allowed_task_types: [], workspace_ids: [], allow_remote_update: true }, spec, "{}")).toBe(false);
  expect(nodeSpecAllowed({ allowed_task_types: [], workspace_ids: [], allow_remote_update: true }, spec, withFeature)).toBe(true);
});
