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
const issue = JSON.parse(fs.readFileSync("/tmp/aura-issue-7305.json", "utf8"));
const acs = {
  ac1: "PopulateStep observes a finished demo_batch run as terminal: `_job_run_snapshot` (or the terminal-state comparison) normalises SDK enums (RunLifeCycleState.TERMINATED) instead of stringifying them, so the step completes when rows have landed rather than polling until the wave budget expires.",
  ac2: "a regression test feeds a TERMINATED/SUCCESS run snapshot through the check and proves no spurious timeout; the affected demo-seed tests stay green.",
};
const acList = Object.entries(acs);
const description = `${issue.body}\n\nAcceptance criteria (triaged):\n` + acList.map(([k, v]) => `${k}: ${v}`).join("\n");
const existing = await store.getTask("gh-7305");
if (existing) console.log("gh-7305 exists:", existing.status);
else {
  const task = await store.createTask({
    id: "gh-7305",
    title: `[#7305] ${issue.title}`,
    description,
    spec_ref: "https://github.com/covasant/Aura/issues/7305",
    priority: 1,
    estimate: "S",
    ac_ids: acList.map(([k]) => k),
    type: "bug",
    cluster: "platform-provisioning",
    created_by: "aura-intake-2026-12-05",
  });
  console.log(`created gh-7305: status=${task.status} ac=${JSON.stringify(acList.map(([k]) => k))} est=S prio=1`);
}
await sql.end();
