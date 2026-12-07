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
  SELECT t.id, t.status, t.estimate, t.priority, t.ac_ids::text AS ac, t.spec_ref,
         (SELECT count(*)::int FROM task_dependencies d JOIN tasks b ON b.id=d.blocker_id
           WHERE d.task_id=t.id AND b.status <> 'done') AS unmet,
         EXISTS (SELECT 1 FROM claims c WHERE c.task_id=t.id AND c.lease_expires::timestamptz > now()) AS claimed
  FROM tasks t WHERE t.spec_ref LIKE '%covasant/Aura%'`;
const byId = new Map(rows.map((r) => [r.id, r]));
const boardByNum = new Map();
for (const r of rows) {
  const m = (r.spec_ref || "").match(/\/Aura\/issues\/(\d+)/);
  if (m) boardByNum.set(Number(m[1]), r);
}
let onBoard = 0, offBoard = 0;
const statusCounts = {}, fixEligible = [], reviewish = [];
for (const q of ready) {
  const r = boardByNum.get(q.number);
  if (!r) { offBoard++; continue; }
  onBoard++;
  statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
  const acOk = !["[]", ""].includes(r.ac.replace(/\s/g, ""));
  const eligible = r.status === "open" && r.estimate !== "" && acOk && r.unmet === 0 && !r.claimed;
  if (eligible) (r.id.startsWith("gh-") ? fixEligible : reviewish).push({ q, r });
}
console.log("ready queue:", ready.length, "| on board:", onBoard, "| not on board:", offBoard);
console.log("on-board status:", statusCounts);
console.log("eligible work tasks:", fixEligible.length, reviewish.length ? `/ review tasks: ${reviewish.length}` : "");
const show = (title, list, n) => {
  console.log("--- " + title);
  for (const { q, r } of list.slice(0, n)) console.log(`${q.source_ref} P=${q.priority} pts=${q.points} b=${q.band} | ${r.id} ${r.status} est=${r.estimate || "-"} prio=${r.priority} unmet=${r.unmet} | ${q.title.slice(0, 70)}`);
};
show("top eligible work (partyline order)", fixEligible, 25);
const ineligible = ready.filter((q) => { const r = boardByNum.get(q.number); return r && r.status === "open" && !(r.estimate !== "" && !["[]", ""].includes(r.ac.replace(/\s/g, "")) && r.unmet === 0 && !r.claimed); });
console.log("--- open-but-ineligible sample:");
for (const q of ineligible.slice(0, 15)) { const r = boardByNum.get(q.number); console.log(`${q.source_ref} est=${r.estimate || "-"} unmet=${r.unmet} claimed=${r.claimed} ac=${r.ac.slice(0, 20)} | ${q.title.slice(0, 60)}`); }
await sql.end();
