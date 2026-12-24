#!/usr/bin/env node
// gh-682 validator — per-query error logging on the PG path + per-item error
// isolation in the github sync loops.
//
// Positive: an instrumented sql handle that succeeds logs nothing and
//   returns rows; .unsafe and tagged-template forms both work.
// Negative A: a failing query is logged once with code + truncated SQL and
//   the error reaches the caller unchanged (rethrows).
// Negative B: a syncPRs/syncIssues pass whose store throws on one item still
//   processes the remaining items and reports errors[] — the pre-fix failure
//   mode was a silent mid-pass abort (live: gh-679's review spawn stranded).
//
// Self-contained: uses a real SqliteStore in tmpdir + stub sql objects — no
// PG server, no network. Run from repo root after `npm run build`:
//   node scripts/validate-db-error-logging.mjs
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); cond ? pass++ : fail++; };
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uw-682-")); dirs.push(d); return d; };

const lines = [];
const origErr = console.error;
console.error = (...a) => { lines.push(a.join(" ")); };
process.env.UNDERWRIGHT_POLICY = join(tmp(), "no-policy.json");   // DEFAULT_POLICY: dispatch off, no automerge

try {
  const { pgInstrumented } = await import(new URL("../dist/pstore.js", import.meta.url));
  const { SqliteStore } = await import(new URL("../dist/store.js", import.meta.url));
  const { syncIssues, syncPRs } = await import(new URL("../dist/github.js", import.meta.url));

  // -- positive: successful instrumented calls return rows, log nothing -----
  const good = (() => Promise.resolve([{ n: 1 }]));
  good.unsafe = () => Promise.resolve([{ n: 2 }]);
  const wrapped = pgInstrumented(good);
  ok("tagged-template call returns rows", (await wrapped`select 1`)[0].n === 1);
  ok("unsafe call returns rows", (await wrapped.unsafe("select 2"))[0].n === 2);
  ok("no error log on success", !lines.some(l => l.includes("pg query failed")));

  // -- negative A: failing query logs code + SQL, then rethrows --------------
  const boom = Object.assign(new Error("deadlock detected"), { code: "40P01" });
  const bad = (() => Promise.reject(boom));
  bad.unsafe = () => Promise.reject(boom);
  const wrappedBad = pgInstrumented(bad);
  let caught = null;
  try { await wrappedBad`update tasks set status='x' where id=${"gh-1"}`; } catch (e) { caught = e; }
  ok("error propagated to caller", caught === boom);
  let caught2 = null;
  try { await wrappedBad.unsafe("delete from tasks"); } catch (e) { caught2 = e; }
  ok("unsafe error propagated to caller", caught2 === boom);
  const failLines = lines.filter(l => l.includes("pg query failed"));
  ok("failure logged once per call", failLines.length === 2, `${failLines.length} lines`);
  ok("log carries PG code + tagged SQL", failLines[0]?.includes("40P01") && failLines[0]?.includes("update tasks set status='x' where id=$1"));
  ok("log carries unsafe SQL", failLines[1]?.includes("delete from tasks"));

  // -- negative B: mid-pass throw isolates; remaining items processed --------
  const store = new SqliteStore(join(tmp(), "t.db"));
  const issue = (n) => ({ number: n, title: `i${n}`, body: "", state: "OPEN", url: `https://github.com/o/r/issues/${n}`, labels: [] });
  const iRunner = (cmd) => {
    if (cmd.includes("--state open")) return [issue(1), issue(5), issue(9)];
    if (cmd.includes("--state closed")) return [];
    throw new Error("unexpected: " + cmd);
  };
  const throwing = new Proxy(store, {
    get(t, p, r) {
      if (p === "getTask") return (id) => { if (id === "gh-5") throw new Error("deadlock detected"); return t.getTask(id); };
      const v = Reflect.get(t, p, r);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const resI = await syncIssues(throwing, "o/r", "v", { runner: iRunner });
  ok("syncIssues imports items around the thrower", resI.imported === 2 && store.getTask("gh-1") && store.getTask("gh-9"));
  ok("syncIssues reports errors[]", resI.errors?.length === 1 && resI.errors[0].item === "issue-5");

  const pr = (n, b) => ({ number: n, title: `p${n}`, body: "", state: "OPEN", url: `https://github.com/o/r/pull/${n}`, labels: [], headRefName: b, headRefOid: "abc1234", baseRefName: "main", mergedAt: null });
  const pRunner = (cmd) => { if (cmd.startsWith("pr list")) return [pr(1, "feat/gh-1"), pr(2, "feat/gh-5"), pr(3, "feat/x")]; throw new Error("unexpected: " + cmd); };
  const resP = await syncPRs(throwing, "o/r", "v", { runner: pRunner });
  ok("syncPRs processes items around the thrower", resP.imported === 1 && store.getTask("pr-3") && store.getTask("gh-1").spec_ref === pr(1, "").url);
  ok("syncPRs reports errors[]", resP.errors?.length === 1 && resP.errors[0].item === "pr-2");
  store.close();
} finally {
  console.error = origErr;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
