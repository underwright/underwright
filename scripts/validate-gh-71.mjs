/** gh-71 post-deploy validation: stdio MCP writes no longer hit
 *  `database is locked` while the HTTP control plane sweeps.
 *
 *  Requires: `npm run build` (imports dist/). No network, no shared DB —
 *  everything runs on a throwaway seeded board in a temp dir (removed on
 *  exit). Optional arg: path to a COPY of a live underwright.db to time the
 *  sweeps against real data (never point it at the live file: sweeps write).
 *
 *  Positive: every sweeper step on a production-sized board finishes well
 *    under busy_timeout; a second connection (the stdio server) writes while
 *    a sweep tick runs and succeeds.
 *  Negative: a writer that really does hold the lock past the busy timeout
 *    still yields SQLITE_BUSY — the timeout is bounded, not an infinite hang.
 *  Exits non-zero on any failure. */
import { mkdtempSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { seedBoard } from "./bench-gh-71.mjs";

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh71-validate-"));
const db = join(dir, "board.db");
const policy = join(dir, "policy.json");
writeFileSync(policy, JSON.stringify({ dispatcher: { enabled: true, idle_minutes: 30, max_tasks_per_agent: 0 } }));
process.env.UNDERWRIGHT_POLICY = policy;

try {
  const { SqliteStore, SQLITE_BUSY_TIMEOUT_MS } = await import("../dist/store.js");
  if (process.argv[2]) copyFileSync(process.argv[2], db);
  else { new SqliteStore(db).close(); seedBoard(db, 1); }

  // ---- positive: each sweep step is short ---------------------------------
  const store = new SqliteStore(db);
  const steps = {
    sweepExpiredClaims: () => store.sweepExpiredClaims(),
    sweepIdleDispatches: () => store.sweepIdleDispatches(),
    sweepExpiredNodeJobs: () => store.sweepExpiredNodeJobs(),
    sweepClosedTaskJobs: () => store.sweepClosedTaskJobs(),
    reconcileInReview: () => store.reconcileInReview("sweeper"),
  };
  for (const [name, fn] of Object.entries(steps)) {
    const t0 = performance.now(); fn(); const ms = Math.round(performance.now() - t0);
    check(`positive: ${name} holds the write lock < 1000 ms (busy_timeout ${SQLITE_BUSY_TIMEOUT_MS} ms)`, ms < 1000, `${ms}ms`);
  }

  // ---- positive: concurrent writer succeeds during a sweep tick -----------
  // The worker is the stdio server: it loops claim-like writes on its own
  // connection while this thread runs sweep ticks.
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const Database = require("better-sqlite3");
    const db = new Database(workerData.db, { timeout: workerData.timeout });
    let ok = 0, busy = 0;
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      try {
        db.transaction(() => db.prepare("INSERT INTO messages (to_agent, from_agent, body) VALUES ('v','gh71-validate','ping')").run()).immediate();
        ok++;
      } catch (e) { if (String(e.code).startsWith("SQLITE_BUSY")) busy++; else throw e; }
    }
    parentPort.postMessage({ ok, busy });
  `, { eval: true, workerData: { db, timeout: SQLITE_BUSY_TIMEOUT_MS } });
  const done = new Promise((res, rej) => { worker.on("message", res); worker.on("error", rej); });
  const tickEnd = Date.now() + 2500;
  while (Date.now() < tickEnd) for (const fn of Object.values(steps)) fn();
  const { ok, busy } = await done;
  check("positive: concurrent writer never sees database is locked during sweeps", busy === 0 && ok > 0, `ok=${ok} busy=${busy}`);
  store.close();

  // ---- negative: a lock held past the timeout is still refused ------------
  const holder = new Database(db);
  holder.prepare("BEGIN IMMEDIATE").run();
  const waiter = new Database(db, { timeout: 200 });
  let code = "none";
  try { waiter.prepare("INSERT INTO messages (to_agent, from_agent, body) VALUES ('v','gh71-validate','x')").run(); }
  catch (e) { code = e.code; }
  holder.prepare("ROLLBACK").run();
  check("negative: writer blocked past its busy timeout gets SQLITE_BUSY (bounded wait)", String(code).startsWith("SQLITE_BUSY"), code);
  holder.close(); waiter.close();
} catch (error) {
  check("validator ran without crashing", false, String(error?.stack ?? error));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks PASS");
process.exit(failures ? 1 : 0);
