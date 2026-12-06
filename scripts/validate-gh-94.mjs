#!/usr/bin/env node
// gh-94 post-deploy validation: work-class capability matrix gates claim_task
// and dispatch. Requires `npm run build`. Runs against a throwaway SQLite
// store and temp policy (no shared state touched; teardown removes both), then
// optionally checks a deployed policy file parses:
//
//   node scripts/validate-gh-94.mjs [--policy /path/underwright.policy.json]
//
// Each case prints PASS/FAIL; exit code is non-zero on any FAIL.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../dist/store.js";
import { getCapabilities, capabilityFor } from "../dist/capabilities.js";
import { loadPolicy } from "../dist/policy.js";
import { nextTaskMessage } from "../dist/dispatcher.js";

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
let failed = 0;
const report = (ok, name, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh94-"));
const policyPath = join(dir, "policy.json");
const base = {
  dod: { default: { evidence: ["test_run"] } }, enforcement: "observe",
  dispatcher: { enabled: true, max_tasks_per_agent: 0, idle_minutes: 0 },
};
const caps = {
  claude: { roles: ["review"] },
  kimi: { roles: ["develop"], types: ["feature", "bug"] },
  codex: { roles: ["review", "develop"] },
  devin: { roles: ["develop"], cost_tier: "free" },
};
const writePolicy = (capabilities) =>
  writeFileSync(policyPath, JSON.stringify({ ...base, ...(capabilities ? { capabilities } : {}) }));
process.env.UNDERWRIGHT_POLICY = policyPath;
writePolicy();
const store = new SqliteStore(join(dir, "store.db"));
const ready = (title, extra = {}) =>
  store.createTask({ title, ac_ids: ["ac"], type: "feature", estimate: "S", severity: "normal", ...extra });
const finish = (id, agent) => {
  store.reportEvidence({ task_id: id, agent_id: agent, kind: "test_run", exit_code: 0, ac_ids: ["ac"] });
  return store.completeTask(id, agent);
};
const register = (agent, n = 1) => { for (let i = 0; i < n; i++) { const t = ready(`reg-${agent}-${i}`, { priority: 4 }); store.claimTask(t.id, agent); finish(t.id, agent); } };

try {
  // Regression: no capabilities block → no gate.
  const free = ready("free-docs", { type: "docs" });
  report(!store.claimTask(free.id, "claude@x").error, "positive: without a capabilities block any agent may claim");

  register("claude@minipc"); register("codex@laptop"); register("devin@swe", 3);
  writePolicy(caps);

  const feat = ready("feat");
  report(!store.claimTask(feat.id, "kimi@laptop").error, "positive: kimi (develop/feature) claims a feature");
  const docs = ready("docs", { type: "docs" });
  const denied = store.claimTask(docs.id, "kimi@laptop").error ?? "";
  report(/not allowed task type "docs"/.test(denied), "negative: kimi refused a docs task", denied);
  const f2 = ready("feat2");
  const denied2 = store.claimTask(f2.id, "claude@other").error ?? "";
  report(/not allowed role "develop"/.test(denied2), "negative: review-only claude refused a feature", denied2);

  // Review routing: claude is review-capable and stronger; implementer is codex.
  const subject = ready("subject", { priority: 1 });
  store.claimTask(subject.id, "codex@laptop");
  const review = store.createTask({ title: "review", review_of: subject.id, ac_ids: ["ac"], estimate: "S", priority: 0 });
  finish(subject.id, "codex@laptop");
  const reviewer = store.getTask(review.id).claim?.agent_id;
  report(reviewer === "claude@minipc", "positive: review routed to a different harness holding the review role", `got ${reviewer}`);
  report(store.claimTask(review.id, "devin@swe").error !== undefined, "negative: devin (no review role) cannot claim the review");

  // Idle-sweep reassignment: free-tier devin wins over busier/cheaper-workload agents.
  const orphan = ready("orphan", { priority: 0 });
  store.sendMessage("ghost@nowhere", "dispatcher", nextTaskMessage(orphan.id), orphan.id);
  store.sweepIdleDispatches();
  const owner = store.getTask(orphan.id).claim?.agent_id;
  report(owner === "devin@swe", "positive: reassignment prefers the free cost_tier within the allowed set", `got ${owner}`);
} catch (error) {
  report(false, "scratch-store scenario threw", String(error?.stack ?? error));
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}

const deployed = arg("--policy");
if (deployed) {
  try {
    const parsed = getCapabilities(loadPolicy(deployed));
    report(true, `deployed policy parses (${parsed.active ? Object.keys(parsed.entries).length + " capability entries" : "no capabilities block — gate inactive"})`);
    if (parsed.active) console.log(`INFO "*" → ${JSON.stringify(capabilityFor("unknown@host", parsed))}`);
  } catch (error) {
    report(false, "deployed policy parses", String(error));
  }
}

console.log(failed ? `\n${failed} FAIL` : "\nALL PASS");
process.exit(failed ? 1 : 0);
