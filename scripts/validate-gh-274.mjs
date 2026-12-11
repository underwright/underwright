#!/usr/bin/env node
/** gh-274 post-deploy validation: declared store selection + migration verifier.
 *  Requires: npm run build (reads dist/). Hermetic by default — no DB, no server.
 *  Positive: UNDERWRIGHT_STORE=postgres + DATABASE_URL selects Postgres with a
 *    credential-free location; verifier passes equal/ahead tables.
 *  Negative: declared postgres without DATABASE_URL and declared sqlite with
 *    DATABASE_URL both refuse (no silent split-brain); verifier fails behind /
 *    missing-key tables.
 *  Optional live probe: UW_VALIDATE_URL=http://host:8741 checks /health reports
 *    store.backend=postgres and store.declared=true (the Lakebase cutover state).
 *  Full data verification per board: scripts/verify-sqlite-pg.mjs (needs DB creds). */
const { resolveStoreSelection, verifyMigrationCounts } = await import("../dist/store-select.js");
const { openStore } = await import("../dist/store.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};
const PG = "postgres://u:s3cret@lakebase.example/uw";

const pos = resolveStoreSelection({ UNDERWRIGHT_STORE: "postgres", DATABASE_URL: PG }, "x.db");
check("positive: declared postgres selects postgres", pos.ok && pos.backend === "postgres" && pos.declared === true);
check("positive: self-reported location carries no secret", pos.ok && !pos.location.includes("s3cret"), pos.ok ? pos.location : "");
check("negative: declared postgres without DATABASE_URL refuses", resolveStoreSelection({ UNDERWRIGHT_STORE: "postgres" }, "x.db").ok === false);
check("negative: declared sqlite with DATABASE_URL refuses (split-brain)", resolveStoreSelection({ UNDERWRIGHT_STORE: "sqlite", DATABASE_URL: PG }, "x.db").ok === false);

{
  const prev = { s: process.env.UNDERWRIGHT_STORE, u: process.env.DATABASE_URL };
  process.env.UNDERWRIGHT_STORE = "postgres"; delete process.env.DATABASE_URL;
  let threw = false;
  try { await openStore(":memory:"); } catch (e) { threw = /refusing to fall back/.test(String(e)); }
  if (prev.s === undefined) delete process.env.UNDERWRIGHT_STORE; else process.env.UNDERWRIGHT_STORE = prev.s;
  if (prev.u !== undefined) process.env.DATABASE_URL = prev.u;
  check("negative: openStore never silently opens SQLite when postgres is declared", threw);
}

check("positive: verifier passes equal + ahead tables", verifyMigrationCounts([{ table: "tasks", source: 3, target: 3, missing_keys: 0 }, { table: "events", source: 5, target: 7 }]).pass === true);
check("negative: verifier fails a table behind source", verifyMigrationCounts([{ table: "tasks", source: 3, target: 2 }]).pass === false);
check("negative: verifier fails missing keys at equal counts", verifyMigrationCounts([{ table: "node_tokens", source: 3, target: 3, missing_keys: 1 }]).pass === false);

if (process.env.UW_VALIDATE_URL) {
  try {
    const h = await (await fetch(new URL("/health", process.env.UW_VALIDATE_URL))).json();
    check("live: /health reports store backend=postgres declared=true", h.store?.backend === "postgres" && h.store?.declared === true, JSON.stringify(h.store));
  } catch (e) { check("live: /health reachable", false, String(e)); }
}

console.log(failures ? `FAIL: ${failures} check(s) failed` : "PASS: all gh-274 checks passed");
process.exit(failures ? 1 : 0);
