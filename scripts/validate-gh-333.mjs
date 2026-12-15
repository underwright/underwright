#!/usr/bin/env node
// gh-333 post-deploy/pre-merge validation: launch-agent jobs survive a daemon
// self-update, and every session-reset path is instrumented.
//
// Updater cases (fake systemctl + git fixture, no systemd needed):
//   1 positive: dist changed + active_attempts > 0  → "deferred", no restart
//   2 positive: dist changed + active_attempts = 0  → restarted
//   3 negative: deferral older than UW_UPDATE_MAX_DEFER_HOURS → forced restart
//   4 negative: unchanged dist + active_attempts > 0 → "no-change", no restart
//   5 negative: node status unavailable → restart proceeds (status unknown)
//
// Daemon cases (stub control plane + real runNode from dist):
//   6 positive: 401 on heartbeat/capabilities/poll each emit session.reauth
//               {source,status}; no canceled-backoff loop.exit is logged.
//   7 positive: 409 on /jobs/:id/renew emits session.reauth source=renew and
//               aborts the in-flight child.
//
// Requirements: `npm run build` first (cases 6-7 import dist). Prints
// PASS/FAIL per case and exits non-zero on any failure.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const UPDATE = join(ROOT, "scripts", "uw-node-update.sh");
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const TMP = mkdtempSync(join(tmpdir(), "uw-validate-333-"));
const sh = (script, env = {}) =>
  execFileSync("bash", ["-c", script], { env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- updater fixture --------------------------------------------------------
const SVC = join(TMP, "svc");
writeFileSync(join(TMP, "systemctl"), `#!/usr/bin/env bash
S="$FAKE_SVC_STATE"
args=("$@"); prop=""
for ((i=0;i<\${#args[@]};i++)); do [[ "\${args[$i]}" == -p ]] && prop="\${args[$((i+1))]}"; done
case " $* " in
  *" restart "*)
    echo $(( $(cat "$S/pid") + 1 )) > "$S/pid"; date +%s > "$S/start"; exit 0 ;;
  *" show "*)
    case "$prop" in
      ExecStart) echo "{ path=/usr/bin/node ; argv[]=/usr/bin/node $(cat "$S/cli") node run --config /x/node.json }" ;;
      ActiveEnterTimestamp) date -d "@$(cat "$S/start")" '+%a %Y-%m-%d %H:%M:%S %Z' ;;
    esac; exit 0 ;;
esac
exit 0
`);
sh(`
chmod +x "$TMP/systemctl"; mkdir -p "$SVC"
export GIT_AUTHOR_NAME=v GIT_AUTHOR_EMAIL=v@v GIT_COMMITTER_NAME=v GIT_COMMITTER_EMAIL=v@v
git init -q --bare "$TMP/origin.git"
git clone -q "$TMP/origin.git" "$TMP/seed" 2>/dev/null
cd "$TMP/seed" && git checkout -q -b uw-test && echo dist/ > .gitignore && echo 0 > v && git add . && git commit -qm init && git push -q origin uw-test
git clone -q -b uw-test "$TMP/origin.git" "$TMP/repo"
`, { TMP, SVC });

const REPO = join(TMP, "repo");
const pushCommit = () => sh(`cd "$TMP/seed" && echo "$RANDOM$RANDOM" > v && git commit -qam bump && git push -q origin uw-test`, { TMP });
const runUpdate = (extraEnv = {}) => {
  try {
    const out = sh(`"${UPDATE}" "${REPO}" underwright-node.service --user`, {
      UW_DEPLOY_BRANCH: "uw-test", UW_NO_LOGGER: "1",
      SYSTEMCTL: join(TMP, "systemctl"), FAKE_SVC_STATE: SVC,
      UW_BUILD_CMD: 'mkdir -p dist && echo x > dist/cli.js && node -e "console.log(JSON.stringify({build_time:new Date().toISOString(),n:Math.random()}))" > dist/build-info.json',
      UW_NODE_STATUS_CMD: `cat ${join(TMP, "status.json")}`,
      UW_DEFER_STATE: join(TMP, "deferred"),
      ...extraEnv,
    });
    return { rc: 0, out };
  } catch (e) { return { rc: e.status ?? 1, out: String(e.stdout ?? "") + String(e.stderr ?? "") }; }
};
const setAttempts = (n) => writeFileSync(join(TMP, "status.json"), JSON.stringify({ active_attempts: n }));
const pid = () => Number(readFileSync(join(SVC, "pid"), "utf8").trim());
const svcStartedAgo = (s) => { writeFileSync(join(SVC, "pid"), "1000"); writeFileSync(join(SVC, "start"), String(Math.floor(Date.now() / 1000) - s)); };

// Seed dist + service state.
sh(`cd "${REPO}" && mkdir -p dist && echo x > dist/cli.js && echo '{"build_time":"old"}' > dist/build-info.json`);
sh(`cd "${REPO}" && touch -d '-1 hour' dist/cli.js dist/build-info.json`);
writeFileSync(join(SVC, "cli"), join(REPO, "dist", "cli.js"));
svcStartedAgo(600);

// 1: dist delta + live attempts → deferred, pid unchanged
setAttempts(2); pushCommit();
let r = runUpdate();
check("1 updater defers restart while active_attempts=2", r.rc === 0 && pid() === 1000 && /restart-decision: deferred/.test(r.out), `pid=${pid()} out=${r.out.trim()}`);

// 2: attempts drain to 0 → restart happens
setAttempts(0); pushCommit();
r = runUpdate();
check("2 updater restarts once idle (active_attempts=0)", r.rc === 0 && pid() === 1001 && /restart-decision: updated\+restarted/.test(r.out), `pid=${pid()} out=${r.out.trim()}`);

// 3: deferral older than the max → forced restart despite live attempts
setAttempts(3);
writeFileSync(join(TMP, "deferred"), String(Math.floor(Date.now() / 1000) - 7 * 3600));
pushCommit();
r = runUpdate({ UW_UPDATE_MAX_DEFER_HOURS: "6" });
check("3 forced restart after UW_UPDATE_MAX_DEFER_HOURS", r.rc === 0 && pid() === 1002 && /forced after 6h/.test(r.out), `pid=${pid()} out=${r.out.trim()}`);

// 4: no dist delta → no-change even with live attempts
setAttempts(5);
r = runUpdate();
check("4 unchanged dist → no-change, no restart", r.rc === 0 && pid() === 1002 && /restart-decision: no-change/.test(r.out) && !/restarted/.test(r.out), `pid=${pid()} out=${r.out.trim()}`);

// 5: node status unavailable → restart proceeds (previous behaviour)
setAttempts(0); rmSync(join(TMP, "status.json"), { force: true });
pushCommit();
r = runUpdate();
check("5 status unavailable → restart proceeds (fail-open)", r.rc === 0 && pid() === 1003 && /active_attempts unknown/.test(r.out), `pid=${pid()} out=${r.out.trim()}`);

// --- daemon session.reauth cases --------------------------------------------
const { saveNodeCredential } = await import(join(ROOT, "dist", "node-client.js"));
const { runNode } = await import(join(ROOT, "dist", "node-run.js"));

const telLines = (dir) => {
  const f = join(dir, "telemetry.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
};

// 6: 401 on every loop endpoint → session.reauth from heartbeat/capabilities/poll
{
  const dir = mkdtempSync(join(TMP, "node-"));
  const plane = createServer((req, res) => {
    let b = ""; req.on("data", c => b += c);
    req.on("end", () => {
      if (req.url === "/nodes/v1/session") { res.writeHead(200, { "content-type": "application/json" }).end('{"session_id":"s1","policy":{}}'); return; }
      res.writeHead(401, { "content-type": "application/json" }).end('{"error":"session dead"}');
    });
  });
  await new Promise(r2 => plane.listen(0, "127.0.0.1", r2));
  const url = `http://127.0.0.1:${plane.address().port}`;
  saveNodeCredential({ version: 1, url, node_id: "node-x", token: `uw_node_${"0".repeat(64)}`, expires_at: new Date(Date.now() + 86400000).toISOString(), insecure_transport: true }, dir);
  const shutdown = new AbortController();
  const running = runNode({ dir, signal: shutdown.signal, heartbeatMs: 30, capabilitiesMs: 30, executor: async () => ({ status: "done", result: "x" }), probe: () => ({ protocol_version: 1, harnesses: [] }) });
  const deadline = Date.now() + 15000;
  let sources = new Set();
  while (Date.now() < deadline) {
    sources = new Set(telLines(dir).filter(l => l.name === "session.reauth").map(l => l.source));
    if (["heartbeat", "capabilities", "poll"].every(s => sources.has(s))) break;
    await sleep(50);
  }
  shutdown.abort(); await running.catch(() => undefined); plane.close();
  for (const src of ["heartbeat", "capabilities", "poll"])
    check(`6 session.reauth emitted for ${src} 401`, sources.has(src), `sources=${[...sources]}`);
  const canceledExits = telLines(dir).filter(l => l.name === "loop.exit" && /cancel|abort/i.test(String(l.error)));
  check("6 no canceled-backoff loop.exit logged", canceledExits.length === 0, JSON.stringify(canceledExits));
}

// 7: /renew 409 → session.reauth source=renew + in-flight child aborted
{
  const dir = mkdtempSync(join(TMP, "node-"));
  let polls = 0;
  const plane = createServer((req, res) => {
    let b = ""; req.on("data", c => b += c);
    req.on("end", () => {
      if (req.url === "/nodes/v1/session") { res.writeHead(200, { "content-type": "application/json" }).end('{"session_id":"s1","policy":{}}'); return; }
      if (req.url === "/nodes/v1/poll") {
        polls += 1;
        if (polls === 1) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            id: "job-1", attempt_id: "att-1", task_id: "t-1", lease_token: "lt",
            lease_expires: new Date(Date.now() + 600000).toISOString(),
            node_spec: { version: 1, kind: "run-script", payload: {} },
          }));
        } else res.writeHead(204).end();
        return;
      }
      if (req.url.endsWith("/renew")) { res.writeHead(409, { "content-type": "application/json" }).end('{"error":"lease lost"}'); return; }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise(r2 => plane.listen(0, "127.0.0.1", r2));
  const url = `http://127.0.0.1:${plane.address().port}`;
  saveNodeCredential({ version: 1, url, node_id: "node-x", token: `uw_node_${"0".repeat(64)}`, expires_at: new Date(Date.now() + 86400000).toISOString(), insecure_transport: true }, dir);
  let aborted = false;
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 60000, capabilitiesMs: 60000, renewMs: 30,
    executor: async (_job, signal) => {
      await new Promise(resolve => { signal?.aborted ? resolve() : signal?.addEventListener("abort", resolve, { once: true }); });
      aborted = true;
      return { status: "failed", result: "aborted" };
    },
    probe: () => ({ protocol_version: 1, harnesses: [] }),
  });
  const deadline = Date.now() + 15000;
  while (!aborted && Date.now() < deadline) await sleep(50);
  shutdown.abort(); await running.catch(() => undefined); plane.close();
  check("7 renew 409 aborts the in-flight child", aborted);
  check("7 session.reauth emitted for renew 409", telLines(dir).some(l => l.name === "session.reauth" && l.source === "renew" && l.status === 409));
}

rmSync(TMP, { recursive: true, force: true });
const failed = results.filter(r2 => !r2.ok);
console.log(failed.length ? `\n${failed.length} case(s) failed` : "\nAll cases passed");
process.exit(failed.length ? 1 : 0);
