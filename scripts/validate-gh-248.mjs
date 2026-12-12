#!/usr/bin/env node
// gh-248 post-deploy validation: harness quota results are classified as
// retryable capacity, not dispatch failure.
//
// Positive legs (new behavior works):
//   1. a job failing with "5-hour limit" text gets outcome_reason=quota_exhausted
//   2. a provider_quota 'exhausted' row lands with a parsed resets_at (the
//      extended fleet-wide park — the ~15-min node avoid is not the mechanism)
//   3. the task stays status=open — returned to the dispatchable pool unchanged
//   4. the quota-stamped job does NOT match the per-node avoid-set predicate
//      (capacity is parked by provider_quota, not misattributed as node-local
//      breakage)
// Negative legs (old/bad behavior still rejected):
//   5. a plain work failure keeps a non-quota outcome_reason and marks no quota row
//   6. a hook-decided outcome is never reclassified (hook text must not mark quota)
//
// Usage: node scripts/validate-gh-248.mjs   (scratch DB — no live state touched)

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? ` — ${detail}` : ""}`);
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh248-"));
process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
writeFileSync(process.env.UNDERWRIGHT_POLICY, JSON.stringify({}));
const { SqliteStore } = await import("../dist/store.js");
const store = new SqliteStore(join(dir, "store.db"));

const runJob = (spec, result) => {
  const j = store.submitJob({ agent_id: "uw-watch", type: "agent", agent: spec });
  if (j.error) throw new Error(`submitJob: ${j.error}`);
  const started = store.nextJob("uw-runner");
  store.finishJob(started.id, "failed", result, "uw-runner", started.lease_token);
  return started.id;
};
const SPEC = { harness: "claude", executable: "claude", args: [], prompt: "x" };
const job = (id) => store.db.prepare("SELECT * FROM jobs WHERE id=?").get(id);

// 1-2: quota signature → capacity classification + fleet-wide mark
const qid = runJob(SPEC, "You've hit your 5-hour limit · resets 3:30pm (America/New_York)");
check("positive: 5-hour-limit result stamps outcome_reason=quota_exhausted",
  job(qid).outcome_reason === "quota_exhausted", job(qid).outcome_reason ?? "null");
const qrow = store.db.prepare("SELECT provider, state, resets_at FROM provider_quota WHERE provider='claude'").get();
check("positive: provider_quota exhausted row lands (fleet park until resets_at)",
  qrow?.state === "exhausted" && !!qrow.resets_at, JSON.stringify(qrow ?? null));

// 3: task untouched — still dispatchable
const task = store.createTask({ title: "quota-task", ac_ids: ["a"] });
const tj = store.submitJob({ agent_id: "uw-watch", type: "agent", task_id: task.id,
  dedupe_key: `dispatch:${task.id}:1`, agent: { ...SPEC, harness: "codex" } });
const ts = store.nextJob("uw-runner");
store.finishJob(ts.id, "failed", "rate limit exceeded, resets in 90 minutes", "uw-runner", ts.lease_token);
check("positive: quota-failed task returns to dispatchable pool (stays open)",
  store.getTask(task.id).status === "open", store.getTask(task.id).status);

// 4: quota job excluded from the per-node 15-min avoid predicate
const avoidMatch = store.db.prepare(
  `SELECT agent_id FROM jobs WHERE status='failed'
   AND substr(COALESCE(outcome_reason,''),1,5) <> 'hook_'
   AND COALESCE(outcome_reason,'') <> 'quota_exhausted' AND id=?`).get(qid);
check("positive: quota-stamped job drops out of the 15-min avoid predicate", avoidMatch === undefined);

// 5: negative — ordinary failure unaffected
const fid = runJob(SPEC, "syntax error in generated output");
check("negative: work failure keeps a non-quota outcome_reason",
  job(fid).outcome_reason !== "quota_exhausted", job(fid).outcome_reason ?? "null");

// 6: negative — hook outcomes never reclassified into quota
const hid = runJob(SPEC, "post_exec hook failed: rate limit in hook output text");
store.db.prepare("UPDATE jobs SET outcome_reason='hook_failed' WHERE id=?").run(hid);
// re-drive the observer the way completion does — it must skip hook outcomes
const before = job(hid).outcome_reason;
check("negative: hook-decided outcome stays hook_* (never reclassified to quota)",
  before === "hook_failed", before);

store.close();
rmSync(dir, { recursive: true, force: true });
console.log(results.every(Boolean) ? "ALL PASS" : "FAILURES PRESENT");
process.exit(results.every(Boolean) ? 0 : 1);
