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
const rows = await sql`
  SELECT id, task_id, agent_id, status, created_at::text AS created,
         left(coalesce(result,''),300) AS result, left(coalesce(outcome_reason,''),120) AS reason
  FROM jobs WHERE created_at::timestamptz > '2026-12-05T21:33:00Z' ORDER BY created_at DESC`;
await sql.end();
for (const r of rows) console.log(JSON.stringify(r));
if (rows.some((r) => r.status === "done" || r.status === "failed")) console.log("READY");
