import postgres from "postgres";
import fs from "node:fs";
const env = {};
for (const line of fs.readFileSync("/home/alan/code/underwright/.uw/control-plane/state/controller.env", "utf8").split("\n")) {
  const m = line.match(/^([A-Za-z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2];
}
const u = new URL(env.DATABASE_URL);
u.username = "uw_cp_underwright_yoga";
u.password = env.UNDERWRIGHT_HA_PASSWORD;
const sql = postgres(u.toString(), { max: 1 });
const [t] = await sql`SELECT id, status FROM tasks WHERE id='task-2965eadb'`;
console.log("task:", t);
const ev = await sql`SELECT kind, left(coalesce(summary,''),100) AS summary, created_at::text AS at FROM evidence WHERE task_id='task-2965eadb' ORDER BY created_at DESC`;
console.log("evidence:", ev);
const arts = await sql`SELECT kind, left(coalesce(title,''),80) AS title, created_at::text AS at FROM artifacts WHERE task_id='task-2965eadb' ORDER BY created_at DESC LIMIT 3`;
console.log("artifacts:", arts);
const next = await sql`SELECT id, task_id, status, created_at::text AS at FROM jobs WHERE type='node' AND created_at::timestamptz > '2026-12-05T22:02:00Z' ORDER BY created_at`;
console.log("jobs since 22:02:", next);
await sql.end();
