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
    n: 7136, priority: 1, estimate: "L", type: "feature", cluster: "identity-rbac",
    acs: {
      ac1: "the canonical shared-table tenant-column registry exists for the control-plane tables named in the #1233 plan, and an AST/static scan over aura_core, aigene, auraa_apis and nexara flags SQL literals naming those tables without a tenant predicate or an explicit `# tenant-scope: platform` marker.",
      ac2: "a seeded `_KNOWN_UNSCOPED` ratchet captures the first-run findings and the guard has focused tests: mutated guard logic fails them (unscoped query caught, scoped query accepted, platform-scope marker accepted).",
      ac3: "the two stale docs claims that UC row filters/column masks are already enforced are corrected; the scan is deterministic and limited to Apps-process trees; local pre-commit/parse checks pass on touched files.",
    },
  },
  {
    n: 7023, priority: 2, estimate: "M", type: "bug", cluster: "ingestion-quality",
    acs: {
      ac1: "a VIEWER/ANALYST heuristic rule-proposal preview of a Bronze table returns no observed min/max values in rationale, constraint_config or profile_summary — or is refused; ENGINEER and above keep the current behaviour.",
      ac2: "tests cover both roles and fail without the fix, and the deployed validator (positive and negative cases) is updated to prove it.",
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
    created_by: "aura-intake-2026-12-05",
  });
  console.log(`created gh-${item.n}: status=${task.status} ac=${JSON.stringify(acList.map(([k]) => k))} est=${item.estimate} prio=${item.priority}`);
}
await sql.end();
