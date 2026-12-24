/** gh-279 pinned-build board: the control plane pins one desired daemon build;
 *  nodes consume the pin on heartbeat, verify the artifact before swap, and
 *  publish their convergence state back. The updater stays injected (Pro in
 *  production) — these tests inject a fake applier that fetches the artifact
 *  and uses the OSS verifier (verifyPinnedArtifact) before "swapping", the
 *  same way the real applier must. */
import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { saveNodeCredential } from "../src/node-client.js";
import { runNode } from "../src/node-run.js";
import { serveHttp } from "../src/server.js";
import { verifyPinnedArtifact } from "../src/node-executors.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const hmac = (key: string, b: Buffer | string) => `hmac-sha256:${createHmac("sha256", key).update(b).digest("hex")}`;
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const caps = (store: any, id: string) =>
  JSON.parse(store.nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [id])[0]?.capabilities_json ?? "{}");
const jobRow = (store: any, id: string) => store.nodeQuery("SELECT status,result FROM jobs WHERE id=?", [id])[0];
const auditText = (store: any) => JSON.stringify(store.auditLog(200));

async function artifactServer(bytes: Buffer): Promise<string> {
  const http = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes); });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  return `http://127.0.0.1:${(http.address() as any).port}/underwright.tgz`;
}

async function harness() {
  const dir = tmp("uw-pin-");
  const ws = tmp("uw-pin-ws-");
  const path = join(dir, "store.db");
  const store: any = new SqliteStore(path);
  cleanup.push(() => store.close());
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${(http.address() as any).port}`;
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "desktop", device_secret_hash: sha256(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: ["ws"] }, "admin");
  const node = await store.exchangeNodeEnrollment(e.id, secret);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  await store.setNodePolicy(node.node_id, { allowed_task_types: ["run-script"], workspace_ids: ["ws"], allow_remote_update: true }, "admin");
  const config = { workspaces: { ws }, scripts: { alive: { executable: "echo", args: ["still-here"] } } };
  return { store, dir, ws, node, path, config };
}

/** A fake applier that behaves like the real one must: fetch, verify, swap. */
function verifyingApplier(key: string | undefined, applied: any[]) {
  return async (plan: any) => {
    applied.push(plan);
    if (!plan.artifact_url) return { status: "failed" as const, result: "no artifact_url in plan", metadata: { update_applied: false } };
    const bytes = Buffer.from(await (await fetch(plan.artifact_url)).arrayBuffer());
    const verdict = verifyPinnedArtifact(bytes, plan, key);
    if (!verdict.ok) return { status: "failed" as const, result: `artifact rejected: ${verdict.reason}`, metadata: { update_applied: false } };
    return { status: "done" as const, result: `updated to ${plan.version}`, metadata: { update_applied: true, target_version: plan.version } };
  };
}

it("verifyPinnedArtifact: checksum and signature verdicts fail closed", () => {
  const bytes = Buffer.from("dist-bytes");
  const good = { artifact_sha256: sha256(bytes), artifact_signature: hmac("k1", bytes) };
  expect(verifyPinnedArtifact(bytes, good, "k1")).toMatchObject({ ok: true });
  expect(verifyPinnedArtifact(bytes, { ...good, artifact_sha256: sha256("other") }, "k1").ok).toBe(false);
  expect(verifyPinnedArtifact(bytes, { ...good, artifact_signature: hmac("k2", bytes) }, "k1").ok).toBe(false);
  // A signature we cannot check (no key configured) is a refusal, not a pass.
  expect(verifyPinnedArtifact(bytes, good, undefined).ok).toBe(false);
  // Checksum-only pins verify without a signing key.
  expect(verifyPinnedArtifact(bytes, { artifact_sha256: sha256(bytes) }, undefined)).toMatchObject({ ok: true });
});

it("set-pin persists with audit evidence and survives reopen (negative: bad targets refused)", async () => {
  const { store, path } = await harness();
  expect(store.getPinnedBuild().pin).toBeNull();
  for (const version of ["https://evil.example/x.tgz", "../0.1.3", "0.1.3; rm -rf /", ""]) {
    expect(store.setPinnedBuild({ version, actor: "admin" })).toMatchObject({ status_code: 400 });
  }
  expect(store.setPinnedBuild({ version: "9.9.9-test", actor: "" })).toMatchObject({ status_code: 400 });
  const set = store.setPinnedBuild({ version: "9.9.9-test", actor: "admin", artifact_url: "http://127.0.0.1:1/x.tgz", artifact_sha256: sha256("x") });
  expect(set).toMatchObject({ version: "9.9.9-test", set_by: "admin", artifact_sha256: sha256("x") });
  const got = store.getPinnedBuild();
  expect(got.pin).toMatchObject({ version: "9.9.9-test", set_by: "admin" });
  expect(got.nodes).toHaveLength(1);
  // Enrolled but never attested: convergence cannot be claimed either way.
  expect(got.nodes[0].state).toBe("unknown");
  expect(auditText(store)).toContain("pin_set");
  expect(auditText(store)).toContain("9.9.9-test");
  store.close();
  const reopened: any = new SqliteStore(path);
  cleanup.push(() => reopened.close());
  expect(reopened.getPinnedBuild().pin).toMatchObject({ version: "9.9.9-test" });
});

it("node converges to a verified pin, restarts once, and does not re-apply after restart", async () => {
  const { store, dir, node, config } = await harness();
  const bytes = Buffer.from("fake-dist-9.9.9");
  const artifact_url = await artifactServer(bytes);
  const applied: any[] = [];
  const applyUpdate = verifyingApplier("fleet-key", applied);
  store.setPinnedBuild({ version: "9.9.9-test", actor: "admin", artifact_url, artifact_sha256: sha256(bytes), artifact_signature: hmac("fleet-key", bytes) });

  const running = runNode({ dir, heartbeatMs: 50, capabilitiesMs: 600_000, renewMs: 50, config, applyUpdate });
  cleanup.push(async () => running.catch(() => undefined));
  await expect(running).resolves.toBe("restart");
  expect(applied).toHaveLength(1);
  expect(applied[0]).toMatchObject({ version: "9.9.9-test", artifact_url });
  await vi.waitFor(() => expect(caps(store, node.node_id).pin_status).toMatchObject({ target: "9.9.9-test", phase: "applied" }), { timeout: 10_000 });
  expect(auditText(store)).toContain("pin_applied");

  // Restart recovery: the supervised daemon comes back on the same state dir.
  // BUILD_INFO in-test still reports the old version, so only the persisted
  // pin state prevents an apply loop — the node stays converged, no 2nd apply.
  const shutdown = new AbortController();
  const second = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 40, renewMs: 50, config, applyUpdate });
  cleanup.push(async () => { shutdown.abort(); await second.catch(() => undefined); });
  await new Promise(resolve => setTimeout(resolve, 600));
  expect(applied).toHaveLength(1);
  const rollup = store.getPinnedBuild();
  expect(rollup.nodes[0].pin_status).toMatchObject({ phase: "applied" });
});

it("checksum mismatch: no restart, old build keeps serving, failure is published", async () => {
  const { store, dir, node, config } = await harness();
  const bytes = Buffer.from("real-dist");
  const artifact_url = await artifactServer(bytes);
  const applied: any[] = [];
  const applyUpdate = verifyingApplier(undefined, applied);
  // Pin advertises the checksum of different bytes than the host serves.
  store.setPinnedBuild({ version: "9.9.9-test", actor: "admin", artifact_url, artifact_sha256: sha256("tampered") });

  let settled = false;
  const shutdown = new AbortController();
  const running = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 40, renewMs: 50, config, applyUpdate })
    .finally(() => { settled = true; });
  cleanup.push(async () => { shutdown.abort(); await running.catch(() => undefined); });
  await vi.waitFor(() => expect(caps(store, node.node_id).pin_status?.phase).toBe("failed"), { timeout: 10_000 });
  expect(caps(store, node.node_id).pin_status.reason).toContain("checksum");
  expect(auditText(store)).toContain("pin_failed");
  expect(store.getPinnedBuild().nodes[0].state).toBe("off-pin");

  await new Promise(resolve => setTimeout(resolve, 300));
  expect(settled).toBe(false);
  const run = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "alive" } } });
  await vi.waitFor(() => expect(jobRow(store, run.id).status).toBe("done"), { timeout: 10_000 });
  expect(jobRow(store, run.id).result).toContain("still-here");
});

it("bad signature: fail-closed even with a correct checksum", async () => {
  const { store, dir, node, config } = await harness();
  const bytes = Buffer.from("signed-dist");
  const artifact_url = await artifactServer(bytes);
  const applied: any[] = [];
  const applyUpdate = verifyingApplier("fleet-key", applied);
  store.setPinnedBuild({ version: "9.9.9-test", actor: "admin", artifact_url, artifact_sha256: sha256(bytes), artifact_signature: hmac("attacker-key", bytes) });

  const shutdown = new AbortController();
  const running = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 40, renewMs: 50, config, applyUpdate });
  cleanup.push(async () => { shutdown.abort(); await running.catch(() => undefined); });
  await vi.waitFor(() => expect(caps(store, node.node_id).pin_status?.phase).toBe("failed"), { timeout: 10_000 });
  expect(caps(store, node.node_id).pin_status.reason).toContain("signature");
  expect(store.getPinnedBuild().nodes[0].state).toBe("off-pin");
});
