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
  SELECT t.id, t.title, t.priority, t.type, t.updated_at::text AS upd, t.status
  FROM tasks t
  WHERE t.spec_ref LIKE '%covasant/Aura%' AND t.status='open' AND t.estimate <> ''
    AND t.ac_ids::text NOT IN ('[]','')
    AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocker_id
                    WHERE d.task_id=t.id AND b.status <> 'done')
    AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.task_id=t.id AND c.lease_expires::timestamptz > now())`;
const now = Date.now();
const scored = rows.map((t) => {
  const ts = Date.parse(t.upd.includes("T") ? t.upd : t.upd.replace(" ", "T") + "Z");
  const age = Math.max(0, now - (Number.isNaN(ts) ? now : ts)) / 86400000;
  const score = -t.priority * 10 + age + (t.type === "review" ? 2 : 0);
  return { ...t, score: Math.round(score * 10) / 10 };
}).sort((a, b) => b.score - a.score);
console.log("eligible Aura tasks:", scored.length);
for (const [i, t] of scored.slice(0, 12).entries()) console.log(`${i + 1}. ${t.id} score=${t.score} prio=${t.priority} type=${t.type} | ${t.title.slice(0, 60)}`);
for (const id of ["gh-7007", "gh-7194"]) {
  const i = scored.findIndex((t) => t.id === id);
  console.log(`${id}: position ${i + 1} of ${scored.length} (score ${scored[i]?.score})`);
}
await sql.end();
