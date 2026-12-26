#!/usr/bin/env node
// gh-755 validator: fleet status, pause, resume and drain on a live local plane.
//
// Boots `underwright serve --http` on scratch SQLite, enrolls fake nodes over
// /nodes/v1, and drives the operations through `underwright admin` and /fleet.
//
// Positive: pause stops leases and shows as paused (not offline); resume
//           restores the lease; drain keeps the active job alive to completion.
// Negative: a missing token, a node or worker credential, and a plane without an
//           admin token cannot pause; a missing workspace, missing
//           auth, spent quota or absent harness reads as ineligible.
//
// Requirements: Node 18+, `npm run build` first. Uses 127.0.0.1 and a temp dir
// removed on exit; no production node or board. Takes a few seconds.
//   Usage: node scripts/validate-fleet-admin.mjs      Exit 0 PASS, 1 FAIL.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const ADMIN = `uw-admin-${randomBytes(16).toString("hex")}`;
const dir = mkdtempSync(join(tmpdir(), "uw-755-"));
const children = [];
process.on("exit", () => { for (const c of children) c.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });

let failed = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail).slice(0, 400)}`}`);
  if (!ok) failed++;
};

// The caller's own board settings must not leak into the scratch plane or CLI.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("UNDERWRIGHT_") && k !== "DATABASE_URL"));
const policy = join(dir, "policy.json");
writeFileSync(policy, JSON.stringify({
  dod: {}, enforcement: "observe",
  dispatch: { enabled: true, default_workspace: "underwright", workspaces: { "underwright/underwright": "underwright", "covasant/Aura": "aura" }, harness_order: ["claude"] },
}));

async function boot(name, token) {
  const probe = createServer();
  await new Promise(r => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise(r => probe.close(r));
  const child = spawn(process.execPath, [CLI, "serve", "--http", `127.0.0.1:${port}`], {
    cwd: dir, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, UNDERWRIGHT_DB: join(dir, `${name}.db`), UNDERWRIGHT_POLICY: policy, UNDERWRIGHT_TELEMETRY: "off", UNDERWRIGHT_DISPATCH_THROTTLE_MS: "0", ...(token ? { UNDERWRIGHT_TOKEN: token } : {}) },
  });
  children.push(child);
  let log = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", d => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i++) {
    if (await fetch(`${base}/health`).then(r => r.ok, () => false)) return base;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`plane did not start: ${log.slice(-600)}`);
}

const cli = (base, token, ...args) => mcp(`${base}/mcp`, token, ...args);
const mcp = (url, token, ...args) => new Promise(resolve =>
  execFile(process.execPath, [CLI, ...args], { cwd: dir, env: { ...env, UNDERWRIGHT_MCP_URL: url, ...(token ? { UNDERWRIGHT_TOKEN: token } : {}) } }, (error, stdout, stderr) => {
    let json; try { json = JSON.parse(stdout); } catch { json = undefined; }
    resolve({ code: error ? error.code ?? 1 : 0, json, stdout, stderr });
  }));

async function main() {
  const base = await boot("plane", ADMIN);
  const admin = (...a) => cli(base, ADMIN, "admin", ...a);
  const tool = async (name, args) => (await cli(base, ADMIN, "call", name, JSON.stringify(args))).json;
  const http = async (path, body, bearer, method = "POST") => {
    const res = await fetch(`${base}/nodes/v1/${path}`, { method, headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
    const text = await res.text();
    return { ...(text ? JSON.parse(text) : {}), http: res.status };
  };
  const enroll = async (name, { approved = ["underwright"], attested = approved, harnesses }) => {
    const secret = randomBytes(32).toString("hex");
    const e = await http("enrollments", { version: 1, name, platform: "linux", arch: "x64", device_secret_hash: createHash("sha256").update(secret).digest("hex") });
    const { node_id } = await tool("approve_node_enrollment", { enrollment_id: e.id, code: e.code, policy: { allowed_task_types: ["launch-agent"], workspace_ids: approved } });
    const { token } = await http(`enrollments/${e.id}/exchange`, { device_secret: secret });
    const { session_id } = await http("session", { version: 1 }, token);
    await http("capabilities", { session_id, version: 1, inventory: { max_concurrency: 2, supported_operation_kinds: ["launch-agent"], approved_workspace_ids: attested, harnesses } }, token, "PUT");
    await http("heartbeat", { session_id, capabilities_version: 1 }, token);
    return { id: node_id, token, session_id, poll: (held = []) => http("poll", { session_id, wait_seconds: 0, held_job_ids: held }, token) };
  };
  const newTask = title => tool("create_task", { title, estimate: "S", ac_ids: ["a"], spec_ref: "https://github.com/underwright/underwright/issues/755" });
  const fleet = async name => (await admin("fleet-status")).json?.nodes?.find(n => n.name === name);
  const work = (node, ws) => node?.work?.find(w => w.workspace_id === ws);
  const codes = w => (w?.blockers ?? []).map(b => b.code).join();

  const claude = { id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } };
  const box = await enroll("box", { harnesses: [claude] });

  console.log("# pause / resume");
  const first = await newTask("first");
  const paused = await admin("pause-node", "box", "--reason", "build freeze", "--by", "validator");
  check("admin pauses a node through the CLI", paused.code === 0 && paused.json?.operational_state === "paused", paused.stderr);
  const p1 = await box.poll();
  check("a paused node is leased nothing", p1.http === 204, p1);
  const s1 = await fleet("box");
  check("fleet status reports paused with its reason, still online", s1?.operational_state === "paused" && s1.operational_reason === "build freeze" && s1.liveness === "online", s1);
  check("a paused node has no eligible work or free capacity", codes(work(s1, "underwright")) === "paused" && s1.capacity.free === 0, s1);
  await admin("resume-node", "box", "--by", "validator");
  check("resume restores eligibility", work(await fleet("box"), "underwright")?.eligible === true);
  const job = await box.poll();
  check("the resumed node leases the waiting task", job.task_id === first.id, job);

  console.log("# drain");
  const second = await newTask("second");
  const drained = await admin("drain-node", "box", "--reason", "patching", "--by", "validator");
  check("drain reports the active job", drained.json?.active_jobs === 1, drained.stderr);
  const p2 = await box.poll([job.id]);
  check("a draining node is leased nothing new", p2.http === 204, p2);
  const s2 = await fleet("box");
  check("the active job keeps running and the node is not yet drained", s2?.drained === false && s2.active_jobs[0]?.id === job.id, s2);
  const renewed = await http(`jobs/${job.id}/renew`, { session_id: box.session_id, lease_token: job.lease_token }, box.token);
  check("the active job still renews its lease", renewed.http === 200, renewed);
  const worker = await http(`jobs/${job.id}/worker`, { session_id: box.session_id, lease_token: job.lease_token }, box.token);
  const asWorker = await mcp(`${base}/worker/mcp`, worker.token, "admin", "resume-node", "box");
  check("worker credential: resume refused", /^uw_worker_/.test(worker.token) && asWorker.code !== 0 && /resume_node/.test(asWorker.stderr) && (await fleet("box"))?.operational_state === "draining", asWorker);
  const finished = await http(`jobs/${job.id}/finish`, { session_id: box.session_id, lease_token: job.lease_token, status: "done", result: "UW-RESULT ok" }, box.token);
  check("the active job finishes normally", finished.http === 200, finished);
  await box.poll();
  check("the node reads drained and the second task is untouched", (await fleet("box"))?.drained === true && (await tool("get_task", { task_id: second.id })).status === "open");

  console.log("# audit and web UI");
  const page = await (await fetch(`${base}/fleet`, { headers: { authorization: `Bearer ${ADMIN}` } })).text();
  check("/fleet shows the operational state", page.includes(`data-node-id="${box.id}" data-operational-state="draining"`));
  await admin("resume-node", "box", "--by", "validator");
  const events = (await tool("audit_log", { limit: 500 }) ?? []).filter(e => e.entity_id === box.id && e.actor === "validator").map(e => e.action).sort().join();
  check("every transition is audited with its actor", events === "drain_started,paused,resumed,resumed", events);

  console.log("# refusals");
  const anonymous = await cli(base, undefined, "admin", "pause-node", "box", "--reason", "x");
  check("no token: pause refused", anonymous.code !== 0 && /401/.test(anonymous.stderr), anonymous);
  const nodeToken = await cli(base, box.token, "admin", "pause-node", "box", "--reason", "x");
  check("node credential: pause refused", nodeToken.code !== 0 && /401/.test(nodeToken.stderr), nodeToken);
  const web = await fetch(`${base}/fleet/nodes/${box.id}/pause`, { method: "POST", body: new URLSearchParams({ reason: "x" }), redirect: "manual" });
  check("no token: web control refused", web.status === 401, web.status);
  const open = await boot("open");
  const unconfigured = await cli(open, undefined, "admin", "pause-node", "box", "--reason", "x");
  check("plane without an admin token: pause refused", unconfigured.code !== 0 && /Configure UNDERWRIGHT_TOKEN/.test(unconfigured.stderr), unconfigured);
  check("the refused calls changed nothing", (await fleet("box"))?.operational_state === "running");

  console.log("# what can a partially onboarded host work on?");
  await enroll("dell", { harnesses: [claude] });
  await enroll("no-clone", { attested: [], harnesses: [claude] });
  await enroll("no-auth", { harnesses: [{ id: "claude", installed: true, auth_status: "missing" }] });
  await enroll("no-quota", { harnesses: [{ ...claude, quota: { state: "exhausted", resets_at: new Date(Date.now() + 3.6e6).toISOString() } }] });
  await enroll("no-harness", { harnesses: [] });
  const all = (await admin("fleet-status")).json?.nodes ?? [];
  const at = (name, ws = "underwright") => work(all.find(n => n.name === name), ws);
  check("dell is eligible for underwright", at("dell")?.eligible === true, at("dell"));
  for (const [name, ws, want] of [["dell", "aura", "missing_workspace"], ["no-clone", "underwright", "missing_workspace"], ["no-auth", "underwright", "missing_harness_auth"], ["no-quota", "underwright", "quota_exhausted"], ["no-harness", "underwright", "missing_harness"]])
    check(`${name} is ineligible for ${ws}: ${want}`, at(name, ws)?.eligible === false && codes(at(name, ws)) === want, at(name, ws));
}

await main().catch(e => check("validator completed", false, String(e?.stack ?? e)));
console.log(failed ? `FAIL: ${failed} check(s) failed` : "PASS: all checks passed");
process.exit(failed ? 1 : 0);
