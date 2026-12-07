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
const ready = JSON.parse(fs.readFileSync("/tmp/aura-queue-ready.json", "utf8"));
const rows = await sql`
  SELECT id, status, estimate, priority, ac_ids::text AS ac, spec_ref,
         (SELECT count(*)::int FROM task_dependencies d JOIN tasks b ON b.id=d.blocker_id
           WHERE d.task_id=t.id AND b.status <> 'done') AS unmet,
         EXISTS (SELECT 1 FROM claims c WHERE c.task_id=t.id AND c.lease_expires::timestamptz > now()) AS claimed
  FROM tasks t WHERE spec_ref LIKE '%covasant/Aura%'`;
const gh = new Map(rows.filter((r) => /^gh-\d+$/.test(r.id)).map((r) => [Number(r.id.slice(3)), r]));
let matched = 0, missing = [];
for (const q of ready) {
  const r = gh.get(q.number);
  if (r) matched++; else missing.push(q);
}
console.log("ready(top200):", ready.length, "| matched gh-<n> tasks:", matched, "| no board task:", missing.length);
const open = [...gh.values()].filter((r) => r.status === "open");
const elig = open.filter((r) => r.estimate !== "" && !["[]", ""].includes(r.ac.replace(/\s/g, "")) && r.unmet === 0 && !r.claimed);
console.log("board open Aura gh tasks:", open.length, "| eligible:", elig.length);
const prio = {}; for (const r of elig) prio[r.priority] = (prio[r.priority] || 0) + 1;
console.log("eligible priority distribution:", prio);
const reviewish = rows.filter((r) => r.status === "open" && /^task-/.test(r.id));
console.log("open review-ish tasks:", reviewish.length, "| of which priority1:", reviewish.filter((r) => r.priority === 1).length);
const band1 = ready.filter((q) => q.band === 1);
console.log("band1 rows:", band1.length, "| band1 missing from board:", band1.filter((q) => !gh.has(q.number)).length);
for (const q of band1) console.log(`  ${q.source_ref} P=${q.priority} pts=${q.points} onBoard=${gh.has(q.number)} | ${q.title.slice(0, 68)}`);
await sql.end();
