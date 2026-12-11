#!/usr/bin/env node
/** gh-274: verify a sqlite→Lakebase/Postgres board migration.
 *
 *  For every table present on both sides (minus SQLite-only tables, same
 *  rule as sqlite-to-pg.mjs) compares row counts and primary-key coverage:
 *  every source key must exist in the target. Target may be AHEAD of source
 *  (writes after cutover) but never behind. Prints PASS/FAIL per table and
 *  exits non-zero on any FAIL. Read-only on both sides.
 *
 *  Usage (after npm run build):
 *    UNDERWRIGHT_DB=./underwright.db DATABASE_URL=postgres://... \
 *      [UW_PG_TOKEN_CMD="uw-pg-token <project> <profile>"] \
 *      node scripts/verify-sqlite-pg.mjs [--json out.json] [--skip-keys events]
 *
 *  Run before cutover (expect equal after a final --upsert catch-up copy)
 *  and keep the --json output as the counts-before/after evidence. */
import Database from "better-sqlite3";
import postgres from "postgres";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { verifyMigrationCounts } from "../dist/store-select.js";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const jsonOut = opt("--json");
const skipKeys = new Set((opt("--skip-keys") ?? "").split(",").filter(Boolean));

const dbPath = process.env.UNDERWRIGHT_DB || "underwright.db";
const url = process.env.DATABASE_URL;
if (!url) { console.error("FAIL: DATABASE_URL is required"); process.exit(2); }
const tokenCmd = process.env.UW_PG_TOKEN_CMD;
const password = tokenCmd
  ? execFileSync("/bin/sh", ["-c", tokenCmd], { encoding: "utf8", timeout: 30000 }).trim()
  : undefined;

const SQLITE_ONLY = /^(search_idx.*|sqlite_.*|github_status|cp_leader|code_.*|sprints|agent_keys)$/;
const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 30000 });
const sql = postgres(url, { max: 2, idle_timeout: 20, onnotice: () => {}, ...(password ? { password } : {}) });
const q = (n) => `"${n.replace(/"/g, '""')}"`;

try {
  const pgTables = new Set((await sql`SELECT table_name FROM information_schema.tables WHERE table_schema='public'`).map((r) => r.table_name));
  const liteTables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  const pkRows = await sql`
    SELECT kcu.table_name, kcu.column_name FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_name = kcu.table_name
    WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public' ORDER BY kcu.ordinal_position`;
  const pk = {};
  for (const r of pkRows) (pk[r.table_name] ??= []).push(r.column_name);

  const rows = [];
  for (const table of liteTables.filter((t) => pgTables.has(t) && !SQLITE_ONLY.test(t)).sort()) {
    const source = Number(sqlite.prepare(`SELECT COUNT(*) c FROM ${q(table)}`).get().c);
    const target = Number((await sql.unsafe(`SELECT COUNT(*)::bigint AS c FROM ${q(table)}`))[0].c);
    const row = { table, source, target };
    const keys = pk[table];
    if (keys && !skipKeys.has(table) && source > 0) {
      // Key coverage in chunks: every source PK must exist in the target.
      const targetKeys = new Set();
      for (const r of await sql.unsafe(`SELECT ${keys.map(q).join(",")} FROM ${q(table)}`)) targetKeys.add(keys.map((k) => String(r[k])).join("\u0000"));
      let missing = 0;
      for (const r of sqlite.prepare(`SELECT ${keys.map(q).join(",")} FROM ${q(table)}`).iterate()) {
        if (!targetKeys.has(keys.map((k) => String(r[k])).join("\u0000"))) missing += 1;
      }
      row.missing_keys = missing;
    }
    rows.push(row);
  }
  const onlyLite = liteTables.filter((t) => !pgTables.has(t) && !SQLITE_ONLY.test(t));

  const result = verifyMigrationCounts(rows);
  for (const t of result.tables) {
    console.log(`${t.pass ? "PASS" : "FAIL"}: ${t.table} source=${t.source} target=${t.target}${t.missing_keys !== undefined ? ` missing_keys=${t.missing_keys}` : ""} — ${t.reason}`);
  }
  for (const t of onlyLite) console.log(`FAIL: ${t} exists in SQLite but has no Postgres table — data would be stranded`);
  const pass = result.pass && onlyLite.length === 0;
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ at: new Date().toISOString(), sqlite: dbPath, pass, tables: result.tables, sqlite_only_unported: onlyLite }, null, 2));
  console.log(pass ? "PASS: migration verified" : "FAIL: migration incomplete");
  process.exitCode = pass ? 0 : 1;
} finally {
  sqlite.close();
  await sql.end();
}
