#!/usr/bin/env node
// gh-379 validation: point a real node daemon at a stub control plane that
// returns HTTP 500 for every poll, and assert the poll loop backs off instead
// of hot-spinning.
//
//   positive: fewer than 15 poll attempts in a 10s storm window (the old
//             tight loop produced hundreds; exponential backoff yields ~4-6)
//   positive: telemetry records node.poll outcome=error status=500
//   negative: zero node.poll outcome=empty events during the 500 storm (the
//             old code misclassified every error as empty) — and after the
//             stub switches to healthy 204s, polling resumes immediately
//             (the empty path was not delayed by the fix)
//
// Usage: npm run build && node scripts/validate-gh-379.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass });
  console.log(`${pass ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
}
if (!existsSync(cli)) { console.error("run npm run build first"); process.exit(1); }

const { saveNodeCredential } = await import(join(root, "dist", "node-client.js"));

let phase = "idle";
const pollLog = []; // {at, phase}
const server = createServer((req, res) => {
  let b = ""; req.on("data", c => b += c); req.on("end", () => {
    if (req.url === "/nodes/v1/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ session_id: "validate-gh-379", policy: {} }));
      return;
    }
    if (req.url === "/nodes/v1/poll") {
      const stormy = phase === "storm" || phase === "storm-final";
      pollLog.push({ at: Date.now(), phase, status: stormy ? 500 : 204 });
      if (stormy) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "node request failed" }));
      } else {
        res.writeHead(204); res.end();
      }
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}`;

const dir = mkdtempSync(join(tmpdir(), "uw-val-gh379-"));
saveNodeCredential({
  version: 1, url, node_id: "validate-node", token: "uw_node_" + "b".repeat(64),
  expires_at: new Date(Date.now() + 3600e3).toISOString(), insecure_transport: true,
}, dir);

const configPath = join(dir, "node-executors.json");
writeFileSync(configPath, JSON.stringify({ concurrency: 1, workspaces: { val: tmpdir() } }));
const child = spawn(process.execPath, [cli, "node", "run", "--dir", dir, "--config", configPath], { stdio: ["ignore", "pipe", "pipe"] });
let stderr = "";
child.stderr.on("data", d => stderr += d);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Wait for the daemon's first poll, then start the 10s storm window.
phase = "healthy";
const deadline = Date.now() + 30_000;
while (!pollLog.length && Date.now() < deadline) await sleep(100);
if (!pollLog.length) {
  check("node daemon reached poll loop", false, stderr.slice(0, 300));
  finish();
}
phase = "storm";
const stormStart = Date.now();
await sleep(10_000);
phase = "healthy";
const stormEnd = Date.now();

// Liveness window: the loop may still be inside its final backoff sleep
// (up to ~8-15s after the last storm poll) — wait for the first post-storm
// poll, then measure whether healthy 204s re-poll without added delay.
const recoveryDeadline = Date.now() + 20_000;
while (!pollLog.some(p => p.phase === "healthy" && p.at >= stormEnd) && Date.now() < recoveryDeadline) await sleep(100);
const firstRecovery = pollLog.find(p => p.phase === "healthy" && p.at >= stormEnd);
await sleep(2_000);
// Quiesce for exact counting: one more 500 puts the loop into a backoff
// sleep with no request in flight — every response is then fully processed.
phase = "storm-final";
const quietDeadline = Date.now() + 10_000;
while (!pollLog.some(p => p.phase === "storm-final") && Date.now() < quietDeadline) await sleep(50);
await sleep(300); // telemetry write lands before the backoff sleep begins
child.kill("SIGTERM");
await new Promise(r => child.once("exit", r));
server.close(); server.closeAllConnections();

const stormPolls = pollLog.filter(p => p.phase === "storm").length;
check(
  "positive: fewer than 15 poll attempts during the 10s HTTP-500 storm",
  stormPolls > 0 && stormPolls < 15,
  `${stormPolls} polls in ${stormEnd - stormStart}ms (old hot-loop: hundreds)`,
);
check(
  "positive: daemon kept polling through the storm (did not exit or collapse)",
  stormPolls >= 3,
  `${stormPolls} polls — backoff, not death`,
);

const telFile = join(dir, "telemetry.jsonl");
const telLines = existsSync(telFile) ? readFileSync(telFile, "utf8").trim().split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
const pollEvents = telLines.filter(l => (l.event ?? l.name) === "node.poll");
const attrs = e => e.attrs ?? e;
check(
  "positive: telemetry records node.poll outcome=error with status 500",
  pollEvents.some(e => attrs(e).outcome === "error" && attrs(e).status === 500),
  `${pollEvents.length} node.poll events`,
);
// Exact classification accounting — the daemon was killed during a backoff
// sleep with nothing in flight, so every response was processed exactly once.
const responses500 = pollLog.filter(p => p.status === 500).length;
const responses204 = pollLog.filter(p => p.status === 204).length;
const errorEvents = pollEvents.filter(e => attrs(e).outcome === "error" && attrs(e).status === 500).length;
const emptyEvents = pollEvents.filter(e => attrs(e).outcome === "empty").length;
check(
  "positive: every 500 response produced exactly one outcome=error telemetry event",
  errorEvents === responses500,
  `${errorEvents} error events vs ${responses500} 500 responses`,
);
check(
  "negative: empty events exactly match 204 responses — no 500 was misclassified as empty",
  emptyEvents === responses204 && emptyEvents > 0,
  `${emptyEvents} empty events vs ${responses204} 204 responses`,
);

const recoveryPolls = firstRecovery
  ? pollLog.filter(p => p.at >= firstRecovery.at && p.at <= firstRecovery.at + 2000).length
  : 0;
check(
  "negative: healthy 204s after the backoff sleep ends re-poll immediately (empty path not delayed)",
  recoveryPolls >= 2,
  firstRecovery ? `${recoveryPolls} polls within 2s of first post-storm poll` : "no post-storm poll within 20s",
);

function finish() {
  try { child.kill("SIGKILL"); } catch { /* already dead */ }
  server.close();
  const failed = results.filter(r => !r.pass);
  console.log(failed.length ? `\n${failed.length} FAILURES` : "\nALL PASS");
  process.exit(failed.length ? 1 : 0);
}
finish();
