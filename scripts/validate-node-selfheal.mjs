#!/usr/bin/env node
// gh-651 validator — node daemon self-healing against stub control planes.
//
// Positive: a daemon pinned to a fenced standby (503 not-leader + leader_url)
//   follows the hint, forms its session on the real leader, and rewrites
//   credential.json to the live URL — recovery with no human or restart.
// Negative: a daemon with no reachable plane exits on the contact watchdog
//   instead of looking alive-but-useless forever; and a live holder's
//   daemon.lock still refuses a second `node run`, while a dead/stale
//   holder's lock is taken over.
//
// Self-contained: spins up two stub HTTP planes + spawns real
//   `node dist/cli.js node run` children. No board, no DB. SQLite-free.
//   Usage: node scripts/validate-node-selfheal.mjs   (run from repo root, build first)
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dirs = [], servers = [], children = [];
function tmp() { const d = mkdtempSync(join(tmpdir(), "uw-651-")); dirs.push(d); return d; }

function stubPlane(handlers) {
  const hits = { session: 0, poll: 0, heartbeat: 0, capabilities: 0 };
  const server = createServer(async (req, res) => {
    const body = await new Promise(r => { const c = []; req.on("data", d => c.push(d)); req.on("end", () => r(Buffer.concat(c).toString())); });
    if (req.url === "/nodes/v1/session") hits.session++;
    if (req.url === "/nodes/v1/poll") hits.poll++;
    if (req.url === "/nodes/v1/heartbeat") hits.heartbeat++;
    if (req.url === "/nodes/v1/capabilities") hits.capabilities++;
    const h = handlers[req.url] ?? handlers["*"];
    const r = h ? await h(JSON.parse(body || "{}")) : { status: 404, body: { error: "no stub" } };
    if (r.status === 204) { res.writeHead(204).end(); return; }
    res.writeHead(r.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(r.body ?? {}));
  });
  servers.push(server);
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, hits, server })));
}

function writeNodeDir(dir, url, urls = []) {
  writeFileSync(join(dir, "credential.json"), JSON.stringify({
    version: 1, url, node_id: "node-validator", token: "uw_node_" + "a".repeat(64),
    expires_at: "2030-01-01T00:00:00.000Z", insecure_transport: true, ...(urls.length ? { urls } : {}),
  }));
  chmodSync(join(dir, "credential.json"), 0o600);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ workspaces: { w: tmp() } }));
}

function spawnNode(dir, env = {}) {
  const child = spawn(process.execPath, ["dist/cli.js", "node", "run", "--config", join(dir, "config.json"), "--dir", dir],
    { env: { ...process.env, UNDERWRIGHT_TELEMETRY: "off", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stderrBuf = ""; child.stdoutBuf = "";
  child.stderr.on("data", d => { child.stderrBuf += d; });
  child.stdout.on("data", d => { child.stdoutBuf += d; });
  child.exitP = new Promise(r => child.once("exit", (code, signal) => r({ code, signal })));
  children.push(child);
  return child;
}

async function until(cond, timeoutMs, what) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (await cond()) return true; await sleep(100); }
  throw new Error("timeout waiting for " + what);
}

try {
  // ── Case 1 (positive): fenced standby → leader hint → session on leader ──
  {
    const leader = await stubPlane({
      "/nodes/v1/session": () => ({ status: 200, body: { session_id: "v1", policy: { allowed_task_types: [], workspace_ids: [] } } }),
      "/nodes/v1/poll": async () => { await sleep(150); return { status: 204 }; },
      "*": () => ({ status: 200, body: {} }),
    });
    const fenced = await stubPlane({ "*": () => ({ status: 503, body: { error: "not-leader", leader_url: leader.url } }) });
    const dir = tmp();
    writeNodeDir(dir, fenced.url, [leader.url]);
    const child = spawnNode(dir, { UNDERWRIGHT_NODE_WATCHDOG_MS: "4000" });
    const leaderGotSession = await until(() => leader.hits.session > 0, 15000, "session on leader").then(() => true).catch(() => false);
    ok("daemon pinned to fenced standby fails over and forms session on leader", leaderGotSession,
      `leader sessions=${leader.hits.session} fenced sessions=${fenced.hits.session}`);
    // watchdog must NOT fire while contact is healthy — survive 3x the window
    await sleep(9000);
    ok("contact watchdog does not fire on a healthy daemon", child.exitCode === null, `stderr: ${child.stderrBuf.slice(-300)}`);
    const cred = JSON.parse(readFileSync(join(dir, "credential.json"), "utf8"));
    ok("credential.json repinned to the live plane", cred.url === leader.url, `url=${cred.url}`);
    const lockRec = JSON.parse(readFileSync(join(dir, "daemon.lock"), "utf8"));
    ok("daemon.lock records holder liveness", lockRec.pid === child.pid && "last_ok_at" in lockRec, JSON.stringify(lockRec).slice(0, 140));
    // ── Case 2 (negative): live holder refuses a second daemon ──
    const second = spawnNode(dir);
    const r = await Promise.race([second.exitP, sleep(6000).then(() => null)]);
    ok("second node run refuses a live holder's lock", r !== null && r.code !== 0 && /already running/.test(second.stderrBuf),
      r ? `exit=${r.code} ${second.stderrBuf.split("\n").find(l => l.includes("already running")) ?? ""}` : "still running");
    child.kill("SIGTERM");
    await Promise.race([child.exitP, sleep(8000)]);
  }

  // ── Case 3 (negative): zero contact → watchdog exits the daemon ──
  {
    const dead = await stubPlane({ "*": () => ({ status: 503, body: { error: "not-leader" } }) });
    const dir = tmp();
    writeNodeDir(dir, dead.url, []);
    const child = spawnNode(dir, { UNDERWRIGHT_NODE_WATCHDOG_MS: "4000" });
    const r = await Promise.race([child.exitP, sleep(30000).then(() => null)]);
    ok("watchdog exits a daemon with no control-plane contact", r !== null && r.code === 1 && /no successful control-plane contact/.test(child.stderrBuf),
      r ? `exit=${r.code}` : "still running after 30s");
    if (r === null) child.kill("SIGKILL");
  }

  // ── Case 4 (positive): stale-holder lock takeover ──
  {
    const plane = await stubPlane({
      "/nodes/v1/session": () => ({ status: 200, body: { session_id: "v1", policy: { allowed_task_types: [], workspace_ids: [] } } }),
      "/nodes/v1/poll": () => ({ status: 204 }),
      "*": () => ({ status: 200, body: {} }),
    });
    const dir = tmp();
    writeNodeDir(dir, plane.url, []);
    // a dead holder's lock: pid that cannot exist + ancient contact stamp
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: 99999999, started_at: "2020-01-01T00:00:00.000Z", last_ok_at: "2020-01-01T00:00:00.000Z" }));
    const child = spawnNode(dir);
    const started = await until(() => plane.hits.session > 0, 15000, "session after lock takeover").then(() => true).catch(() => false);
    ok("dead holder's daemon.lock is taken over and the daemon proceeds", started && !/already running/.test(child.stderrBuf),
      `sessions=${plane.hits.session}`);
    child.kill("SIGTERM");
    await Promise.race([child.exitP, sleep(8000)]);
  }
} finally {
  for (const c of children) { try { c.kill("SIGKILL"); } catch { } }
  for (const s of servers) { try { s.close(); } catch { } }
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { } }
}
console.log(`\n${fail ? "FAIL" : "PASS"} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
