#!/usr/bin/env node
// Velocity report — the weekly velocity digest (src/velocity.ts) printed on
// demand, plus board composition. Read-only. Requires: npm run build.
//
// Any board database works:
//   node scripts/velocity-report.mjs --db-url "postgres://user:pw@host/db" [--weeks 12]
//   node scripts/velocity-report.mjs --db path/to/underwright.db
// On the alandesktop HA leader, build the member-role URL from env:
//   source <(grep -E '^(DATABASE_URL|UNDERWRIGHT_HA_)' ~/.config/underwright/standby-ha.env | sed 's/^/export /')
//   node scripts/velocity-report.mjs   # uses DATABASE_URL + HA domain/instance/password env
import Database from "better-sqlite3";
import postgres from "postgres";
import { usageByTask } from "../dist/usage.js";
import { buildVelocity, formatVelocityDigest, MAX_VELOCITY_WEEKS, velocitySince } from "../dist/velocity.js";

const args = process.argv.slice(2);
const get = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : dflt; };
const WEEKS = Number(get("--weeks", 12));
if (!Number.isInteger(WEEKS) || WEEKS < 1 || WEEKS > MAX_VELOCITY_WEEKS) {
  console.error(`--weeks must be an integer from 1 to ${MAX_VELOCITY_WEEKS}`);
  process.exit(2);
}
const slug = v => String(v).toLowerCase().replace(/[^a-z0-9_]/g, "_");

const sqlitePath = get("--db");
let url = get("--db-url") ?? process.env.DATABASE_URL;
const domain = process.env.UNDERWRIGHT_HA_DOMAIN, instance = process.env.UNDERWRIGHT_HA_INSTANCE, rolePw = process.env.UNDERWRIGHT_HA_PASSWORD;
if (!url?.includes("@") || (domain && instance && rolePw && !new URL(url).password)) {
  if (domain && instance && rolePw && url) {
    const u = new URL(url);
    u.username = `uw_cp_${slug(domain)}_${slug(instance)}`;
    u.password = rolePw;
    url = u.toString();
  }
}
if (!url && !sqlitePath) { console.error("need --db, --db-url or DATABASE_URL (member-role URL, or admin URL + UNDERWRIGHT_HA_DOMAIN/INSTANCE/PASSWORD env)"); process.exit(2); }


// Queries run here rather than through a store: opening a store applies schema
// DDL, and a report must not write to the database it reads.
const nowMs = Date.now();
const since = velocitySince(nowMs, WEEKS);
const TASKS = "SELECT id, estimate, status, created_at FROM tasks";
const closuresSql = cutoff => `SELECT entity_id AS id, actor, created_at FROM events
  WHERE entity_type='task' AND action IN ('completed','status:done') AND ${cutoff} ORDER BY events.id`;
const JOBS = "SELECT task_id, result, result_metadata FROM jobs WHERE status IN ('done','failed') AND task_id IN";
let tasks, closures, jobs;
if (sqlitePath) {
  const db = new Database(sqlitePath, { readonly: true, fileMustExist: true });
  tasks = db.prepare(TASKS).all();
  closures = db.prepare(closuresSql("datetime(created_at) >= datetime(?)")).all(since);
  jobs = db.prepare(`${JOBS} (SELECT value FROM json_each(?))`).all(JSON.stringify(closures.map(c => c.id)));
  db.close();
} else {
  const sql = postgres(url, { max: 2 });
  try {
    tasks = await sql.unsafe(TASKS);
    closures = await sql.unsafe(closuresSql("created_at >= $1::timestamptz"), [since]);
    jobs = await sql.unsafe(`${JOBS} (SELECT jsonb_array_elements_text($1::text::jsonb))`, [JSON.stringify(closures.map(c => c.id))]);
  } finally { await sql.end(); }
}

console.log(formatVelocityDigest(buildVelocity({ tasks, closures, usage: usageByTask(jobs) }, { nowMs, weeks: WEEKS })));

// Board composition — where the cycle time lives.
const unfinished = tasks.filter(t => t.status !== "done");
const byStatus = {};
for (const t of unfinished) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
const createdMs = v => v instanceof Date ? v.getTime() : Date.parse(/[TZ]/.test(v) ? v : `${v.replace(" ", "T")}Z`);
const ages = unfinished.map(t => (nowMs - createdMs(t.created_at)) / 86400000).sort((a, b) => a - b);
const p = q => ages.length ? ages[Math.min(ages.length - 1, Math.floor(ages.length * q))].toFixed(1) : "n/a";
console.log(`\n# Board composition (${tasks.length} tasks, ${unfinished.length} unfinished)`);
console.log(`unfinished by status: ${Object.entries(byStatus).map(([s, n]) => `${s}:${n}`).join(" ") || "none"}`);
console.log(`unfinished age days: p50=${p(.5)} p90=${p(.9)}`);
