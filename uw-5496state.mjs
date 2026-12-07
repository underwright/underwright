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
const [t] = await sql`SELECT id, status, estimate FROM tasks WHERE id = 'gh-5496'`;
console.log("task:", t);
const claims = await sql`SELECT agent_id, lease_expires::text AS lease FROM claims WHERE task_id = 'gh-5496'`;
console.log("claims:", claims);
const ev = await sql`SELECT action, actor, created_at::text AS at FROM events WHERE entity_type = 'task' AND entity_id = 'gh-5496' ORDER BY created_at DESC LIMIT 6`;
console.log("events:", ev);
const led = await sql`SELECT status, left(summary, 160) AS summary, created_at::text AS at FROM task_ledger WHERE task_id = 'gh-5496' ORDER BY created_at DESC LIMIT 6`;
console.log("ledger:", led);
const [n] = await sql`SELECT capabilities_json::text AS caps FROM nodes WHERE id = 'node-00d565b5-a4be-4936-8ba4-a14e4c5690e7'`;
const caps = JSON.parse(n.caps);
console.log("harnesses:", caps.harnesses?.map((h) => ({ id: h.id, ready: h.auth_status, quota: h.quota, smoke: h.smoke })));
await sql.end();
