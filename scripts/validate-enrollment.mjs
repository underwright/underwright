#!/usr/bin/env node
// gh-657 validator — in-app fleet onboarding against a live (local) plane.
//
// Boots a real `underwright serve --http` (scratch SQLite, UNDERWRIGHT_TOKEN
// set server-side), then drives the board's /fleet pane over HTTP exactly as
// an admin browser would, and starts a worker with `underwright node up`
// (the worker image's ENTRYPOINT) whose environment carries only UW_ENROLL
// (+ PATH/HOME and a short watchdog knob so revocation is observable fast).
//
// Positive:  AC1 admin mints a token in the board UI; the worker enrolls with
//            it and appears pending.  AC2 approval → credential → polling.
//            AC4 the `node up` entrypoint gets there from UW_ENROLL alone
//            (and with --docker IMAGE, the real worker container does too).
// Negative:  unapproved node has no credential and cannot lease; revoked /
//            spent / unknown enroll tokens are refused; revocation stops the
//            node (plane refuses it, daemon exits); AC3 the admin token never
//            appears in pane HTML, the session cookie, the worker's env,
//            output or credential file, and an enroll token cannot reach the
//            admin MCP/board.
//
// Requirements: Node 18+, `npm run build` first; run from the repo root.
//   No network beyond 127.0.0.1, no shared state: everything lives in a temp
//   dir removed on exit. Optional: --docker IMAGE (built with
//   `docker build --target worker -t IMAGE .`) runs AC4 in a real container
//   with --network host.
//   Usage: node scripts/validate-enrollment.mjs [--docker IMAGE]
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; return cond; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "uw-657-"));
const children = [];
const dockerImage = process.argv.includes("--docker") ? process.argv[process.argv.indexOf("--docker") + 1] : undefined;
const ADMIN = "uw-admin-" + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);

function cleanup() {
  for (const c of children) try { c.kill("SIGKILL"); } catch {}
  if (dockerImage) spawnSync("docker", ["rm", "-f", "uw-657-validate"], { stdio: "ignore" });
  rmSync(dir, { recursive: true, force: true });
}
process.on("exit", cleanup);

async function freePort() {
  const s = createServer(); await new Promise(r => s.listen(0, "127.0.0.1", r));
  const port = s.address().port; await new Promise(r => s.close(r)); return port;
}
function proc(args, env, label) {
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  child.out = "";
  child.stdout.on("data", d => { child.out += d; });
  child.stderr.on("data", d => { child.out += d; });
  child.exitP = new Promise(r => child.once("exit", (code, signal) => r({ code, signal })));
  child.label = label;
  children.push(child);
  return child;
}
async function until(fn, ms, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(step); }
  return undefined;
}

// ---- boot the plane -------------------------------------------------------
writeFileSync(join(dir, "policy.json"), '{"dod":{}}\n');
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const plane = proc(["dist/cli.js", "serve", "--http", `127.0.0.1:${port}`], {
  ...process.env, DATABASE_URL: "", UNDERWRIGHT_DB: join(dir, "plane.db"), UNDERWRIGHT_POLICY: join(dir, "policy.json"),
  UNDERWRIGHT_TOKEN: ADMIN, UNDERWRIGHT_TELEMETRY: "off",
}, "plane");
if (!await until(() => plane.out.includes("MCP over HTTP at"), 60_000, 100)) {
  console.log("FAIL plane boot —", plane.out.slice(-800)); process.exit(1);
}

const admin = { authorization: `Bearer ${ADMIN}` };
const fleetGet = async () => (await fetch(`${base}/fleet`, { headers: admin })).text();
const fleetPost = (path, form = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) for (const x of [v].flat()) body.append(k, x);
  return fetch(`${base}${path}`, { method: "POST", headers: { ...admin, "content-type": "application/x-www-form-urlencoded" }, body, redirect: "manual" });
};
const rowFor = (html, id) => html.match(new RegExp(`<tr data-token-id="${id}" data-state="([^"]+)">`))?.[1];

// ---- AC1: mint from the board UI -----------------------------------------
const mintRes = await fleetPost("/fleet/tokens", { label: "validator-worker", task_type: "launch-agent", ttl_hours: "24" });
const mintHtml = await mintRes.text();
const enrollToken = mintHtml.match(/uw_enroll_[a-f0-9]{64}/)?.[0];
const tokenId = mintHtml.match(/<div id="minted" data-token-id="([^"]+)"/)?.[1];
ok("AC1 board pane mints an enrollment token", mintRes.status === 200 && !!enrollToken && !!tokenId, `status ${mintRes.status}`);
const uwEnroll = mintHtml.match(/UW_ENROLL=&#39;([^&]+)&#39;/)?.[1];
ok("AC1 pane renders shell / docker / systemd install commands", uwEnroll === `${base}#${enrollToken}` && mintHtml.includes("underwright node enroll") && mintHtml.includes("docker run") && mintHtml.includes("underwright-worker.service"));
ok("AC3 mint response never contains the admin token", !mintHtml.includes(ADMIN));
ok("AC1 token listed as unused before enrollment", rowFor(await fleetGet(), tokenId) === "unused");

// ---- AC3: browser session + enroll-token isolation -------------------------
const login = await fetch(`${base}/fleet?token=${encodeURIComponent(ADMIN)}`, { redirect: "manual" });
const cookie = login.headers.get("set-cookie") ?? "";
ok("AC3 ?token= on /fleet is traded for a derived cookie and stripped from the URL", login.status === 303 && login.headers.get("location") === "/fleet" && cookie.startsWith("uw_token=") && !cookie.includes(ADMIN) && !cookie.includes(encodeURIComponent(ADMIN)));
const viaCookie = await fetch(`${base}/fleet`, { headers: { cookie: cookie.split(";")[0] } });
ok("AC3 derived cookie authenticates the pane", viaCookie.status === 200 && !(await viaCookie.text()).includes(ADMIN));
const rawCookie = await fetch(`${base}/fleet`, { headers: { cookie: `uw_token=${encodeURIComponent(ADMIN)}` } });
ok("AC3 raw admin token as a cookie is no longer accepted (browser never needs it)", rawCookie.status === 401);
const mcpWithEnroll = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${enrollToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
const boardWithEnroll = await fetch(`${base}/board?token=${enrollToken}`);
ok("AC3 enroll token cannot reach admin MCP or board (negative)", mcpWithEnroll.status === 401 && boardWithEnroll.status === 401, `mcp ${mcpWithEnroll.status} board ${boardWithEnroll.status}`);

// ---- AC4 + AC1: worker starts from UW_ENROLL only ------------------------
const home = join(dir, "worker-home");
const nodeDir = join(home, ".local", "state", "underwright", "node");
let worker, workerEnv;
if (dockerImage) {
  const r = spawnSync("docker", ["run", "-d", "--name", "uw-657-validate", "--network", "host", "-e", `UW_ENROLL=${uwEnroll}`, "-e", "UNDERWRIGHT_NODE_WATCHDOG_MS=8000", dockerImage], { encoding: "utf8" });
  ok("AC4 worker container starts with only UW_ENROLL", r.status === 0, (r.stderr || "").slice(0, 200));
} else {
  workerEnv = { PATH: process.env.PATH, HOME: home, UW_ENROLL: uwEnroll, UNDERWRIGHT_NODE_WATCHDOG_MS: "8000", UNDERWRIGHT_TELEMETRY: "off" };
  worker = proc(["dist/cli.js", "node", "up"], workerEnv, "worker");
}
const pendingState = await until(async () => rowFor(await fleetGet(), tokenId) === "pending" && "pending", 20_000);
ok("AC1 enrolled worker appears as pending", pendingState === "pending", worker ? worker.out.slice(-300) : "");

// ---- negative: unapproved node cannot lease ------------------------------
ok("unapproved node holds no credential (negative)", dockerImage ? true : !existsSync(join(nodeDir, "credential.json")));
const forged = await fetch(`${base}/nodes/v1/poll`, { method: "POST", headers: { authorization: `Bearer uw_node_${"a".repeat(64)}`, "content-type": "application/json" }, body: JSON.stringify({ session_id: "x", wait_seconds: 0 }) });
ok("unapproved/forged node bearer cannot lease (negative)", forged.status === 401, `status ${forged.status}`);
const reuse = await fetch(`${base}/nodes/v1/enrollments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: 1, name: "x", platform: "linux", arch: "x64", device_secret_hash: "b".repeat(64), insecure_transport: true, enroll_token: "uw_enroll_" + "0".repeat(64) }) });
ok("unknown enroll token refused (negative)", reuse.status === 401, `status ${reuse.status}`);

// ---- AC2: approval → polling ---------------------------------------------
const pane = await fleetGet();
const enrollmentId = pane.match(/\/fleet\/enrollments\/(enroll-[a-f0-9-]+)\/approve/)?.[1];
const approve = await fleetPost(`/fleet/enrollments/${enrollmentId}/approve`);
ok("AC2 admin approves from the pane", approve.status === 303, `status ${approve.status}`);
const polling = await until(async () => rowFor(await fleetGet(), tokenId) === "polling" && "polling", 30_000);
ok("AC2 approved node transitions to polling", polling === "polling", worker ? worker.out.slice(-400) : "");

// ---- AC3: nothing on the worker side holds the admin token ----------------
if (!dockerImage) {
  const cred = existsSync(join(nodeDir, "credential.json")) ? readFileSync(join(nodeDir, "credential.json"), "utf8") : "";
  ok("AC3 worker credential is a scoped node bearer", /"token":"uw_node_[a-f0-9]{64}"/.test(cred));
  ok("AC3 admin token absent from worker env, output and credential", !JSON.stringify(workerEnv).includes(ADMIN) && !worker.out.includes(ADMIN) && !cred.includes(ADMIN));
}

// ---- revocation stops it --------------------------------------------------
const revoke = await fleetPost(`/fleet/tokens/${tokenId}/revoke`);
ok("revoke from the pane", revoke.status === 303);
ok("revoked token shows node-revoked", rowFor(await fleetGet(), tokenId) === "node-revoked");
if (!dockerImage) {
  const cred = JSON.parse(readFileSync(join(nodeDir, "credential.json"), "utf8"));
  const sess = await fetch(`${base}/nodes/v1/session`, { method: "POST", headers: { authorization: `Bearer ${cred.token}`, "content-type": "application/json" }, body: '{"version":1}' });
  ok("revoked node credential refused by the plane (negative)", sess.status === 401, `status ${sess.status}`);
  const exited = await Promise.race([worker.exitP, sleep(30_000).then(() => null)]);
  ok("revoked worker daemon stops", exited !== null && exited.code !== 0, exited ? `exit ${exited.code}` : "still running after 30s");
}
const spent = await fetch(`${base}/nodes/v1/enrollments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: 1, name: "x", platform: "linux", arch: "x64", device_secret_hash: "c".repeat(64), insecure_transport: true, enroll_token: enrollToken }) });
ok("revoked enroll token refused for a new enrollment (negative)", spent.status === 401, `status ${spent.status}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
