/** gh-737 post-deploy validation: a Postgres 40P01 must not exit the leader.
 *
 *  Positive: an instrumented transaction that deadlocks once is retried to
 *    completion; the retry is tagged with its operation.
 *  Positive: renameTask takes LOCK node_workers, task_dependencies (canonical
 *    order) before any write — the inversion against nodeTransaction is gone.
 *  Negative: an HTTP route that rethrows 40P01 answers 503 (other errors 500)
 *    and produces NO unhandled rejection; the process guard swallows a
 *    floating 40P01 but still rethrows a non-transient bug.
 *  Optional (UNDERWRIGHT_TEST_DATABASE_URL = scratch Postgres, NOT the live
 *    board): a server-raised 40P01 inside PgStore's own transaction is retried
 *    and the store stays usable. Skipped (reported, not failed) without a URL.
 *
 *  Hermetic otherwise — drives dist/ modules with fakes. No live board.
 *  Run: node scripts/validate-gh-737.mjs  (after npm run build). */
import { createServer } from "node:http";
import { EventEmitter } from "node:events";

const { pgInstrumented, PgStore } = await import("../dist/pstore.js");
const { withPgOperation, installPgRejectionGuard } = await import("../dist/pg-ops.js");
const { guardedListener } = await import("../dist/http-guard.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};
const unhandled = [];
process.on("unhandledRejection", r => unhandled.push(r));
const deadlock = () => Object.assign(new Error("deadlock detected"), { code: "40P01" });
const logs = [];
const realError = console.error;
console.error = (...a) => logs.push(a.join(" "));

// ---- positive: transaction retried on 40P01 ------------------------------
{
  let attempts = 0;
  const fake = Object.assign(() => Promise.resolve([]), {
    begin: async fn => { attempts++; if (attempts === 1) throw deadlock(); return fn(fake); },
  });
  const out = await withPgOperation("syncIssues", () => pgInstrumented(fake).begin(async () => "ok")).catch(e => e);
  check("positive: deadlocked transaction retried to completion", out === "ok" && attempts === 2, `attempts=${attempts}`);
  check("positive: retry names its operation", logs.some(l => l.includes("40P01 in syncIssues")), logs.find(l => l.includes("40P01")) ?? "no log");
}

// ---- positive: renameTask lock order --------------------------------------
{
  const calls = [];
  const sql = Object.assign(() => Promise.resolve([]), {
    unsafe: q => { calls.push(q); return Promise.resolve(calls.filter(c => c.startsWith("SELECT id FROM tasks")).length === 1 && q.startsWith("SELECT id FROM tasks") ? [{ id: "old" }] : []); },
    json: v => v,
  });
  sql.begin = async fn => fn(sql);
  const store = Reflect.construct(PgStore, [sql]);
  store.log = async () => {};
  await store.renameTask("old", "new", "validator");
  check("positive: renameTask locks node_workers before task_dependencies first",
    calls[0] === "LOCK TABLE node_workers, task_dependencies IN SHARE ROW EXCLUSIVE MODE", calls[0]);
}

// ---- negative: escaped 40P01 on an HTTP route -----------------------------
{
  const server = createServer(guardedListener(async req => {
    if (req.url === "/deadlock") throw deadlock();
    throw new Error("boom");
  }));
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const a = await fetch(`http://127.0.0.1:${port}/deadlock`);
  const b = await fetch(`http://127.0.0.1:${port}/other`);
  await new Promise(r => server.close(r));
  await new Promise(r => setTimeout(r, 20));
  check("negative: route rethrowing 40P01 → 503 retry-after", a.status === 503 && a.headers.get("retry-after") === "1", `status=${a.status}`);
  check("negative: non-transient route error → 500", b.status === 500, `status=${b.status}`);
  check("negative: no unhandled rejection escaped", unhandled.length === 0, `${unhandled.length} unhandled`);
}

// ---- negative: process guard ----------------------------------------------
{
  const proc = new EventEmitter();
  installPgRejectionGuard(proc);
  let swallowed = true;
  try { proc.emit("unhandledRejection", deadlock()); } catch { swallowed = false; }
  check("negative: floating 40P01 swallowed by guard", swallowed);
  let rethrown = false;
  try { proc.emit("unhandledRejection", new TypeError("bug")); } catch { rethrown = true; }
  check("negative: non-transient floating rejection still fails fast", rethrown);
}

// ---- optional: real Postgres ----------------------------------------------
const url = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (!url) {
  console.log("SKIP: real-Postgres case (set UNDERWRIGHT_TEST_DATABASE_URL to a scratch database)");
} else {
  const store = await PgStore.connect(url);
  try {
    let attempts = 0;
    const out = await withPgOperation("dispatch", () => store.sql.begin(async sql => {
      if (++attempts === 1) await sql.unsafe("DO $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '40P01'; END $$");
      return "recovered";
    })).catch(e => e);
    check("positive(pg): server-raised 40P01 retried inside PgStore transaction", out === "recovered" && attempts === 2, `attempts=${attempts}`);
    const ids = await store.listTaskIds("open").catch(e => e);
    check("positive(pg): store usable after injected deadlock", Array.isArray(ids));
  } finally { await store.close(); }
}

console.error = realError;
console.log(failures ? `FAIL: ${failures} check(s) failed` : "PASS: all gh-737 checks");
process.exit(failures ? 1 : 0);
