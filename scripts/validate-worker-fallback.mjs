#!/usr/bin/env node
// gh-637 validator — `underwright call` MCP-less fallback for workers.
//
// Local mode (default, no flags): stands up a throwaway SQLite board with a
// real enrolled node + issued worker token, serves the worker bridge exactly
// like /worker/mcp, then drives `dist/cli.js call ...` as a worker would:
//   positive: board, send_message reaches the human inbox, update_task
//             records a blocked_by edge (additive) on the worker's own task;
//   negative: bad token refused, cross-task update refused, non-self fields
//             refused, and no write leaks to the other task.
// Live mode (--url or UNDERWRIGHT_MCP_URL with --live): read-only `call board`
// against a real board plus the bad-token check. Never writes.
//
//   npm run build && node scripts/validate-worker-fallback.mjs
//   node scripts/validate-worker-fallback.mjs --live --url http://host:8741/worker/mcp --token T
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";

const args = process.argv.slice(2);
const get = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : dflt; };
const CLI = resolve(get("--cli", "dist/cli.js"));
const LIVE = args.includes("--live");
const sh = promisify(execFile);

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };
const call = async (env, tool, json = "{}") => {
  try { const { stdout } = await sh("node", [CLI, "call", tool, json], { encoding: "utf8", env: { ...process.env, ...env } }); return { out: stdout, json: JSON.parse(stdout) }; }
  catch (x) { return { err: x.code ?? 1, out: String(x.stdout ?? "") + String(x.stderr ?? "") }; }
};

if (LIVE) {
  const env = { UNDERWRIGHT_MCP_URL: get("--url", process.env.UNDERWRIGHT_MCP_URL ?? ""), UNDERWRIGHT_TOKEN: get("--token", process.env.UNDERWRIGHT_TOKEN ?? "") };
  if (!env.UNDERWRIGHT_MCP_URL) { console.error("--live needs --url or UNDERWRIGHT_MCP_URL"); process.exit(2); }
  const board = await call(env, "board");
  ok("live: call board returns the task list", Array.isArray(board.json?.tasks), `${board.json?.tasks?.length ?? "?"} tasks`);
  const denied = await call({ ...env, UNDERWRIGHT_TOKEN: "bogus" }, "board");
  ok("live: bad token refused", !!denied.err && /401|unauthorized/i.test(denied.out), denied.out.trim().slice(0, 80));
} else {
  const dir = mkdtempSync(join(tmpdir(), "uw-wfallback-"));
  process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");
  const { SqliteStore } = await import(resolve("dist/store.js"));
  const { createWorkerServer } = await import(resolve("dist/node-worker.js"));
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const store = new SqliteStore(join(dir, "store.db"));
  const hash = s => createHash("sha256").update(s).digest("hex");
  let http;
  try {
    // Board: the worker's task (already gated by a groom task), an external
    // blocker it will discover, and an unrelated task it must not touch.
    store.createTask({ id: "gate", title: "groom gate" });
    store.createTask({ id: "dep", title: "external blocker" });
    store.createTask({ id: "other", title: "unrelated" });
    store.createTask({ id: "impl", title: "implement", type: "feature" });
    store.updateTask("impl", { blocked_by: ["gate"] }, "setup");

    // Real node enrollment → job → worker token, same as a dispatched job.
    const secret = randomBytes(32).toString("hex");
    const e = store.createNodeEnrollment({ version: 1, name: "validator-node", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
    store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["w"] }, "admin");
    const node = store.exchangeNodeEnrollment(e.id, secret);
    const session = store.startNodeSession(node.token);
    store.putNodeCapabilities(node.token, session.session_id, 1, { protocol_version: 1, harnesses: [{ id: "codex", installed: true, auth_status: "ready", quota: { state: "available" } }] });
    const sub = store.submitNodeTask({ task_id: "impl", agent_id: "worker@validator", target_node_id: node.node_id, node_spec: { version: 1, kind: "launch-agent", workspace_id: "w", payload: { workspace_id: "w", harness: "codex", prompt: "go" } } });
    if (sub?.error) throw new Error(`submitNodeTask: ${JSON.stringify(sub)}`);
    const job = await store.pollNodeJob(node.token, session.session_id, 0);
    const worker = store.issueNodeWorker(node.token, session.session_id, job.id, job.lease_token);
    if (worker.error) throw new Error(`issueNodeWorker: ${JSON.stringify(worker)}`);

    // Serve the worker bridge the way server.ts does for /worker/mcp.
    http = createServer(async (req, res) => {
      const tok = req.headers.authorization?.match(/^Bearer (uw_worker_[a-f0-9]{64})$/)?.[1];
      const auth = tok ? await store.workerTool(tok, "board", {}) : { error: "unauthorized" };
      if (auth.error) { res.writeHead(401).end(); return; }
      const server = createWorkerServer(store, tok, auth.scope === "groom" ? "groom" : "task");
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise(r => http.listen(0, "127.0.0.1", r));
    const env = { UNDERWRIGHT_MCP_URL: `http://127.0.0.1:${http.address().port}/worker/mcp`, UNDERWRIGHT_TOKEN: worker.token };

    const board = await call(env, "board");
    ok("call board returns the worker's task", board.json?.tasks?.[0]?.id === "impl", board.err ? board.out.slice(0, 120) : `scope=${board.json?.scope}`);

    // Positive: message the human, exactly as the dispatcher prompt documents.
    const msg = await call(env, "send_message", JSON.stringify({ to: "human", from: "worker@validator", body: "blocked: needs dep merged" }));
    const inbox = store.inbox("human", false).filter(m => m.body === "blocked: needs dep merged");
    ok("call send_message lands in the human inbox", !msg.err && inbox.length === 1 && inbox[0].from_agent === "worker@validator" && inbox[0].task_id === "impl",
      msg.err ? msg.out.slice(0, 120) : `from=${inbox[0]?.from_agent} task=${inbox[0]?.task_id}`);

    // Positive: record the blocker edge (prompt form, with the extra `actor` key).
    const upd = await call(env, "update_task", JSON.stringify({ task_id: "impl", actor: "worker@validator", blocked_by: ["dep"] }));
    const edges = [...(store.getTask("impl").blocked_by ?? [])].sort();
    ok("call update_task records blocked_by additively", !upd.err && JSON.stringify(edges) === '["dep","gate"]', upd.err ? upd.out.slice(0, 160) : `blocked_by=${edges}`);
    ok("blocker sees the reverse edge", store.getTask("dep").blocks.includes("impl"));
    ok("self update audited under the worker", store.auditLog(1000).some(a => a.entity_id === "impl" && a.action === "worker_self_updated" && a.actor === "worker@validator"));

    // Negative.
    const denied = await call({ ...env, UNDERWRIGHT_TOKEN: "bogus" }, "board");
    ok("bad token refused", !!denied.err && /401/.test(denied.out), denied.out.trim().slice(0, 80));
    const cross = await call(env, "update_task", JSON.stringify({ task_id: "other", blocked_by: ["dep"] }));
    ok("cross-task update_task refused", !!cross.err && /scope mismatch/.test(cross.out) && store.getTask("other").blocked_by.length === 0, cross.out.trim().slice(0, 100));
    const field = await call(env, "update_task", JSON.stringify({ estimate: "S", ac_ids: ["x"], severity: "high" }));
    // zod strips unknown keys on the task bridge, so `severity` never reaches the store; estimate/ac_ids do.
    ok("non-self fields never reach the store", !field.err && store.getTask("impl").severity !== "high", field.err ? field.out.slice(0, 120) : `severity=${store.getTask("impl").severity}`);
    const unknown = await call(env, "update_task", JSON.stringify({ blocked_by: ["no-such-task"] }));
    ok("unknown blocker refused", !!unknown.err, unknown.out.trim().slice(0, 100));
  } finally {
    http?.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`\n${fail ? "FAIL" : "PASS"} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
