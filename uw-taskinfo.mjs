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
const [t] = await sql`SELECT id,title,status,estimate,priority,ac_ids::text AS ac,spec_ref,left(description,600) AS desc FROM tasks WHERE id='task-2965eadb'`;
console.log(JSON.stringify(t, null, 1));
const [j] = await sql`SELECT id,status,agent_id,created_at::text AS at,left(coalesce(outcome_reason,''),100) AS reason FROM jobs WHERE id='job-4a785bad'`;
console.log("job:", j);
await sql.end();
