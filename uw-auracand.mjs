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
  SELECT t.id, t.title, t.status, t.estimate, t.priority, t.ac_ids::text AS ac
  FROM tasks t
  WHERE t.status='open' AND t.spec_ref LIKE '%covasant/Aura%' AND t.estimate <> ''
    AND t.ac_ids::text NOT IN ('[]','')
    AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocker_id
                    WHERE d.task_id=t.id AND b.status <> 'done')
    AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.task_id=t.id AND c.lease_expires::timestamptz > now())
  ORDER BY CASE t.estimate WHEN 'S' THEN 0 WHEN 'M' THEN 1 ELSE 2 END, t.priority, t.id`;
for (const r of rows) console.log([r.id, r.estimate, r.priority, r.ac, r.title.slice(0,90)].join(" | "));
console.log("total:", rows.length);
const nodes = await sql`SELECT id,name,state,last_seen_at::text AS seen,capabilities_observed_at::text AS obs FROM nodes WHERE state='approved'`;
for (const n of nodes) console.log("node:", n.id, n.name, "seen:", n.seen, "obs:", n.obs);
console.log("now:", new Date().toISOString());
await sql.end();
