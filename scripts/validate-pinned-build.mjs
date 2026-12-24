#!/usr/bin/env node
// gh-279 validator — pinned-build (desired-state) convergence against a live
// local plane.
//
// Boots a real HTTP control plane (scratch SQLite), enrolls one node, and
// runs a real daemon in-process with a fake injected updater — the documented
// underwright-pro seam. The fake behaves as the real applier must: fetch the
// artifact, verifyPinnedArtifact() it, swap only on a clean verdict.
//
// Positive: a verified pin (checksum + HMAC signature) converges — the node
//           publishes pin_status "applied", runNode resolves "restart"
//           exactly once, and the restarted daemon does NOT re-apply the
//           same pin (pin-state.json survives the restart). pin_set and
//           pin_applied land in the audit log.
// Negative: a pin whose checksum does not match the served bytes fails
//           closed — no restart, the node keeps serving run-script work,
//           pin_status "failed" is published, pin_failed is audited, and
//           getPinnedBuild reports the node off-pin. A URL-shaped version
//           is refused at set time.
//
// Requirements: Node 18+, `npm run build` first; run from the repo root.
// No network beyond 127.0.0.1; everything lives in temp dirs removed on exit.
//   Usage: node scripts/validate-pinned-build.mjs
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { SqliteStore } from "../dist/store.js";
import { saveNodeCredential } from "../dist/node-client.js";
import { runNode, verifyPinnedArtifact } from "../dist/node-run.js";
import { serveHttp } from "../dist/server.js";

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const hmac = (key, b) => `hmac-sha256:${createHmac("sha256", key).update(b).digest("hex")}`;
const cleanup = [];
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};
const tmp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 50)); }
  return fn();
};

async function artifactServer(bytes) {
  const http = createServer((_req, res) => res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes));
  await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  return `http://127.0.0.1:${http.address().port}/underwright.tgz`;
}

async function harness() {
  const dir = tmp("uw-pin-val-");
  const ws = tmp("uw-pin-val-ws-");
  const path = join(dir, "store.db");
  const store = new SqliteStore(path);
  cleanup.push(() => store.close());
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  cleanup.push(() => new Promise(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const url = `http://127.0.0.1:${http.address().port}`;
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "desktop", device_secret_hash: sha256(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: ["ws"] }, "admin");
  const node = await store.exchangeNodeEnrollment(e.id, secret);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  await store.setNodePolicy(node.node_id, { allowed_task_types: ["run-script"], workspace_ids: ["ws"], allow_remote_update: true }, "admin");
  const config = { workspaces: { ws }, scripts: { alive: { executable: "echo", args: ["still-here"] } } };
  return { store, dir, node, config };
}

const verifyingApplier = (key, applied) => async (plan) => {
  applied.push(plan);
  const bytes = Buffer.from(await (await fetch(plan.artifact_url)).arrayBuffer());
  const verdict = verifyPinnedArtifact(bytes, plan, key);
  if (!verdict.ok) return { status: "failed", result: `artifact rejected: ${verdict.reason}`, metadata: { update_applied: false } };
  return { status: "done", result: `updated to ${plan.version}`, metadata: { update_applied: true, target_version: plan.version } };
};
const pinStatus = (store, id) => store.getPinnedBuild().nodes.find(n => n.node_id === id)?.pin_status;

try {
  // ---- negative: bad pin refused at set time ------------------------------
  {
    const { store } = await harness();
    const bad = store.setPinnedBuild({ version: "https://evil.example/x.tgz", actor: "admin" });
    check("negative: URL-shaped version refused", bad.status_code === 400, JSON.stringify(bad));
  }

  // ---- positive: verified pin converges, one restart, no re-apply --------
  {
    const { store, dir, node, config } = await harness();
    const bytes = Buffer.from("fake-dist-9.9.9");
    const artifact_url = await artifactServer(bytes);
    const applied = [];
    const applyUpdate = verifyingApplier("fleet-key", applied);
    store.setPinnedBuild({ version: "9.9.9-test", actor: "admin", artifact_url, artifact_sha256: sha256(bytes), artifact_signature: hmac("fleet-key", bytes) });
    const running = runNode({ dir, heartbeatMs: 50, capabilitiesMs: 600000, renewMs: 50, config, applyUpdate });
    cleanup.push(async () => running.catch(() => undefined));
    check("positive: daemon exits for supervised restart", (await running) === "restart");
    check("positive: applier invoked exactly once with the pin plan", applied.length === 1 && applied[0].version === "9.9.9-test");
    check("positive: pin_status applied published", await until(() => pinStatus(store, node.node_id)?.phase === "applied"));
    const audit = JSON.stringify(store.auditLog(200));
    check("positive: pin_set + pin_applied audited", audit.includes("pin_set") && audit.includes("pin_applied"));

    const shutdown = new AbortController();
    const second = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 40, renewMs: 50, config, applyUpdate });
    cleanup.push(async () => { shutdown.abort(); await second.catch(() => undefined); });
    await new Promise(r => setTimeout(r, 600));
    check("positive: restarted daemon does not re-apply", applied.length === 1);
    shutdown.abort();
    await second.catch(() => undefined);
  }

  // ---- negative: checksum mismatch fails closed, node keeps serving -------
  {
    const { store, dir, node, config } = await harness();
    const bytes = Buffer.from("real-dist");
    const artifact_url = await artifactServer(bytes);
    const applied = [];
    const applyUpdate = verifyingApplier(undefined, applied);
    store.setPinnedBuild({ version: "9.9.9-test", actor: "admin", artifact_url, artifact_sha256: sha256("tampered") });
    let settled = false;
    const shutdown = new AbortController();
    const running = runNode({ dir, signal: shutdown.signal, heartbeatMs: 50, capabilitiesMs: 40, renewMs: 50, config, applyUpdate })
      .finally(() => { settled = true; });
    cleanup.push(async () => { shutdown.abort(); await running.catch(() => undefined); });
    check("negative: pin_status failed published", await until(() => pinStatus(store, node.node_id)?.phase === "failed"), pinStatus(store, node.node_id)?.reason ?? "");
    check("negative: failure reason names the checksum", (pinStatus(store, node.node_id)?.reason ?? "").includes("checksum"));
    const audit = JSON.stringify(store.auditLog(200));
    check("negative: pin_failed audited", audit.includes("pin_failed"));
    check("negative: rollup reports node off-pin", store.getPinnedBuild().nodes[0]?.state === "off-pin");
    await new Promise(r => setTimeout(r, 200));
    check("negative: daemon did not exit/restart", !settled);
    const run = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", workspace_id: "ws", payload: { workspace_id: "ws", script: "alive" } } });
    const jobDone = await until(() => store.nodeQuery("SELECT status,result FROM jobs WHERE id=?", [run.id])[0]?.status === "done");
    check("negative: node still serves ordinary work", jobDone && (store.nodeQuery("SELECT result FROM jobs WHERE id=?", [run.id])[0]?.result ?? "").includes("still-here"));
    shutdown.abort();
    await running.catch(() => undefined);
  }
} finally {
  for (const f of cleanup.reverse()) { try { await f(); } catch { /* best-effort teardown */ } }
}
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exitCode = failures ? 1 : 0;
