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
const [j] = await sql`SELECT id, status, outcome_reason, result::text AS result, result_metadata::text AS meta FROM jobs WHERE id = 'job-b0dc6626'`;
console.log("status:", j.status, "| reason:", j.outcome_reason);
console.log("meta:", j.meta);
console.log("RESULT:\n" + j.result);
await sql.end();
