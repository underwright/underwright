#!/usr/bin/env node
// gh-623 validation: scripts/uw-self-deploy.mjs rolls new deploy-branch builds
// out to every service sharing the clone, validates each, and alerts on drift
// or failure instead of half-deploying.
//
// Self-contained fixture — needs only git + node 18+, no systemd, no network:
//   * a bare origin + deploy clone tracking branch `deploy/test`;
//   * a stub build that stamps dist/build-info.json (or fails on demand,
//     after scribbling a partial dist);
//   * three fake services (leader + two boards) whose /health reports the
//     stamp they "loaded" at their last restart;
//   * a fake systemctl whose restart reloads the unit's stamp from disk;
//   * an alert_command that appends to alerts.log.
// Cases (PASS/FAIL each, exit 1 on any FAIL):
//   1 positive  new commit → all three services restarted leader-first, all
//               /health.build_time == new disk stamp, each validator ran.
//   2 negative  rerun with nothing new → no restart, exit 0.
//   3 negative  watcher not running: new commit lands → `check` alerts drift
//               (clone behind branch), services untouched, exit 1.
//   4 negative  one service stale in memory → `check` alerts drift naming it.
//   5 positive  `deploy` heals 3+4 → all on the new stamp, `check` clean.
//   6 negative  failed build → no restart, services stay on old stamp, dist
//               and checkout restored, build alert emitted; rerun suppresses
//               the duplicate alert.
//   7 negative  leader validator fails → rollout halts, boards keep the old
//               build, rollout alert emitted; the next run stays halted.
// Teardown: temp dir removed and fake servers closed on exit.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, chmodSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "uw-self-deploy.mjs");
const TMP = mkdtempSync(join(tmpdir(), "uw-validate-623-"));
const REPO = join(TMP, "repo"), SEED = join(TMP, "seed"), SVC = join(TMP, "svc");
mkdirSync(SVC);
let failures = 0;
const check = (name, ok, detail = "") => {
  if (ok) console.log(`PASS ${name}`);
  else { failures++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

// ---- git fixture -----------------------------------------------------------
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "v", GIT_AUTHOR_EMAIL: "v@v", GIT_COMMITTER_NAME: "v", GIT_COMMITTER_EMAIL: "v@v" };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git(TMP, "init", "-q", "--bare", "origin.git");
git(TMP, "clone", "-q", join(TMP, "origin.git"), "seed");
git(SEED, "checkout", "-q", "-b", "deploy/test");
writeFileSync(join(SEED, ".gitignore"), "dist/\n");
writeFileSync(join(SEED, "v"), "0\n");
git(SEED, "add", ".");
git(SEED, "commit", "-qm", "init");
git(SEED, "push", "-q", "origin", "deploy/test");
git(TMP, "clone", "-q", "-b", "deploy/test", join(TMP, "origin.git"), "repo");
let bumps = 0;
const pushCommit = () => {
  writeFileSync(join(SEED, "v"), `${++bumps}\n`);
  git(SEED, "commit", "-qam", `bump ${bumps}`);
  git(SEED, "push", "-q", "origin", "deploy/test");
  return git(SEED, "rev-parse", "HEAD");
};

// Stub build: fails (after a partial write) when $TMP/failbuild exists.
const FAILBUILD = join(TMP, "failbuild");
const BUILD = `mkdir -p dist && if [ -f "${FAILBUILD}" ]; then echo partial > dist/build-info.json; exit 1; fi; ` +
  `node -e 'require("fs").writeFileSync("dist/build-info.json", JSON.stringify({build_time:new Date().toISOString()}))'`;
execFileSync("sh", ["-c", BUILD], { cwd: REPO });
const diskStamp = () => { try { return JSON.parse(readFileSync(join(REPO, "dist/build-info.json"), "utf8")).build_time; } catch { return null; } };

// ---- fake services + systemctl --------------------------------------------
const UNITS = ["underwright-standby.service", "underwright-aura-board.service", "underwright-kraftina-board.service"];
const stampFile = (u) => join(SVC, `${u}.json`);
const running = (u) => { try { return JSON.parse(readFileSync(stampFile(u), "utf8")).build_time; } catch { return null; } };
for (const u of UNITS) writeFileSync(stampFile(u), readFileSync(join(REPO, "dist/build-info.json")));
const servers = [];
const ports = await Promise.all(UNITS.map((u) => new Promise((ok) => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, version: "0.0.0", build_time: running(u) }));
  });
  servers.push(srv);
  srv.listen(0, "127.0.0.1", () => ok(srv.address().port));
})));
const ORDER = join(TMP, "order.log");
const SYSTEMCTL = join(TMP, "systemctl");
writeFileSync(SYSTEMCTL, `#!/bin/sh
# fake: systemctl --user restart UNIT → unit reloads the on-disk stamp
[ "$2" = restart ] || exit 0
echo "$3" >> "${ORDER}"
cp "${REPO}/dist/build-info.json" "${SVC}/$3.json"
`);
chmodSync(SYSTEMCTL, 0o755);

const ALERTS = join(TMP, "alerts.log"), VALIDATED = join(TMP, "validated.log"), FAILVALIDATE = join(TMP, "failvalidate");
const CONFIG = join(TMP, "self-deploy.json");
writeFileSync(CONFIG, JSON.stringify({
  repo: REPO, branch: "deploy/test", build: BUILD, scope: "--user", health_timeout_s: 5,
  services: UNITS.map((u, i) => ({
    unit: u, health: `http://127.0.0.1:${ports[i]}/health`,
    validate: `[ ! -f "${FAILVALIDATE}.$UW_UNIT" ] && node -e 'fetch(process.env.UW_HEALTH_URL).then(r=>r.json()).then(b=>process.exit(b.build_time===process.env.UW_BUILD_TIME?0:1),()=>process.exit(1))' && echo "$UW_UNIT $UW_BUILD_TIME" >> "${VALIDATED}"`,
  })),
  alert_command: `echo "$UW_ALERT_KEY|$UW_ALERT_TITLE|$UW_ALERT_BODY" >> "${ALERTS}"`,
}));

const run = (mode) => new Promise((ok) => {
  const child = spawn(process.execPath, [SCRIPT, mode, "--config", CONFIG], {
    env: { ...gitEnv, SYSTEMCTL, UW_NO_LOGGER: "1", UW_SELF_DEPLOY_STATE: join(TMP, "state"), UNDERWRIGHT_MCP_URL: "" },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  child.on("close", (code) => ok({ code, out }));
});
const lines = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean) : []);
const reset = (...files) => files.forEach((f) => rmSync(f, { force: true }));
const allOn = (stamp) => UNITS.every((u) => running(u) === stamp);
const show = (r) => r.out.trim().split("\n").slice(-4).join(" | ");

try {
  // 1 positive: new commit rolls out leader-first and validates every service.
  const old1 = diskStamp();
  const sha1 = pushCommit();
  await new Promise((r) => setTimeout(r, 5));
  let r = await run("deploy");
  const s1 = diskStamp();
  check("1 deploy: exit 0", r.code === 0, show(r));
  check("1 deploy: clone fast-forwarded", git(REPO, "rev-parse", "HEAD") === sha1);
  check("1 deploy: new stamp built", s1 && s1 !== old1, `${old1} -> ${s1}`);
  check("1 deploy: all /health.build_time == new stamp", allOn(s1), UNITS.map(running).join(","));
  check("1 deploy: restart order leader first", lines(ORDER).join(",") === UNITS.join(","), lines(ORDER).join(","));
  check("1 deploy: validator ran for each service", lines(VALIDATED).length === 3 && lines(VALIDATED).every((l) => l.endsWith(s1)), lines(VALIDATED).join(";"));
  check("1 deploy: no alerts", lines(ALERTS).length === 0, lines(ALERTS).join(";"));

  // 2 negative: nothing new → nothing restarted.
  reset(ORDER, VALIDATED);
  r = await run("deploy");
  check("2 rerun: exit 0 + no-change", r.code === 0 && /no-change/.test(r.out), show(r));
  check("2 rerun: no restarts", lines(ORDER).length === 0, lines(ORDER).join(","));

  // 3 negative: watcher dead, new commit lands → check alerts drift, touches nothing.
  const sha3 = pushCommit();
  r = await run("check");
  check("3 check behind: exit 1", r.code === 1, show(r));
  check("3 check behind: drift alert names clone", lines(ALERTS).some((l) => l.startsWith("drift|") && l.includes("deploy-clone") && l.includes(sha3.slice(0, 12))), lines(ALERTS).join(";"));
  check("3 check behind: no restart, no pull", lines(ORDER).length === 0 && git(REPO, "rev-parse", "HEAD") === sha1 && allOn(s1));

  // 4 negative: one board stale in memory (the Dec 9 incident) → check names it.
  reset(ALERTS, join(TMP, "state/alerts.json"));
  writeFileSync(stampFile(UNITS[1]), JSON.stringify({ build_time: "2026-12-09T00:00:00.000Z" }));
  r = await run("check");
  check("4 check stale: exit 1", r.code === 1, show(r));
  check("4 check stale: drift alert names stale board", lines(ALERTS).some((l) => l.startsWith("drift|") && l.includes(UNITS[1]) && l.includes("2026-12-09")), lines(ALERTS).join(";"));

  // 5 positive: deploy heals both kinds of drift; check is then clean.
  reset(ALERTS, ORDER, VALIDATED);
  await new Promise((r) => setTimeout(r, 5));
  r = await run("deploy");
  const s5 = diskStamp();
  check("5 heal: exit 0", r.code === 0, show(r));
  check("5 heal: pulled + all on new stamp", git(REPO, "rev-parse", "HEAD") === sha3 && s5 !== s1 && allOn(s5), UNITS.map(running).join(","));
  r = await run("check");
  check("5 heal: check clean", r.code === 0 && /check ok/.test(r.out), show(r));

  // 6 negative: failed build → nothing restarted, dist + checkout restored, alert once.
  reset(ALERTS, ORDER, VALIDATED);
  writeFileSync(FAILBUILD, "");
  const sha6 = pushCommit();
  r = await run("deploy");
  check("6 bad build: exit 1", r.code === 1, show(r));
  check("6 bad build: no restarts, services stay on old stamp", lines(ORDER).length === 0 && allOn(s5), UNITS.map(running).join(","));
  check("6 bad build: dist restored to previous build", diskStamp() === s5, String(diskStamp()));
  check("6 bad build: checkout reset to last good commit", git(REPO, "rev-parse", "HEAD") === sha3);
  check("6 bad build: build alert emitted", lines(ALERTS).filter((l) => l.startsWith(`build:${sha6}|`)).length === 1, lines(ALERTS).join(";"));
  r = await run("deploy");
  check("6 bad build: rerun still fails, alert deduplicated", r.code === 1 && lines(ALERTS).length === 1, lines(ALERTS).join(";"));
  reset(FAILBUILD);

  // 7 negative: leader validator fails → rollout halts before the boards.
  reset(ALERTS, ORDER, VALIDATED);
  writeFileSync(`${FAILVALIDATE}.${UNITS[0]}`, "");
  await new Promise((r) => setTimeout(r, 5));
  r = await run("deploy");
  const s7 = diskStamp();
  check("7 bad validate: exit 1 + rollout-failed", r.code === 1 && /rollout-failed at underwright-standby/.test(r.out), show(r));
  check("7 bad validate: only leader restarted", lines(ORDER).join(",") === UNITS[0], lines(ORDER).join(","));
  check("7 bad validate: boards keep old build", s7 !== s5 && running(UNITS[1]) === s5 && running(UNITS[2]) === s5, UNITS.map(running).join(","));
  check("7 bad validate: rollout alert lists untouched boards", lines(ALERTS).some((l) => l.startsWith("rollout:") && l.includes(UNITS[1]) && l.includes(UNITS[2])), lines(ALERTS).join(";"));

  // 7b negative: the next timer tick must not finish the halted rollout.
  reset(ORDER);
  r = await run("deploy");
  check("7b halted: rerun exits 1 + rollout-halted", r.code === 1 && /rollout-halted/.test(r.out), show(r));
  check("7b halted: boards still not restarted", lines(ORDER).length === 0 && running(UNITS[1]) === s5 && running(UNITS[2]) === s5, lines(ORDER).join(","));
} finally {
  servers.forEach((s) => s.close());
  rmSync(TMP, { recursive: true, force: true });
}
console.log(failures ? `FAIL validate-self-deploy: ${failures} failure(s)` : "PASS validate-self-deploy: all cases");
process.exit(failures ? 1 : 0);
