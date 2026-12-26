#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const { openStore } = await import(pathToFileURL(path.join(root, "dist/store.js")).href);
const { autoMergePR } = await import(pathToFileURL(path.join(root, "dist/github.js")).href);
const { getAutonomyPolicy } = await import(pathToFileURL(path.join(root, "dist/autonomy.js")).href);

function assert(cond, msg) { if (!cond) throw new Error(msg); }

async function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uw-autonomy-"));
  const db = path.join(dir, "board.db");
  const store = await openStore(db);
  return { dir, db, store, async cleanup() { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function makeRunner(log, pr = { number: 77, headRefOid: "abc1234def5678abc1234def5678abc1234def56", mergeable: "MERGEABLE" }, files = []) {
  return async (cmd, input) => {
    log.push({ cmd, input });
    if (cmd.includes("api repos/") && cmd.includes("/files")) return files.join("\n");
    if (cmd.includes("pr view") && cmd.includes("statusCheckRollup")) {
      return { statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] };
    }
    if (cmd.includes("pr view")) return { ...pr };
    if (cmd.includes("pr checks")) return [{ name: "ci", state: "SUCCESS", bucket: "pass" }];
    if (cmd.includes("pr merge")) return "merged";
    if (cmd.includes("pr comment")) return "commented";
    if (cmd.includes("pr edit")) return "edited";
    if (cmd.includes("label create")) return "ok";
    return "";
  };
}

async function seedTask(store, { id = "gh-761-test", head = "abc1234def5678abc1234def5678abc1234def56" } = {}) {
  await store.createTask({ id, title: "fixture", description: "fixture", spec_ref: "https://github.com/underwright/underwright/pull/77", ac_ids: [], type: "feature", estimate: "S", created_by: "test" });
  await store.reportEvidence({ task_id: id, agent_id: "impl@host", kind: "test_run", command: "npm test", exit_code: 0, output: "ok", ac_ids: [] });
  await store.reportEvidence({ task_id: id, agent_id: "reviewer@other", kind: "review", command: "review", exit_code: 0, output: `head_sha: ${head}\nPASS`, ac_ids: [] });
  return id;
}

const policy = {
  autonomy: {
    version: 1,
    mode: "guarded",
    merge: { enabled: true, method: "merge", require_green_checks: true, require_independent_review: true, require_validation_evidence: true },
    risk_exceptions: { task_types: ["deploy"], paths: ["src/store.ts"], require_human: true },
    repos: { "underwright/underwright": { mode: "guarded" } }
  }
};

let failures = 0;
async function runCase(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures++;
    console.error(`FAIL ${name}`);
    console.error(`  ${err?.stack || err}`);
  }
}

await runCase("positive: eligible PR merges with audit decision", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = await seedTask(fx.store);
    const runner = makeRunner(calls);
    const res = await autoMergePR(fx.store, "underwright/underwright", taskId, { actor: "automerge-bot", runner, policy, headSha: "abc1234def5678abc1234def5678abc1234def56" });
    assert(res.merged === true, `expected merged=true got ${JSON.stringify(res)}`);
    assert(calls.some(c => c.cmd.includes("pr merge")), "expected gh pr merge to be invoked");
    const events = (await fx.store.auditLog(200)).map(e => ({ ...e, data: typeof e.data === 'string' ? JSON.parse(e.data) : e.data }));
    const merged = events.find(e => e.action === "autonomy_merged");
    assert(merged, "expected autonomy_merged audit event");
    assert(merged.data?.policy_digest, "expected policy_digest in audit");
    assert(merged.data?.head_sha === "abc1234def5678abc1234def5678abc1234def56", "expected head_sha in audit");
    const artifacts = await fx.store.listArtifacts(taskId);
    const decision = artifacts.find(a => String(a.title).includes("autonomy: merged"));
    assert(decision, "expected autonomy merge artifact");
    const body = JSON.parse(decision.content);
    assert(body.decision === "merge", "artifact decision should be merge");
    assert(body.policy_digest, "artifact should include policy_digest");
  } finally {
    await fx.cleanup();
  }
});

await runCase("negative: stale review head SHA refused with explicit reason, no merge", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = await seedTask(fx.store, { head: "1111111111111111111111111111111111111111" });
    const runner = makeRunner(calls);
    const res = await autoMergePR(fx.store, "underwright/underwright", taskId, { actor: "automerge-bot", runner, policy, headSha: "abc1234def5678abc1234def5678abc1234def56" });
    assert(res.merged === false, `expected merged=false got ${JSON.stringify(res)}`);
    assert(res.reason === "stale_review_head_sha", `expected stale_review_head_sha got ${res.reason}`);
    assert(!calls.some(c => c.cmd.includes("pr merge")), "merge must not be invoked");
    const events = (await fx.store.auditLog(200)).map(e => ({ ...e, data: typeof e.data === 'string' ? JSON.parse(e.data) : e.data }));
    const refused = events.find(e => e.action === "autonomy_refused");
    assert(refused, "expected autonomy_refused audit event");
    assert(refused.data?.reason === "stale_review_head_sha", "audit reason mismatch");
  } finally {
    await fx.cleanup();
  }
});

await runCase("negative: missing validation evidence refused explicitly, no merge", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = "gh-761-noval";
    await fx.store.createTask({ id: taskId, title: "fixture", description: "fixture", spec_ref: "https://github.com/underwright/underwright/pull/77", ac_ids: [], type: "feature", estimate: "S", created_by: "test" });
    // review present but no validation evidence
    await fx.store.reportEvidence({ task_id: taskId, agent_id: "reviewer@other", kind: "review", command: "review", exit_code: 0, output: "head_sha: abc1234def5678abc1234def5678abc1234def56\nPASS", ac_ids: [] });
    const runner = makeRunner(calls);
    const res = await autoMergePR(fx.store, "underwright/underwright", taskId, { actor: "automerge-bot", runner, policy, headSha: "abc1234def5678abc1234def5678abc1234def56" });
    assert(res.merged === false, `expected merged=false got ${JSON.stringify(res)}`);
    assert(res.reason === "missing_validation", `expected missing_validation got ${res.reason}`);
    assert(!calls.some(c => c.cmd.includes("pr merge")), "merge must not be invoked");
    const again = await autoMergePR(fx.store, "underwright/underwright", taskId, { actor: "automerge-bot", runner, policy, headSha: "abc1234def5678abc1234def5678abc1234def56" });
    assert(again.reason === "missing_validation", `expected repeat missing_validation got ${again.reason}`);
    const refusalArtifacts = (await fx.store.listArtifacts(taskId)).filter(a => String(a.title).includes("missing_validation"));
    assert(refusalArtifacts.length === 1, `expected one deduped refusal artifact, got ${refusalArtifacts.length}`);
  } finally {
    await fx.cleanup();
  }
});

await runCase("negative: configured risk path requires human, no merge", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = await seedTask(fx.store, { id: "gh-761-riskpath" });
    const runner = makeRunner(calls, undefined, ["src/store.ts", "src/autonomy.ts"]);
    const res = await autoMergePR(fx.store, "underwright/underwright", taskId, { actor: "automerge-bot", runner, policy, headSha: "abc1234def5678abc1234def5678abc1234def56" });
    assert(res.merged === false, `expected merged=false got ${JSON.stringify(res)}`);
    assert(res.reason === "risk_exception_requires_human", `expected risk_exception_requires_human got ${res.reason}`);
    assert(!calls.some(c => c.cmd.includes("pr merge")), "merge must not be invoked");
    const events = (await fx.store.auditLog(200)).map(e => ({ ...e, data: typeof e.data === 'string' ? JSON.parse(e.data) : e.data }));
    const refused = events.find(e => e.action === "autonomy_refused" && e.data?.reason === "risk_exception_requires_human");
    assert(refused, "expected autonomy_refused audit event with risk_exception_requires_human");
    assert(refused.data?.details?.risk_match === "path:src/store.ts" || refused.data?.risk_match === "path:src/store.ts", "expected path risk match in audit");
  } finally {
    await fx.cleanup();
  }
});

await runCase("negative: fleet pause blocks eligible merge with autonomy_paused reason", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = await seedTask(fx.store, { id: "gh-761-paused" });
    await fx.store.setAutonomyState("fleet", true, "human", "maintenance");
    const runner = makeRunner(calls);
    const res = await autoMergePR(fx.store, "underwright/underwright", taskId, { actor: "automerge-bot", runner, policy, headSha: "abc1234def5678abc1234def5678abc1234def56" });
    assert(res.merged === false, `expected merged=false got ${JSON.stringify(res)}`);
    assert(res.reason === "fleet_paused", `expected fleet_paused got ${res.reason}`);
    assert(!calls.some(c => c.cmd.includes("pr merge")), "merge must not be invoked");
    const events = (await fx.store.auditLog(200)).map(e => ({ ...e, data: typeof e.data === 'string' ? JSON.parse(e.data) : e.data }));
    const refused = events.find(e => e.action === "autonomy_refused" && e.data?.reason === "fleet_paused");
    assert(refused, "expected autonomy_refused audit event with fleet_paused");
  } finally {
    await fx.cleanup();
  }
});

// bonus: repo pause
await runCase("negative: repo pause blocks eligible merge with repo_paused reason", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = await seedTask(fx.store, { id: "gh-761-repopaused" });
    await fx.store.setAutonomyState("underwright/underwright", true, "human", "hold");
    const runner = makeRunner(calls);
    const res = await autoMergePR(fx.store, "underwright/underwright", taskId, { actor: "automerge-bot", runner, policy, headSha: "abc1234def5678abc1234def5678abc1234def56" });
    assert(res.merged === false, `expected merged=false got ${JSON.stringify(res)}`);
    assert(res.reason === "repo_paused", `expected repo_paused got ${res.reason}`);
    assert(!calls.some(c => c.cmd.includes("pr merge")), "merge must not be invoked");
  } finally {
    await fx.cleanup();
  }
});

if (failures > 0) {
  console.error(`\n${failures} case(s) failed`);
  process.exit(1);
}
console.log("\nAll autonomy validation cases passed.");
