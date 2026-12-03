#!/usr/bin/env node
// gh-271 post-deploy validation: control-plane origin failover for nodes.
//
//   npm run build && node scripts/validate-gh-271.mjs
//
// Runs the BUILT binaries (dist/cli.js) as real processes: two `serve --http`
// processes on one shared store, one `node run` daemon with an ordered origin
// list. Prints PASS/FAIL per case and exits non-zero on any failure.
//
//   positive  failover       — SIGKILL the first serve mid-job; the node keeps
//                               polling via the second, same token, same job
//                               attempt finishes `done`, no re-enrollment.
//   negative  bad-token      — an invalid token is 401 on every origin.
//   negative  revoked-token  — a revoked node token is 401 on every origin.
//   negative  all-down       — a node whose origins are all unreachable stays
//                               alive (no exit / systemd crash-loop) and logs.
//
// Optional deployed check (no shared-state side effects; read-only session
// probe): set UW_VALIDATE_ORIGINS="https://a,https://b" to also assert an
// invalid token is rejected (401) by each deployed origin.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const { SqliteStore } = await import(join(root, "dist", "store.js"));
const { saveNodeCredential, readNodeCredential } = await import(join(root, "dist", "node-client.js"));

const work = mkdtempSync(join(tmpdir(), "uw-validate-271-"));
const children = new Set();
const results = [];
const record = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = s => createHash("sha256").update(s).digest("hex");
async function waitFor(fn, timeoutMs, stepMs = 200) {
  const end = Date.now() + timeoutMs;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return undefined; await sleep(stepMs); }
}
async function freePort() {
  const s = createServer();
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise(r => s.close(r));
  return port;
}
function start(args, env = {}) {
  const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  child.log = "";
  child.stdout.on("data", d => { child.log += d; });
  child.stderr.on("data", d => { child.log += d; });
  child.exited = new Promise(r => child.on("exit", (code, sig) => r({ code, sig })));
  children.add(child);
  return child;
}
async function serve(db) {
  const port = await freePort();
  const proc = start(["serve", "--http", `127.0.0.1:${port}`], { UNDERWRIGHT_DB: db, UNDERWRIGHT_TOKEN: "validate-admin-" + randomBytes(8).toString("hex") });
  const url = `http://127.0.0.1:${port}`;
  const up = await waitFor(() => fetch(url + "/nodes/v1/session", { method: "POST", body: "{}" }).then(() => true, () => false), 15000);
  if (!up) throw new Error(`serve on ${url} did not start:\n${proc.log}`);
  return { url, proc };
}
const session = (url, token) => fetch(url + "/nodes/v1/session", {
  method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: '{"version":1}',
}).then(r => r.status, e => `unreachable(${e.cause?.code ?? e.message})`);
async function enroll(store, workspace) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "validate-271", device_secret_hash: hash(secret), platform: process.platform, arch: process.arch });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: [workspace] }, "validate-gh-271");
  return store.exchangeNodeEnrollment(e.id, secret);
}

let store;
try {
  const db = join(work, "store.db");
  store = new SqliteStore(db);
  const a = await serve(db);
  const b = await serve(db);
  console.log(`origins: ${a.url} (first) ${b.url} (second); shared store ${db}`);

  // ---- negative: invalid token rejected everywhere
  const bogus = "uw_node_" + "0".repeat(64);
  const bad = [await session(a.url, bogus), await session(b.url, bogus)];
  record("negative bad-token rejected on every origin", bad.every(s => s === 401), `statuses ${bad.join(",")}`);

  // ---- negative: revoked token rejected everywhere
  const revoked = await enroll(store, "w");
  const pre = [await session(a.url, revoked.token), await session(b.url, revoked.token)];
  await store.revokeNode(revoked.node_id, "validate-gh-271");
  const post = [await session(a.url, revoked.token), await session(b.url, revoked.token)];
  record("negative revoked-token rejected on every origin", pre.every(s => s === 200) && post.every(s => s === 401), `before ${pre.join(",")} after ${post.join(",")}`);

  // ---- positive: failover mid-job
  const node = await enroll(store, "w");
  const nodeDir = join(work, "node");
  saveNodeCredential({ version: 1, url: a.url, urls: [a.url, b.url], node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, nodeDir);
  const credBefore = JSON.stringify(readNodeCredential(nodeDir));
  const config = join(work, "node-config.json");
  writeFileSync(config, JSON.stringify({ workspaces: { w: work }, scripts: { slow: { executable: "sh", args: ["-c", "sleep 8; echo failover-ok"] } }, concurrency: 1 }));
  const job = await store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload: { workspace_id: "w", script: "slow" } } });
  const jobId = job.id ?? job.job_id;
  const daemon = start(["node", "run", "--dir", nodeDir, "--config", config]);
  const running = await waitFor(() => store.nodeQuery("SELECT status, attempt_id FROM jobs WHERE id=?", [jobId]).find(r => r.status === "running"), 20000);
  if (!running) {
    record("positive failover keeps polling via second origin", false, `job never started; daemon log:\n${daemon.log}`);
  } else {
    a.proc.kill("SIGKILL"); // the "leader" dies mid-job
    await a.proc.exited;
    const killedAt = new Date().toISOString();
    const polledAfter = await waitFor(() => {
      const n = store.nodeQuery("SELECT last_seen_at FROM nodes WHERE id=?", [node.node_id])[0];
      return n?.last_seen_at > killedAt;
    }, 20000);
    const done = await waitFor(() => store.nodeQuery("SELECT status, attempt_id, result FROM jobs WHERE id=?", [jobId]).find(r => r.status !== "running" && r.status !== "queued"), 40000);
    const pollAfterDone = done && await waitFor(() => {
      const n = store.nodeQuery("SELECT last_poll_at FROM nodes WHERE id=?", [node.node_id])[0];
      return n?.last_poll_at > killedAt;
    }, 40000);
    const nodes = store.nodeQuery("SELECT id FROM nodes WHERE state='approved'", []);
    const checks = {
      daemon_alive: daemon.exitCode === null,
      seen_after_kill: Boolean(polledAfter),
      polled_after_kill: Boolean(pollAfterDone),
      job_done: done?.status === "done",
      same_attempt: done?.attempt_id === running.attempt_id,
      no_reenroll: nodes.length === 1 && JSON.stringify(readNodeCredential(nodeDir)) === credBefore,
      rotated_log: daemon.log.includes(`rotating to ${b.url}`),
    };
    const ok = Object.values(checks).every(Boolean);
    record("positive failover keeps polling via second origin", ok, JSON.stringify(checks) + (ok ? "" : `\ndaemon log:\n${daemon.log.slice(-3000)}`));
  }
  daemon.kill("SIGTERM");
  await Promise.race([daemon.exited, sleep(5000)]);

  // ---- negative: all origins down → stays up
  const downDir = join(work, "node-down");
  const d1 = `http://127.0.0.1:${await freePort()}`, d2 = `http://127.0.0.1:${await freePort()}`;
  saveNodeCredential({ version: 1, url: d1, urls: [d1, d2], node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, downDir);
  const orphan = start(["node", "run", "--dir", downDir, "--config", config]);
  await Promise.race([orphan.exited, sleep(8000)]);
  const alive = orphan.exitCode === null && orphan.signalCode === null;
  record("negative all-origins-down node stays alive (no crash-loop)", alive && orphan.log.includes("staying up"), alive ? "alive after 8s, logged backoff" : `exited ${orphan.exitCode}:\n${orphan.log}`);
  orphan.kill("SIGTERM");
  const stop = await Promise.race([orphan.exited, sleep(5000).then(() => null)]);
  record("negative all-origins-down node still exits cleanly on SIGTERM", stop !== null && stop.code === 0, JSON.stringify(stop));

  // ---- optional: deployed origins
  const deployed = (process.env.UW_VALIDATE_ORIGINS ?? "").split(/[\s,]+/).filter(Boolean);
  for (const origin of deployed) {
    const s = await session(origin, bogus);
    record(`negative bad-token rejected by deployed ${origin}`, s === 401, `status ${s}`);
  }
} catch (error) {
  record("harness", false, error?.stack ?? String(error));
} finally {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  try { store?.close(); } catch { /* closing */ }
  rmSync(work, { recursive: true, force: true });
}
const failed = results.filter(ok => !ok).length;
console.log(`${failed ? "FAIL" : "PASS"} gh-271 validation: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
