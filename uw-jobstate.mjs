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
const cols = await sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'jobs' ORDER BY ordinal_position`;
console.log(cols.map((c) => c.column_name).join(","));
const [j] = await sql`SELECT * FROM jobs WHERE id = 'job-b0dc6626'`;
const { node_spec, command, ...rest } = j;
console.log(JSON.stringify(rest, null, 1).slice(0, 1200));
await sql.end();
