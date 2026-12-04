/** gh-253 post-deploy validation: HTTP serve wedge hardening.
 *  Positive: /health answers fast in normal operation; board() over 150
 *  chained tasks is a bounded batch (not the old N+1 burst).
 *  Negative: when the loop is wedged synchronously /health stalls, the
 *  watchdog names the stall window on stderr (the log line a postmortem
 *  needs), and the server recovers afterwards.
 *  Exits non-zero on any failure. */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";

const { SqliteStore } = await import("../dist/store.js");
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh253-"));
const db = join(dir, "board.db");
process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");

// ---- positive: batched board is fast at scale ------------------------------
{
  const store = new SqliteStore(db);
  const ids = [];
  for (let i = 0; i < 150; i++) ids.push(store.createTask({ title: `t${i}` }).id);
  for (let i = 1; i < 150; i++) store.updateTask(ids[i], { blocked_by: [ids[i - 1]] }, "validate");
  const t0 = Date.now();
  const board = store.board();
  const ms = Date.now() - t0;
  const t1 = board.tasks.find(r => r.id === ids[1]);
  check("positive: board() over 150 chained tasks preserves dependency shape",
    t1?.blocked_by?.[0] === ids[0] && t1?.unfinished_blockers?.[0] === ids[0] && t1?.status === "blocked");
  check("positive: batched board() over 150 chained tasks is fast (no N+1 burst)", ms < 500, `${ms}ms`);
  store.close();
}

// ---- wedge behavior: a child serve process wedges itself -------------------
async function freePort() {
  const s = createServer();
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise(r => s.close(r));
  return p;
}
const port = await freePort();
const childCode = `
  import { serveHttp } ${'from'} "/home/alan/code/underwright-gh-253/dist/server.js";
  await serveHttp(${JSON.stringify(db)}, "127.0.0.1", ${port}, undefined, {});
  console.log("child-ready");
  setTimeout(() => {
    const end = Date.now() + 2500;
    while (Date.now() < end) {}
  }, 1500);
`;
const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
  env: { ...process.env, UNDERWRIGHT_LOOP_STALL_MS: "200", UNDERWRIGHT_LOOP_CHECK_MS: "200", UNDERWRIGHT_TELEMETRY: "off" },
  stdio: ["ignore", "pipe", "pipe"],
});
let childErr = "";
child.stderr.on("data", d => childErr += d);
let readyAt = 0;
await new Promise((resolve, reject) => {
  const to = setTimeout(() => reject(new Error("child never became ready")), 10000);
  child.stdout.on("data", d => { if (String(d).includes("child-ready") && !readyAt) { readyAt = Date.now(); clearTimeout(to); resolve(); } });
});
const sinceReady = () => Date.now() - readyAt;
// the child wedges itself at ready+1500ms for 2500ms (ends at ready+4000ms)

async function health(ms) {
  const t0 = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(ms) });
    return { ok: res.ok, ms: Date.now() - t0 };
  } catch {
    return { ok: false, ms: Date.now() - t0, timeout: true };
  }
}

// positive: healthy server answers fast
const h1 = await health(2000);
check("positive: /health answers fast in normal operation", h1.ok && h1.ms < 1000, `${h1.ms}ms`);

// negative: land inside the wedge window — the request cannot be answered
// while the single thread busy-wedges, so it hits the client timeout.
const waitToWedge = 1700 - sinceReady();
if (waitToWedge > 0) await new Promise(r => setTimeout(r, waitToWedge));
const h2 = await health(800);
check("negative: /health stalls while the loop is wedged", !h2.ok || h2.ms >= 700, `ms=${h2.ms} timeout=${Boolean(h2.timeout)}`);

// after the wedge ends (ready+4000ms) the server recovers
const waitToRecovery = 4300 - sinceReady();
if (waitToRecovery > 0) await new Promise(r => setTimeout(r, waitToRecovery));
const h3 = await health(3000);
check("positive: /health recovers after the wedge ends", h3.ok, `${h3.ms}ms`);

// watchdog: stderr names the stall window
check("negative: watchdog logged the stall with drift/p99 attribution", /event-loop stall: drift=\d+ms/.test(childErr),
  (childErr.match(/event-loop[^\n]*/) ?? ["<none>"])[0].slice(0, 100));

child.kill("SIGKILL");
rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILURES` : "\nALL PASS");
process.exit(failures ? 1 : 0);
