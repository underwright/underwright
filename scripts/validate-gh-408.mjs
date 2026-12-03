#!/usr/bin/env node
// gh-408 validation: OTLP automation telemetry + independent alert monitor.
// Run from the repo after `npm run build`:
//
//   node scripts/validate-gh-408.mjs
//
// Positive case: fresh watch + node heartbeat telemetry and a 200 health probe
// produce no alert. Negative case: missing watch/node telemetry, an induced
// github_sync error, and a non-200 health probe deliver all four alert rules
// to a real local webhook receiver. Exits non-zero on any failure.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
const report = (ok, name, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const run = (args, env = {}) => spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, ...env } });
const cli = (...args) => ["dist/cli.js", ...args];

if (!existsSync("dist/cli.js")) {
  console.error("FAIL dist/cli.js missing — run npm run build first");
  process.exit(1);
}

const dir = mkdtempSync(join(tmpdir(), "uw-gh408-validate-"));
const children = [];
const servers = [];
const cleanup = async () => {
  for (const child of children.splice(0)) child.kill("SIGTERM");
  await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r))));
  rmSync(dir, { recursive: true, force: true });
};
process.on("SIGINT", async () => { await cleanup(); process.exit(130); });

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function startWebhook() {
  const posts = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST") posts.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  servers.push(server);
  const port = await listen(server);
  return { posts, url: `http://127.0.0.1:${port}/hook` };
}

async function startHealth(status) {
  const server = createServer((_req, res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ ok: status === 200 })));
  servers.push(server);
  const port = await listen(server);
  return `http://127.0.0.1:${port}/health`;
}

async function startCollector(stateFile) {
  const child = spawn(process.execPath, cli("otel-collector", "--http", "127.0.0.1:0", "--state", stateFile), { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let stdout = "", stderr = "";
  child.stderr.on("data", d => { stderr += d; });
  const line = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`collector did not start: ${stderr}`)), 30000);
    child.stdout.on("data", d => {
      stdout += d;
      const first = stdout.split("\n")[0];
      if (first.trim()) { clearTimeout(timeout); resolve(first); }
    });
    child.once("exit", code => reject(new Error(`collector exited ${code}: ${stderr}`)));
  });
  const parsed = JSON.parse(line);
  const [, port] = parsed.listening.split(":");
  return { child, endpoint: `http://127.0.0.1:${port}`, health: `http://127.0.0.1:${port}/health` };
}

function emit(endpoint, args) {
  const r = run(cli("emit-automation-event", "--endpoint", endpoint, ...args));
  return r.status === 0;
}

function monitor(args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, cli("automation-monitor", ...args), { env: process.env });
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("close", status => resolve({ status, stdout, stderr }));
  });
}

try {
  // Positive: fresh required signals + healthy endpoint => no violation, no webhook post.
  const positiveState = join(dir, "positive-state.json");
  const positiveMonitor = join(dir, "positive-monitor.json");
  const collector = await startCollector(positiveState);
  const hook = await startWebhook();
  report(emit(collector.endpoint, ["--component", "watch", "--name", "watch.tick", "--status", "ok"]), "positive: watch wrapper can emit an OTLP success signal");
  report(emit(collector.endpoint, ["--component", "node-heartbeat", "--name", "node.heartbeat", "--node-id", "validation-node", "--status", "ok"]), "positive: node heartbeat emits an OTLP success signal");
  const good = await monitor(["--state-url", `${collector.endpoint}/state`, "--monitor-state", positiveMonitor, "--health-url", collector.health, "--webhook-url", hook.url]);
  const goodOut = JSON.parse(good.stdout || "{}");
  const goodPass = good.status === 0 && goodOut.ok === true && goodOut.violations.length === 0;
  report(goodPass, "positive: fresh telemetry + health 200 passes monitoring", goodPass ? `exit=${good.status}, violations=0` : (good.stderr || good.stdout).trim().slice(0, 300));
  report(hook.posts.length === 0, "negative control: healthy pass does not post an alert", `${hook.posts.length} post(s)`);

  // Negative: no watch/node success, induced sync failure, health 500 => four rules alert out-of-band.
  const negativeState = join(dir, "negative-state.json");
  const negativeMonitor = join(dir, "negative-monitor.json");
  const negativeCollector = await startCollector(negativeState);
  const badHealth = await startHealth(500);
  report(emit(negativeCollector.endpoint, ["--component", "github-sync", "--name", "github_sync", "--status", "error", "--error", "induced validation failure", "--repo", "underwright/underwright"]), "negative setup: induced board-sync failure can be emitted");
  const bad = await monitor(["--state-url", `${negativeCollector.endpoint}/state`, "--monitor-state", negativeMonitor, "--health-url", badHealth, "--webhook-url", hook.url]);
  const badOut = JSON.parse(bad.stdout || "{}");
  const alert = hook.posts.find(p => p.event === "automation_alert");
  const rules = (alert?.rules ?? []).sort();
  report(bad.status === 2 && badOut.ok === false, "negative: monitor exits non-zero on induced automation failures", `exit=${bad.status}`);
  report(rules.join(",") === ["health_endpoint", "node_heartbeat_absent", "sync_failure", "watch_silence"].join(","), "negative: all four minimum alert rules fire", rules.join(","));
  report(alert?.severity === "critical" && /watch timer/.test(alert?.text ?? "") && /health endpoint/.test(alert?.text ?? ""), "negative: webhook receives an unambiguous critical alert payload");
} catch (error) {
  report(false, "validation harness completed", error instanceof Error ? error.message : String(error));
} finally {
  await cleanup();
}

console.log(failed ? `\n${failed} FAIL` : "\nALL PASS");
process.exit(failed ? 1 : 0);
