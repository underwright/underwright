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
  SELECT t.id, t.spec_ref, t.estimate
  FROM tasks t
  WHERE t.status='open' AND t.estimate <> '' AND t.ac_ids::text NOT IN ('[]','')
    AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocker_id
                    WHERE d.task_id=t.id AND b.status <> 'done')
    AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.task_id=t.id AND c.lease_expires::timestamptz > now())`;
console.log("eligible:", rows.length);
const byRepo = {};
for (const r of rows) {
  const sr = r.spec_ref || "";
  const repo = sr.includes("covasant/Aura") ? "aura" : "underwright";
  (byRepo[repo] ??= []).push(r.id);
}
console.log("aura:", byRepo.aura?.length ?? 0, "underwright/internal:", byRepo.underwright.length);
fs.writeFileSync("/tmp/uw-eligible.json", JSON.stringify({aura: byRepo.aura ?? [], uw: byRepo.underwright}, null, 1));
await sql.end();
