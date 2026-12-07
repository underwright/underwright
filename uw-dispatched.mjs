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
const start = new Date().toISOString();
console.log("watching for dispatch jobs since", start);
const deadline = Date.now() + 8 * 60 * 1000;
let seen = new Set();
while (Date.now() < deadline) {
  const rows = await sql`SELECT id, task_id, agent_id, status, dedupe_key, created_at::text AS at FROM jobs WHERE created_at::timestamptz > ${start}::timestamptz AND type='node' ORDER BY created_at`;
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    console.log(`${r.at} ${r.id} task=${r.task_id} agent=${r.agent_id} status=${r.status} dedupe=${(r.dedupe_key || "").slice(0, 20)}`);
  }
  if (seen.size) break;
  await new Promise((r) => setTimeout(r, 15000));
}
if (!seen.size) console.log("no new node jobs in 8 min");
await sql.end();
