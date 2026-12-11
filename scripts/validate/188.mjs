#!/usr/bin/env node
/** gh-188 validator — status page (status.underwright.dev) via Upptime.
 *
 *  Positive: the Upptime config probes /health expecting 200 and sets the
 *  status.underwright.dev cname; a real control plane answers /health with
 *  200 + ok:true without credentials.
 *  Negative: the config carries no Authorization header / bearer / uw_ token
 *  and does not probe authenticated surfaces (/mcp, /events, dashboard); the
 *  lint rejects a planted bad config; unauthenticated POST /mcp is refused
 *  with 401, so the monitor only ever sees the open surface.
 *
 *  Requirements: Node 18+, `npm run build` first (boots dist/cli.js on a
 *  random loopback port with a throwaway DB + token in a temp dir; torn down
 *  on exit). Optional live mode: UW_STATUS_TARGET=<hosted base URL> probes
 *  that control plane too; UW_STATUS_SITE=<status site URL> checks it is up.
 *  Exits non-zero on any failure. */
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { createServer } from "node:net";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

/** Lint an Upptime config (text). Returns a list of problems; empty = ok. */
export function lintUpptime(text) {
  const problems = [];
  const body = text.split("\n").filter(l => !l.trim().startsWith("#")).join("\n");
  if (!/url:\s*\S*\/health\s*$/m.test(body)) problems.push("no site probes /health");
  if (!/expectedStatusCodes:\s*\n\s*-\s*200/m.test(body)) problems.push("no expectedStatusCodes 200");
  if (!/cname:\s*status\.underwright\.dev\s*$/m.test(body)) problems.push("cname is not status.underwright.dev");
  if (/authorization|bearer|uw_(node|worker)_|UNDERWRIGHT_TOKEN|[?&]token=/i.test(body)) problems.push("config carries a credential");
  if (/url:\s*\S*\/(mcp|events|board|nodes\/|worker\/)/m.test(body)) problems.push("config probes an authenticated surface");
  return problems;
}

// ---- config lint ----------------------------------------------------------
const cfg = readFileSync(join(root, "docs/status-page/.upptimerc.yml"), "utf8");
const problems = lintUpptime(cfg);
check("positive: shipped Upptime config passes lint (/health, 200, cname)", problems.length === 0, problems.join("; "));
const leaky = cfg.replace("expectedStatusCodes:", "headers:\n      - \"Authorization: Bearer abc\"\n    expectedStatusCodes:");
check("negative: lint rejects a config with an Authorization header", lintUpptime(leaky).includes("config carries a credential"));
const mcp = cfg.replace(/(url:\s*\S*)\/health/, "$1/mcp");
check("negative: lint rejects a config probing /mcp", lintUpptime(mcp).length > 0);

// ---- probe helpers ----------------------------------------------------------
async function probeTarget(label, base) {
  try {
    const h = await fetch(new URL("/health", base), { signal: AbortSignal.timeout(10000) });
    const j = await h.json().catch(() => ({}));
    check(`positive: ${label} /health is 200 + ok:true without credentials`, h.status === 200 && j.ok === true, `status=${h.status}`);
  } catch (e) { check(`positive: ${label} /health reachable`, false, String(e)); }
  try {
    const m = await fetch(new URL("/mcp", base), {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), signal: AbortSignal.timeout(10000),
    });
    check(`negative: ${label} unauthenticated POST /mcp is refused (401)`, m.status === 401, `status=${m.status}`);
  } catch (e) { check(`negative: ${label} /mcp reachable`, false, String(e)); }
}

const freePort = () => new Promise((ok, no) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }).on("error", no);
});

// ---- local control plane (hermetic) ----------------------------------------
const dir = mkdtempSync(join(tmpdir(), "uw-gh188-"));
const port = await freePort();
const child = spawn(process.execPath, [join(root, "dist/cli.js"), "serve", "--http", `127.0.0.1:${port}`], {
  cwd: dir,
  env: { ...process.env, UNDERWRIGHT_DB: join(dir, "uw.db"), UNDERWRIGHT_TOKEN: "gh188-" + Math.random().toString(36).slice(2),
    UNDERWRIGHT_TELEMETRY: "off", UNDERWRIGHT_POLICY: "", DATABASE_URL: "" },
  stdio: ["ignore", "ignore", "pipe"],
});
let stderr = ""; child.stderr.on("data", d => { stderr += d; });
const base = `http://127.0.0.1:${port}`;
try {
  let up = false;
  for (let i = 0; i < 60 && !up && child.exitCode === null; i++) {
    try { up = (await fetch(base + "/health")).ok; } catch { await new Promise(r => setTimeout(r, 250)); }
  }
  check("setup: local control plane started", up, up ? base : stderr.slice(-300));
  if (up) await probeTarget("local", base);
} finally {
  child.kill("SIGTERM");
  await new Promise(r => (child.exitCode !== null ? r() : child.once("exit", r)));
  rmSync(dir, { recursive: true, force: true });
}

// ---- optional live mode -----------------------------------------------------
if (process.env.UW_STATUS_TARGET) await probeTarget("live", process.env.UW_STATUS_TARGET);
if (process.env.UW_STATUS_SITE) {
  try {
    const s = await fetch(process.env.UW_STATUS_SITE, { signal: AbortSignal.timeout(10000) });
    check("positive: live status site answers 200", s.status === 200, `status=${s.status}`);
  } catch (e) { check("positive: live status site reachable", false, String(e)); }
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks PASS");
process.exit(failures ? 1 : 0);
