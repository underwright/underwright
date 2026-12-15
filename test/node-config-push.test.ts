/** gh-151: control plane → node-executors.json push (configure-node). */
import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { saveNodeCredential } from "../src/node-client.js";
import { boundMetadata, runNode } from "../src/node-run.js";
import { serveHttp } from "../src/server.js";
import { applyNodeConfig } from "../src/node-config.js";
import { configHash, createExecutorRegistry, executorConfigSchema, planTask, PolicyError } from "../src/node-executors.js";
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
const job = (store: any, id: string) => store.nodeQuery("SELECT status,result,result_metadata FROM jobs WHERE id=?", [id])[0];

async function harness() {
  const dir = tmp("uw-cfg-push-");
  const ws = tmp("uw-cfg-ws-");
  const path = join(dir, "store.db");
  const store: any = new SqliteStore(path);
  cleanup.push(() => store.close());
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "yoga", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  // Approved like the live `yoga` incident: opted out of remote config.
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: ["ws"] }, "admin");
  const node = await store.exchangeNodeEnrollment(e.id, secret);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const configPath = join(dir, "node-executors.json");
  const initial = { workspaces: { ws } };
  writeFileSync(configPath, JSON.stringify(initial, null, 2) + "\n");
  return { store, dir, ws, node, configPath, initial };
}

it("push config → node attests new supported_operation_kinds/harnesses and runs them without a restart", async () => {
  const { store, dir, ws, node, configPath, initial } = await harness();
  const shutdown = new AbortController();
  // capabilitiesMs is far beyond the test: only the push-triggered re-attest
  // can make the new capabilities visible.
  const running = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 600_000, renewMs: 50, config: initial, configPath });
  cleanup.push(async () => { shutdown.abort(); await running.catch(() => undefined); });
  await vi.waitFor(() => expect(caps(store, node.node_id).features).toContain("configure-node"), { timeout: 10_000 });
  expect(caps(store, node.node_id).supported_operation_kinds).toEqual([]);
  const firstVersion = store.nodeQuery("SELECT capabilities_version FROM nodes WHERE id=?", [node.node_id])[0].capabilities_version;

  const config = {
    workspaces: { ws },
    scripts: { smoke: { executable: "echo", args: ["node-ok"] } },
    harnesses: { codex: { executable: "true" } },
    inventory: { harnesses: [{ id: "codex", installed: true, auth_status: "ready", quota: { state: "unknown" } }] },
  };
  const spec = { version: 1 as const, kind: "configure-node" as const, payload: { config } };

  // Gate 1: node policy has not opted in.
  expect(await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec, agent_id: "admin" })).toMatchObject({ status_code: 403 });
  expect(await store.setNodePolicy(node.node_id, { allowed_task_types: ["run-script"], workspace_ids: ["ws"], allow_remote_config: true }, "admin"))
    .toMatchObject({ policy: { allow_remote_config: true } });
  // Gate 2: admin scope only; Gate 3: never auto-routed.
  expect(await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec, agent_id: "claude@yoga" })).toMatchObject({ error: "configure-node requires admin scope", status_code: 403 });
  expect(await store.submitNodeTask({ node_spec: spec, agent_id: "admin" })).toMatchObject({ status_code: 400 });
  // Gate 4: schema-invalid config is refused at submit with the zod issues.
  const bad = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { ...spec, payload: { config: { workspaces: { ws: "relative/path" }, scripts: { x: { executable: "" } } } } } });
  expect(bad).toMatchObject({ status_code: 400, error: "invalid configure-node config" });
  expect(bad.issues.map((i: any) => i.path)).toEqual(expect.arrayContaining(["config.workspaces.ws", "config.scripts.x.executable"]));

  const submitted = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: spec, agent_id: "admin" });
  expect(submitted).toMatchObject({ status: "queued" });
  await vi.waitFor(() => expect(job(store, submitted.id).status).toBe("done"), { timeout: 10_000 });

  const receipt = JSON.parse(job(store, submitted.id).result_metadata);
  const onDisk = JSON.parse(readFileSync(configPath, "utf8"));
  expect(receipt).toMatchObject({
    config_applied: true, config_hash: configHash(onDisk), pushed_hash: configHash(config),
    previous_hash: configHash(initial), backup_path: `${configPath}.bak`, restart_required: [],
    attestation: { status: 200, supported_operation_kinds: ["run-script", "launch-agent"], harnesses: [{ id: "codex", installed: true, auth_status: "ready" }] },
  });
  expect(receipt.attestation.version).toBeGreaterThan(firstVersion);
  // Atomic write with backup: new file in place, old one preserved, no tmp left.
  expect(onDisk.scripts.smoke).toEqual({ executable: "echo", args: ["node-ok"] });
  expect(JSON.parse(readFileSync(`${configPath}.bak`, "utf8"))).toEqual(initial);
  expect(readdirSync(dir).filter(f => f.includes(".tmp-"))).toEqual([]);

  // The control plane sees the new capabilities — same daemon, no restart.
  const attested = caps(store, node.node_id);
  expect(attested.supported_operation_kinds).toEqual(["run-script", "launch-agent"]);
  expect(attested.harnesses.map((h: any) => h.id)).toEqual(["codex"]);

  // Hot-reloaded: a script that only exists in the pushed config now runs.
  const run = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "smoke" } } });
  await vi.waitFor(() => expect(job(store, run.id)).toMatchObject({ status: "done" }), { timeout: 10_000 });
  expect(job(store, run.id).result).toContain("node-ok");

  // Audit trail: policy flip, denial, submit and apply with version refs.
  const audit = store.auditLog(200).filter((e: any) => e.entity === "node" || e.entity_type === "node" || JSON.stringify(e).includes("config_push"));
  const text = JSON.stringify(audit);
  for (const action of ["policy_updated", "config_push_denied", "config_push_submitted", "config_push_applied"]) expect(text).toContain(action);
  expect(text).toContain(configHash(config));
  expect(text).toContain(configHash(onDisk));
});

it("host validation failure returns a failed receipt with issues and never writes", async () => {
  const { store, dir, ws, node, configPath, initial } = await harness();
  await store.setNodePolicy(node.node_id, { allowed_task_types: ["run-script"], workspace_ids: ["ws"], allow_remote_config: true }, "admin");
  const shutdown = new AbortController();
  const running = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 600_000, renewMs: 50, config: initial, configPath });
  cleanup.push(async () => { shutdown.abort(); await running.catch(() => undefined); });
  await vi.waitFor(() => expect(caps(store, node.node_id).features).toContain("configure-node"), { timeout: 10_000 });
  const before = readFileSync(configPath, "utf8");
  // Schema-valid (absolute paths) but wrong for this host.
  const config = { workspaces: { ws, gone: join(ws, "does-not-exist") }, scripts: { x: { executable: "/nonexistent/uw-binary" } } };
  const submitted = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "configure-node", payload: { config } } });
  expect(submitted).toMatchObject({ status: "queued" });
  await vi.waitFor(() => expect(job(store, submitted.id).status).toBe("failed"), { timeout: 10_000 });
  const row = job(store, submitted.id);
  expect(row.result).toContain("config rejected on host");
  const meta = JSON.parse(row.result_metadata);
  expect(meta).toMatchObject({ config_applied: false, pushed_hash: configHash(config) });
  expect(meta.issues.map((i: any) => i.section)).toEqual(expect.arrayContaining(["workspaces", "scripts"]));
  expect(readFileSync(configPath, "utf8")).toBe(before);
  expect(existsSync(`${configPath}.bak`)).toBe(false);
  expect(readdirSync(dir).filter(f => f.includes(".tmp-"))).toEqual([]);
  expect(caps(store, node.node_id).supported_operation_kinds).toEqual([]);
  expect(JSON.stringify(store.auditLog(200))).toContain("config_push_failed");
});

it("registry: schema-invalid push fails with zod issues; configure-node is never spawned", async () => {
  const policy = { allowed_task_types: [], workspace_ids: [] };
  const applyConfig = vi.fn(async () => ({ status: "done" as const, result: "applied" }));
  const registry = createExecutorRegistry(policy, { workspaces: {}, applyConfig });
  const res = await registry.execute({ id: "j", type: "configure-node", params: { config: { workspaces: {}, bogus: 1 } } });
  expect(res.status).toBe("failed");
  expect(res.result).toContain("config rejected");
  expect((res.metadata as any).issues.length).toBeGreaterThan(0);
  expect(applyConfig).not.toHaveBeenCalled();
  // A runner without an apply hook refuses instead of doing anything.
  const bare = createExecutorRegistry(policy, { workspaces: {} });
  expect((await bare.execute({ id: "j", type: "configure-node", params: { config: { workspaces: { a: "/tmp" } } } })).result).toContain("cannot apply");
  expect(() => planTask({ id: "j", type: "configure-node", params: {} }, { allowed_task_types: ["configure-node"], workspace_ids: [] }, { workspaces: {} })).toThrow(PolicyError);
  expect((await registry.execute({ id: "j", type: "configure-node", params: { config: { workspaces: { a: "/tmp" } } } })).status).toBe("done");
});

it("policy: allow_remote_config defaults false and gates configure-node routing", () => {
  expect(nodePolicySchema.parse({ allowed_task_types: [], workspace_ids: [] }).allow_remote_config).toBe(false);
  const spec = { kind: "configure-node", payload: {} };
  const withFeature = JSON.stringify({ features: ["configure-node"] });
  expect(nodeSpecAllowed({ allowed_task_types: ["configure-node"], workspace_ids: [] }, spec, withFeature)).toBe(false);
  expect(nodeSpecAllowed({ allowed_task_types: [], workspace_ids: [], allow_remote_config: true }, spec, "{}")).toBe(false);
  expect(nodeSpecAllowed({ allowed_task_types: [], workspace_ids: [], allow_remote_config: true }, spec, withFeature)).toBe(true);
  expect(executorConfigSchema.safeParse({ workspaces: { a: "/x" }, onSpawn: "x" }).success).toBe(false);
});

it("executorConfigSchema accepts object-form workspaces with base_branch (gh-679)", () => {
  const ok = executorConfigSchema.safeParse({ workspaces: { aura: { path: "/x/aura", base_branch: "develop" }, uw: "/x/uw" } });
  expect(ok.success).toBe(true);
  expect(executorConfigSchema.safeParse({ workspaces: { a: { path: "rel/x" } } }).success).toBe(false);
  expect(executorConfigSchema.safeParse({ workspaces: { a: { path: "/x", bogus: 1 } } }).success).toBe(false);
  // planTask resolves the object entry to its path for the worktree root
  const ws = tmp("uw-wsentry-");
  const plan = planTask(
    { id: "j", type: "launch-agent", params: { workspace_id: "aura", harness: "h", prompt: "p" } },
    { allowed_task_types: ["launch-agent"], workspace_ids: ["aura"] },
    { workspaces: { aura: { path: ws, base_branch: "develop" } }, harnesses: { h: { executable: "echo" } } },
  );
  expect(plan.cwd).toContain(`${ws}/.uw/wt/`);
});

it("applyNodeConfig keeps a .bak and boundMetadata keeps receipts under the protocol cap", () => {
  const dir = tmp("uw-apply-");
  const path = join(dir, "cfg.json");
  const first = applyNodeConfig(path, { workspaces: { d: dir } });
  expect(first).toMatchObject({ ok: true, previous_hash: null, backup_path: null });
  const second = applyNodeConfig(path, { workspaces: { d: dir }, scripts: { e: { executable: "echo" } } });
  expect(second).toMatchObject({ ok: true, previous_hash: first.config_hash, backup_path: `${path}.bak` });
  const big = { config_hash: "h", issues: Array.from({ length: 50 }, (_v, i) => ({ path: `p${i}`, message: "m".repeat(200) })) };
  const bounded = boundMetadata(big)!;
  expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(4000);
  expect(bounded).toMatchObject({ config_hash: "h", truncated: true });
});

it("gh-327: a push can neither carry hooks nor drop the operator's local hooks", () => {
  const dir = tmp("uw-apply-hooks-");
  const path = join(dir, "cfg.json");
  const hooks = { pre_exec: [{ id: "ctx", executable: process.execPath, args: ["-e", ""] }] };
  writeFileSync(path, JSON.stringify({ workspaces: { d: dir }, hooks }, null, 2) + "\n");
  // The wire schema is strict: a pushed doc naming hooks is refused outright.
  expect(executorConfigSchema.safeParse({ workspaces: { d: dir }, hooks }).success).toBe(false);
  const applied = applyNodeConfig(path, { workspaces: { d: dir }, scripts: { e: { executable: "echo" } } });
  expect(applied.ok).toBe(true);
  expect(applied.config!.hooks).toEqual(hooks);
  expect(JSON.parse(readFileSync(path, "utf8")).hooks).toEqual(hooks);
});
