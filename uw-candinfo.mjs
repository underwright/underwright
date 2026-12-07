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
for (const id of ["gh-5496","gh-5449","gh-5453","gh-5499"]) {
  const [t] = await sql`SELECT id,title,status,estimate,priority,ac_ids::text AS ac,left(description,2000) AS desc FROM tasks WHERE id=${id}`;
  console.log("=== " + id + " " + t.status + " " + t.estimate + " P" + t.priority + " " + t.ac);
  console.log(t.desc);
}
const extra = await sql`SELECT id,status,estimate,title FROM tasks WHERE id IN ('gh-5659','gh-5713','gh-5732')`;
console.log(extra);
await sql.end();
