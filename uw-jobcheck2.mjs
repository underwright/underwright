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
const rows = await sql`SELECT id, task_id, status, created_at::text FROM jobs WHERE created_at::timestamptz > '2026-12-05T21:28:00Z' ORDER BY created_at`;
await sql.end();
for (const r of rows) console.log(r.id, r.task_id, r.status);
if (rows.length) console.log("NEWJOB");
else console.log("none yet");
