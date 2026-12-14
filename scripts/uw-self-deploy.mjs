#!/usr/bin/env node
// underwright control-plane self-deploy + drift detection (gh-623).
//
// Several underwright services (HA leader, per-project boards) share one deploy
// clone but only load new dist/ on restart. This script closes that gap:
//
//   deploy (default)  fetch the deploy branch, fast-forward, rebuild, then
//                     rolling-restart every service whose /health.build_time
//                     differs from the on-disk dist stamp — in config order
//                     (leader first), waiting for each to report the new stamp
//                     and running its validator before moving to the next.
//   check             read-only drift detection: alert when any service's
//                     /health.build_time differs from the on-disk stamp, or
//                     the deploy branch has commits the clone has not built.
//
// Safety rules (no silent half-deploy):
//   * a failed build restores the previous dist/ and resets the checkout to the
//     previous HEAD, restarts nothing, and alerts (retried next run);
//   * a service that fails to come back on the new stamp, or whose validator
//     fails, stops the rollout (later services keep the old build) and alerts;
//   * every run prints exactly one `self-deploy: <outcome>` summary line.
//
// Usage: uw-self-deploy.mjs [deploy|check] [--config FILE] [--dry-run]
// Config (default ~/.config/underwright/self-deploy.json, or UW_SELF_DEPLOY_CONFIG):
//   {
//     "repo": "~/code/underwright-deploy",
//     "branch": "deploy/2026-12-05",          // omit → the clone's upstream
//     "build": "npm ci --silent && npm run build --silent",
//     "scope": "--user",                       // or "--system"
//     "health_timeout_s": 90,
//     "services": [
//       { "unit": "underwright-standby.service", "health": "http://127.0.0.1:8741/health",
//         "validate": "node scripts/validate-gh-611.mjs" },
//       { "unit": "underwright-aura-board.service", "health": "http://127.0.0.1:8751/health" }
//     ],
//     "alert_command": "..."                   // optional shell; gets UW_ALERT_TITLE/UW_ALERT_BODY
//   }
// Without alert_command, alerts go to the board via
// `underwright call send_message` when UNDERWRIGHT_MCP_URL is set.
// Validators run with cwd=repo and env UW_UNIT, UW_HEALTH_URL, UW_BUILD_TIME.
// Env overrides: SYSTEMCTL (systemctl binary), UW_NO_LOGGER=1, UW_SELF_DEPLOY_STATE (state dir).
// Exit codes: 0 converged / no drift, 1 failure or drift alerted, 2 usage/config error.

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const mode = args.find((a) => a === "deploy" || a === "check") ?? "deploy";
const dryRun = args.includes("--dry-run");
const configPath = (() => {
  const i = args.indexOf("--config");
  if (i >= 0) return args[i + 1];
  return process.env.UW_SELF_DEPLOY_CONFIG ?? join(homedir(), ".config/underwright/self-deploy.json");
})();
const SYSTEMCTL = process.env.SYSTEMCTL ?? "systemctl";
const expand = (p) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

function log(line) {
  console.log(line);
  if (process.env.UW_NO_LOGGER !== "1") spawnSync("logger", ["-t", "uw-self-deploy", "--", line], { stdio: "ignore" });
}

let cfg;
try {
  cfg = JSON.parse(readFileSync(configPath, "utf8"));
  if (!cfg.repo || !Array.isArray(cfg.services) || cfg.services.length === 0) throw new Error("config needs repo and a non-empty services[]");
  for (const s of cfg.services) if (!s.unit || !s.health) throw new Error(`service entry needs unit and health: ${JSON.stringify(s)}`);
} catch (error) {
  console.error(`uw-self-deploy: bad config ${configPath}: ${error.message}`);
  process.exit(2);
}
const REPO = expand(cfg.repo);
const DIST = join(REPO, "dist");
const SCOPE = cfg.scope ?? "--user";
const BUILD = cfg.build ?? "npm ci --silent && npm run build --silent";
const HEALTH_TIMEOUT_MS = (cfg.health_timeout_s ?? 90) * 1000;
const STATE_DIR = expand(process.env.UW_SELF_DEPLOY_STATE ?? cfg.state_dir ?? join(homedir(), ".local/state/underwright-self-deploy"));

// ---- helpers ---------------------------------------------------------------
const git = (...a) => execFileSync("git", a, { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sh = (cmd, env = {}) => spawnSync("sh", ["-c", cmd], { cwd: REPO, stdio: "inherit", env: { ...process.env, ...env } }).status === 0;

function diskStamp() {
  try {
    const t = JSON.parse(readFileSync(join(DIST, "build-info.json"), "utf8")).build_time;
    return typeof t === "string" ? t : null;
  } catch { return null; }
}

async function health(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { up: false, error: `HTTP ${res.status}` };
    const body = await res.json();
    return { up: true, build_time: body.build_time ?? null };
  } catch (error) {
    return { up: false, error: error.cause?.code ?? error.message };
  }
}

async function waitForStamp(url, stamp) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    last = await health(url);
    if (last.up && last.build_time === stamp) return { ok: true };
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: false, detail: last?.up ? `still reports ${last.build_time}` : `unreachable (${last?.error})` };
}

// Alerts are deduplicated per key: the same drift/failure alerts once until it
// changes or clears, so a 5-minute timer does not spam the board.
function alertState() {
  try { return JSON.parse(readFileSync(join(STATE_DIR, "alerts.json"), "utf8")); } catch { return {}; }
}
function saveAlertState(s) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(join(STATE_DIR, "alerts.json"), JSON.stringify(s) + "\n");
}
function alert(key, title, body) {
  const state = alertState();
  log(`ALERT ${title}`);
  if (state[key] === body) { log(`alert ${key} already sent — suppressed`); return; }
  const env = { UW_ALERT_TITLE: title, UW_ALERT_BODY: body, UW_ALERT_KEY: key };
  let sent = false;
  if (cfg.alert_command) {
    sent = sh(cfg.alert_command, env);
  } else if (process.env.UNDERWRIGHT_MCP_URL) {
    const msg = { to: "human", from: `uw-self-deploy@${hostname()}`, body: `[${title}] ${body}` };
    sent = spawnSync("underwright", ["call", "send_message", JSON.stringify(msg)], { stdio: "ignore" }).status === 0;
  }
  if (!sent) log(`alert sink unavailable or failed for ${key} (logged only)`);
  state[key] = body;
  saveAlertState(state);
}
function clearAlert(prefix) {
  const state = alertState();
  const keys = Object.keys(state).filter((k) => k.startsWith(prefix));
  if (keys.length === 0) return;
  for (const k of keys) delete state[k];
  saveAlertState(state);
}

function acquireLock() {
  mkdirSync(STATE_DIR, { recursive: true });
  const lock = join(STATE_DIR, "lock");
  try { mkdirSync(lock); } catch {
    log("self-deploy: skipped (another run holds the lock)");
    process.exit(0);
  }
  process.on("exit", () => rmSync(lock, { recursive: true, force: true }));
}

function branchRef() {
  if (cfg.branch) return { fetch: cfg.branch, ref: `origin/${cfg.branch}` };
  const up = git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
  return { fetch: up.replace(/^origin\//, ""), ref: up };
}

// ---- fetch / build ---------------------------------------------------------
/** Returns { ok, updated, behind } — ok=false means the update leg failed and alerted. */
function update() {
  const { fetch, ref } = branchRef();
  try { git("fetch", "-q", "origin", fetch); } catch (error) {
    alert("fetch", "self-deploy fetch failed", `git fetch origin ${fetch} in ${REPO}: ${error.stderr?.toString().trim() || error.message}`);
    return { ok: false };
  }
  clearAlert("fetch");
  const local = git("rev-parse", "HEAD");
  const remote = git("rev-parse", ref);
  if (local === remote) return { ok: true, updated: false };
  if (mode === "check" || dryRun) return { ok: true, updated: false, behind: { local, remote, ref } };
  if (git("status", "--porcelain", "--untracked-files=no") !== "") {
    alert("dirty", "self-deploy blocked: dirty clone", `${REPO} has uncommitted changes; not pulling ${ref} (${remote.slice(0, 12)}).`);
    return { ok: false };
  }
  try { git("merge", "--ff-only", "-q", remote); } catch {
    alert("diverged", "self-deploy blocked: non-ff divergence", `${REPO} HEAD ${local.slice(0, 12)} cannot fast-forward to ${ref} ${remote.slice(0, 12)} (see #618).`);
    return { ok: false };
  }
  clearAlert("dirty"); clearAlert("diverged");
  log(`updated ${local.slice(0, 12)} -> ${remote.slice(0, 12)}; building`);
  const backup = join(STATE_DIR, "dist.prev");
  rmSync(backup, { recursive: true, force: true });
  if (existsSync(DIST)) cpSync(DIST, backup, { recursive: true });
  if (!sh(BUILD)) {
    // Restore the last good dist and checkout so a crash-restart still comes
    // up on the old build, and the next run retries this commit.
    rmSync(DIST, { recursive: true, force: true });
    if (existsSync(backup)) cpSync(backup, DIST, { recursive: true });
    git("reset", "-q", "--hard", local);
    alert(`build:${remote}`, "self-deploy build failed", `Build of ${ref} ${remote.slice(0, 12)} failed in ${REPO}; dist restored to the previous build, no services restarted.`);
    return { ok: false };
  }
  clearAlert("build:");
  return { ok: true, updated: true };
}

// ---- reconcile -------------------------------------------------------------
async function main() {
  acquireLock();
  const up = update();
  if (!up.ok) { log(`self-deploy: ${mode} failed (update leg)`); return 1; }

  const stamp = diskStamp();
  if (!stamp) {
    alert("nostamp", "self-deploy: no dist stamp", `${DIST}/build-info.json missing or invalid — cannot compare /health.build_time.`);
    log(`self-deploy: ${mode} failed (no dist stamp)`);
    return 1;
  }
  clearAlert("nostamp");

  const drift = [];
  for (const s of cfg.services) {
    const h = await health(s.health);
    if (!h.up) drift.push({ s, why: `unreachable (${h.error})` });
    else if (h.build_time !== stamp) drift.push({ s, why: `running ${h.build_time ?? "unstamped"}, disk ${stamp}` });
  }
  if (up.behind) drift.push({ s: { unit: "deploy-clone" }, why: `${REPO} at ${up.behind.local.slice(0, 12)} is behind ${up.behind.ref} ${up.behind.remote.slice(0, 12)}` });

  if (mode === "check" || dryRun) {
    if (drift.length === 0) { clearAlert("drift"); log(`self-deploy: check ok — all ${cfg.services.length} services on ${stamp}`); return 0; }
    const body = drift.map((d) => `${d.s.unit}: ${d.why}`).join("; ");
    alert("drift", "underwright build drift", body);
    log(`self-deploy: check drift — ${body}`);
    return 1;
  }

  if (drift.length === 0) { clearAlert("drift"); clearAlert("rollout"); log(`self-deploy: no-change — all ${cfg.services.length} services on ${stamp}`); return 0; }

  // A halted rollout stays halted for this stamp: continuing on the next timer
  // tick would finish a deploy whose validator already failed. A new build
  // (new stamp) or deleting the state's rollout entry resumes it.
  const halted = Object.keys(alertState()).find((k) => k.startsWith(`rollout:${stamp}:`));
  if (halted) {
    log(`self-deploy: rollout-halted for ${stamp} (${halted.split(":").pop()} failed earlier; push a fix or clear ${join(STATE_DIR, "alerts.json")})`);
    return 1;
  }
  clearAlert("rollout");

  // Rolling restart in config order (leader first). Stop at the first failure
  // so later services keep running the previous build.
  const restarted = [];
  for (const { s } of drift) {
    log(`restarting ${s.unit} -> ${stamp}`);
    if (spawnSync(SYSTEMCTL, [SCOPE, "restart", s.unit], { stdio: "inherit" }).status !== 0) {
      return rolloutFailed(s, `systemctl restart failed`, restarted, stamp);
    }
    const w = await waitForStamp(s.health, stamp);
    if (!w.ok) return rolloutFailed(s, `did not report build ${stamp} within ${HEALTH_TIMEOUT_MS / 1000}s: ${w.detail}`, restarted, stamp);
    if (s.validate) {
      log(`validating ${s.unit}: ${s.validate}`);
      if (!sh(s.validate, { UW_UNIT: s.unit, UW_HEALTH_URL: s.health, UW_BUILD_TIME: stamp })) {
        return rolloutFailed(s, `post-restart validator failed: ${s.validate}`, restarted, stamp);
      }
    }
    restarted.push(s.unit);
    log(`${s.unit} on ${stamp}${s.validate ? " (validated)" : ""}`);
  }
  clearAlert("drift");
  log(`self-deploy: deployed ${stamp} — restarted ${restarted.join(", ")}`);
  return 0;
}

function rolloutFailed(s, why, restarted, stamp) {
  const pending = cfg.services.map((x) => x.unit).filter((u) => u !== s.unit && !restarted.includes(u));
  alert(`rollout:${stamp}:${s.unit}`, "self-deploy rollout halted", `${s.unit} ${why}. Restarted OK: ${restarted.join(", ") || "none"}. Not touched: ${pending.join(", ") || "none"}.`);
  log(`self-deploy: rollout-failed at ${s.unit} — ${why}`);
  return 1;
}

main().then((code) => process.exit(code), (error) => { log(`self-deploy: error ${error.stack ?? error}`); process.exit(1); });
