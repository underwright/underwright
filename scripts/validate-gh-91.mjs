#!/usr/bin/env node
// gh-91 validation: run the BUILT node daemon (dist/node-run.js) against a real
// control plane (SqliteStore + serveHttp on a temp DB) and check multi-slot
// execution end to end.
//
//   positive: concurrency=2 node attests max_concurrency=2; with two jobs
//             held in flight the attested current_slots is 2, and it drops
//             back to 0 once they finish
//   positive: a crashing job (executor throws) ends `failed` while its
//             sibling slot ends `done`, the daemon stays up, and a job
//             submitted after the crash still completes
//   negative: a pinned config.concurrency=99 is clamped — attested
//             max_concurrency is 8 and the daemon logs
//             "config.concurrency=99 clamped to 8"
//   negative: the crashed job is NOT reported done (crash is not swallowed)
//
// Requirements: Node 18+, `npm run build` (uses dist/). No network, no shared
// state: everything lives in a mkdtemp dir that is removed on exit.
// Usage: npm run build && node scripts/validate-gh-91.mjs
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = (f) => join(root, "dist", f);
if (!existsSync(dist("node-run.js"))) { console.error("run npm run build first"); process.exit(1); }
const { SqliteStore } = await import(dist("store.js"));
const { serveHttp } = await import(dist("server.js"));
const { saveNodeCredential } = await import(dist("node-client.js"));
const { runNode } = await import(dist("node-run.js"));

const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass });
  console.log(`${pass ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
}
const hash = (s) => createHash("sha256").update(s).digest("hex");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (await fn()) return true; await delay(25); }
  return false;
}

async function plane(label) {
  const dir = mkdtempSync(join(tmpdir(), `uw-val-gh91-${label}-`));
  const path = join(dir, "store.db");
  const store = new SqliteStore(path);
  const http = await serveHttp(path, "127.0.0.1", 0, "admin-secret");
  const url = `http://127.0.0.1:${http.address().port}`;
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: `val-${label}`, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: [] }, "admin");
  const node = await store.exchangeNodeEnrollment(e.id, secret);
  saveNodeCredential({ version: 1, url, node_id: node.node_id, token: node.token, expires_at: node.expires_at, insecure_transport: true }, dir);
  const caps = () => JSON.parse(store.nodeQuery("SELECT capabilities_json FROM nodes WHERE id=?", [node.node_id])[0]?.capabilities_json ?? "{}");
  const statusOf = (id) => store.nodeQuery("SELECT status FROM jobs WHERE id=?", [id])[0]?.status;
  const submit = (payload) => store.submitNodeTask({ target_node_id: node.node_id, node_spec: { version: 1, kind: "run-script", payload } });
  const close = async () => {
    await new Promise((r) => { http.close(() => r()); http.closeAllConnections(); });
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, caps, statusOf, submit, close };
}

const probe = () => ({ protocol_version: 1, harnesses: [] });
let exitCode = 0;
try {
  // ── positive: 2 slots, slot accounting, crash isolation ──────────────────
  {
    const p = await plane("slots");
    const crash = await p.submit({ mode: "crash" });
    const ok = await p.submit({ mode: "ok" });
    const held = new Set();
    let release; const gate = new Promise((r) => { release = r; });
    const executor = async (job) => {
      const mode = job.node_spec.payload.mode;
      if (mode === "crash" || mode === "ok") { held.add(job.id); await gate; }
      if (mode === "crash") throw new Error("simulated worker crash");
      return { status: "done", result: `done:${job.id}` };
    };
    const shutdown = new AbortController();
    let settled = false;
    const running = runNode({ dir: p.dir, signal: shutdown.signal, heartbeatMs: 40, capabilitiesMs: 40, executor, config: { workspaces: {}, concurrency: 2 }, probe })
      .finally(() => { settled = true; });
    try {
      check("both jobs held in flight concurrently", await waitFor(() => held.size === 2), `held=${held.size}`);
      check("attested max_concurrency is 2", await waitFor(() => p.caps().max_concurrency === 2), `got ${p.caps().max_concurrency}`);
      check("attested current_slots is 2 while two jobs run", await waitFor(() => p.caps().current_slots === 2), `got ${p.caps().current_slots}`);
      release();
      const settledJobs = await waitFor(() => p.statusOf(crash.id) === "failed" && p.statusOf(ok.id) === "done");
      check("sibling slot finishes done despite crash", p.statusOf(ok.id) === "done", `ok=${p.statusOf(ok.id)}`);
      check("negative: crashed job is failed, not done", settledJobs && p.statusOf(crash.id) === "failed", `crash=${p.statusOf(crash.id)}`);
      check("daemon survives the crash", !settled);
      const after = await p.submit({ mode: "after" });
      check("job submitted after the crash completes", await waitFor(() => p.statusOf(after.id) === "done"), `after=${p.statusOf(after.id)}`);
      check("current_slots returns to 0 when idle", await waitFor(() => p.caps().current_slots === 0), `got ${p.caps().current_slots}`);
    } finally {
      shutdown.abort(); await running.catch(() => undefined); await p.close();
    }
  }

  // ── negative: concurrency 99 is clamped to the protocol cap ──────────────
  {
    const p = await plane("clamp");
    const logged = [];
    const origError = console.error;
    console.error = (...a) => { logged.push(a.join(" ")); };
    const shutdown = new AbortController();
    const running = runNode({ dir: p.dir, signal: shutdown.signal, heartbeatMs: 40, capabilitiesMs: 40,
      executor: async () => ({ status: "done", result: "x" }), config: { workspaces: {}, concurrency: 99 }, probe });
    try {
      const attested = await waitFor(() => p.caps().max_concurrency === 8);
      console.error = origError;
      check("negative: concurrency=99 attests max_concurrency 8", attested, `got ${p.caps().max_concurrency}`);
      check("negative: clamp is logged", logged.some((l) => l.includes("config.concurrency=99 clamped to 8")), logged.find((l) => l.includes("clamped")) ?? "no clamp log");
    } finally {
      console.error = origError;
      shutdown.abort(); await running.catch(() => undefined); await p.close();
    }
  }
} catch (error) {
  check("validator ran without error", false, error?.stack ?? String(error));
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) exitCode = 1;
process.exit(exitCode);
