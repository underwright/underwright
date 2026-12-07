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

const batch = [
  {
    n: 7007,
    priority: 1,
    estimate: "M",
    type: "bug",
    cluster: "testing-validation",
    acs: {
      ac1: "foundra/tests/onboarding_notebook passes offline on the branch: `cd foundra && pytest tests/onboarding_notebook/` exits 0 with zero failed/errors, with no Databricks config (DATABRICKS_CONFIG_FILE=/nonexistent).",
      ac2: "the harness no longer treats the UC-365 unresolvable-owner warning as an unclean step: the fake workspace_client resolves the configured owner (or the synthetic-UUID degradation is explicitly stubbed/allowed), with the decision recorded in the harness code.",
      ac3: "the fix is not a blanket warning-ignore: a genuine onboarding failure (e.g. an injected real warning/exception mid-step) still fails capture — prove it with a mutation test or a negative test case.",
    },
  },
  {
    n: 7194,
    priority: 1,
    estimate: "M",
    type: "bug",
    severity: "high",
    cluster: "identity-rbac",
    acs: {
      ac1: "aicura.profile_table.v1 and aicura.recommend_rules.v1 refuse to read or profile raw Bronze tables for callers that are not platform-admin (VIEWER/ANALYST get an authorization refusal with no values, and no profile_store write), while authorized admin/ingestion paths still work; Silver/Gold profiling is unchanged.",
      ac2: "recommend_rules' stored-profile path (profile_id) is covered by the same gate — a VIEWER cannot read a persisted Bronze profile via it.",
      ac3: "tests cover the positive (authorized) and negative (VIEWER/ANALYST denied on Bronze) cases for both tools, and the affected existing suites stay green.",
    },
  },
];

for (const item of batch) {
  const issue = JSON.parse(fs.readFileSync(`/tmp/aura-issue-${item.n}.json`, "utf8"));
  const acList = Object.entries(item.acs);
  const description = `${issue.body}\n\nAcceptance criteria (triaged):\n` + acList.map(([k, v]) => `${k}: ${v}`).join("\n");
  const existing = await store.getTask(`gh-${item.n}`);
  if (existing) { console.log(`gh-${item.n} already exists (${existing.status}) — skipped`); continue; }
  const task = await store.createTask({
    id: `gh-${item.n}`,
    title: `[#${item.n}] ${issue.title}`,
    description,
    spec_ref: `https://github.com/covasant/Aura/issues/${item.n}`,
    priority: item.priority,
    estimate: item.estimate,
    ac_ids: acList.map(([k]) => k),
    type: item.type,
    cluster: item.cluster,
    ...(item.severity ? { severity: item.severity } : {}),
    created_by: "aura-intake-2026-12-05",
  });
  console.log(`created gh-${item.n}: status=${task.status} ac=${JSON.stringify(acList.map(([k]) => k))} est=${item.estimate} prio=${item.priority}`);
}
await sql.end();
