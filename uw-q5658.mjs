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
const [t] = await sql`SELECT id,title,status,estimate,ac_ids::text AS ac,spec_ref,left(description,1500) AS desc FROM tasks WHERE id='gh-5658'`;
console.log(JSON.stringify(t, null, 1));
const claims = await sql`SELECT agent_id, lease_expires::text FROM claims WHERE task_id='gh-5658' AND lease_expires::timestamptz > now()`;
console.log("claims:", claims);
const [n] = await sql`SELECT id,name,state,last_seen_at::text AS seen,capabilities_observed_at::text AS obs,policy_json::text AS pol FROM nodes`;
console.log("node:", n.id, n.name, n.state, "seen:", n.seen, "obs:", n.obs);
console.log("now:", new Date().toISOString());
await sql.end();
