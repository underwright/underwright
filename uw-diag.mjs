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
console.log("failed node jobs 30m:", await sql`
  SELECT id, task_id, agent_id, left(coalesce(outcome_reason,''),100) AS reason,
         created_at::text, finished_at::text, left(coalesce(result,''),160) AS result
  FROM jobs WHERE type='node' AND status='failed' AND finished_at > now() - interval '30 minutes'
  ORDER BY finished_at DESC LIMIT 10`);
console.log("events 30m:", await sql`
  SELECT entity_type, entity_id, action, actor, left(data::text,120) AS data, created_at::text
  FROM events WHERE created_at::timestamptz > now() - interval '30 minutes' AND (entity_type='job' OR action LIKE 'dispatch%')
  ORDER BY id DESC LIMIT 15`);
await sql.end();
