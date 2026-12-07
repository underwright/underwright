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
const claims = await sql`SELECT agent_id, lease_expires::text AS lease FROM claims WHERE task_id = 'gh-5496' AND lease_expires::timestamptz > now()`;
const ev = await sql`SELECT action, actor, created_at::text AS at FROM events WHERE entity_type = 'task' AND entity_id = 'gh-5496' ORDER BY created_at DESC LIMIT 8`;
const led = await sql`SELECT status, left(summary,120) AS summary, created_at::text AS at FROM task_ledger WHERE task_id = 'gh-5496' ORDER BY created_at DESC LIMIT 5`;
console.log("claims:", claims);
console.log("events:", ev);
console.log("ledger:", led);
await sql.end();
