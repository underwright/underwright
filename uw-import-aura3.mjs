import postgres from "postgres";
import fs from "node:fs";
import { PgStore } from "/home/alan/code/underwright/dist/pstore.js";
const env = {};
for (const line of fs.readFileSync("/home/alan/code/underwright/.uw/control-plane/state/controller.env", "utf8").split("\n")) {
  const m = line.match(/^([A-Za-z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2];
}
const u = new URL(env.DATABASE_URL);
u.username = "uw_cp_underwright_yoga";
u.password = env.UNDERWRIGHT_HA_PASSWORD;
const sql = postgres(u.toString(), { max: 1 });
const store = new PgStore(sql);
const issue = JSON.parse(fs.readFileSync("/tmp/aura-issue-7214.json", "utf8"));
const acs = {
  ac1: "every control-plane repository call path in scope takes an explicit tenant/platform scope: Lakebase control-plane repositories and the legacy Spark/Delta mirror implementations of the same contract, with platform-admin and init paths explicitly platform-scoped.",
  ac2: "the `_KNOWN_UNSCOPED` ratchet entries introduced by the slice-1 guard (#7136) are drained rather than silenced, and behavioural tests cover representative fixed call sites.",
};
const acList = Object.entries(acs);
const description = `${issue.body}\n\nAcceptance criteria (triaged):\n` + acList.map(([k, v]) => `${k}: ${v}`).join("\n");
const existing = await store.getTask("gh-7214");
if (existing) console.log("gh-7214 exists:", existing.status);
else {
  const task = await store.createTask({
    id: "gh-7214",
    title: `[#7214] ${issue.title}`,
    description,
    spec_ref: "https://github.com/covasant/Aura/issues/7214",
    priority: 1,
    estimate: "L",
    ac_ids: acList.map(([k]) => k),
    type: "feature",
    cluster: "identity-rbac",
    blocked_by: ["gh-7136"],
    created_by: "aura-intake-2026-12-05",
  });
  console.log(`created gh-7214: status=${task.status} blocked_by=gh-7136 ac=${JSON.stringify(acList.map(([k]) => k))}`);
}
await sql.end();
