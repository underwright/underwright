#!/usr/bin/env node
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
delete process.env.DATABASE_URL;
const { openStore } = await import(pathToFileURL(path.join(root, "dist/store.js")).href);
const { autoMergePR, acceptPR, syncPRs } = await import(pathToFileURL(path.join(root, "dist/github.js")).href);
const { getAutonomyPolicy } = await import(pathToFileURL(path.join(root, "dist/autonomy.js")).href);
const { dispatchGithubEvent } = await import(pathToFileURL(path.join(root, "dist/webhook.js")).href);
const { handleDashboardRequest } = await import(pathToFileURL(path.join(root, "dist/dashboard.js")).href);

function assert(cond, msg) { if (!cond) throw new Error(msg); }

async function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uw-autonomy-"));
  const db = path.join(dir, "board.db");
  const store = await openStore(db);
  return { dir, db, store, async cleanup() { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function makeRunner(log, pr = { number: 77, headRefOid: "abc1234def5678abc1234def5678abc1234def56", mergeable: "MERGEABLE" }, files = [], opts = {}) {
  return async (cmd, input) => {
    log.push({ cmd, input });
    if (cmd.startsWith("pr list")) return opts.prs ?? [];
    if (cmd.includes("api repos/") && cmd.includes("/files")) return files.join("\n");
    if (cmd.includes("pr view") && cmd.includes("--json mergeCommit")) return { mergeCommit: { oid: "fedcba9876543210fedcba9876543210fedcba98" } };
    if (cmd.includes("pr view") && cmd.includes("statusCheckRollup")) {
      return { statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] };
    }
    if (cmd.includes("pr view")) return { ...pr };
    if (cmd.includes("pr checks")) return [{ name: "ci", state: "SUCCESS", bucket: "pass" }];
    if (cmd.includes("pr merge")) {
      if (opts.mergeError) throw new Error(opts.mergeError);
      return "merged";
    }
    if (cmd.includes("pr comment")) return "commented";
    if (cmd.includes("pr edit")) return "edited";
    if (cmd.includes("label create")) return "ok";
    return "";
  };
}


function syncPr(taskId = "gh-761-test", head = "abc1234def5678abc1234def5678abc1234def56") {
  return {
    number: 77,
    title: "fixture PR",
    body: `uw:${taskId}`,
    state: "OPEN",
    url: `https://github.com/underwright/underwright/pull/77`,
    headRefName: `uw/${taskId}`,
    headRefOid: head,
    labels: [],
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    isDraft: false,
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
    const mergeCall = calls.find(c => c.cmd.includes("pr merge"));
    assert(mergeCall, "expected gh pr merge to be invoked");
    assert(mergeCall.cmd.includes("--match-head-commit abc1234def5678abc1234def5678abc1234def56"), "merge must be pinned to the reviewed head commit");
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
    assert(body.review?.reviewer === "reviewer@other", "artifact should include independent reviewer identity");
    assert(String(body.review?.output_excerpt ?? "").includes("PASS"), "artifact should include review/rubric outcome excerpt");
    assert(body.validation?.evidence?.some(e => e.kind === "test_run" && e.agent_id === "impl@host"), "artifact should include concrete validation evidence");
    assert(body.result?.merge_sha === "fedcba9876543210fedcba9876543210fedcba98", "artifact should include the resulting merge commit SHA");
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


await runCase("positive: syncPRs operational path merges autonomy-only guarded repo", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = await seedTask(fx.store, { id: "gh-761-sync" });
    const pr = { ...syncPr(taskId), number: 78, url: "https://github.com/underwright/underwright/pull/78" };
    await fx.store.linkTask(taskId, pr.url);
    const runner = makeRunner(calls, pr, [], { prs: [pr] });
    const res = await syncPRs(fx.store, "underwright/underwright", "test-sync", { runner, policy });
    assert(res.merged.some(m => m.taskId === taskId && m.pr === 78), `expected sync merge got ${JSON.stringify(res)}`);
    assert(calls.some(c => c.cmd.includes("pr merge 78")), "sync path must invoke gh pr merge");
  } finally {
    await fx.cleanup();
  }
});

await runCase("positive: assist mode stages for acceptance without merging even when legacy automerge is enabled", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = await seedTask(fx.store, { id: "gh-761-assist" });
    const pr = { ...syncPr(taskId), number: 79, url: "https://github.com/underwright/underwright/pull/79" };
    await fx.store.linkTask(taskId, pr.url);
    const assistPolicy = {
      autonomy: { ...policy.autonomy, mode: "assist", repos: {} },
      automerge: { "underwright/underwright": { enabled: true, method: "merge" } },
    };
    const runner = makeRunner(calls, pr, [], { prs: [pr] });
    const res = await syncPRs(fx.store, "underwright/underwright", "test-sync", { runner, policy: assistPolicy });
    assert(res.merged.length === 0, `assist must not merge got ${JSON.stringify(res.merged)}`);
    assert(res.awaiting_acceptance.some(m => m.taskId === taskId && m.pr === 79), `expected awaiting acceptance got ${JSON.stringify(res)}`);
    assert(!calls.some(c => c.cmd.includes("pr merge")), "assist path must not invoke merge");
  } finally {
    await fx.cleanup();
  }
});

await runCase("negative: real gh cannot-create-clean-merge error is treated as conflict", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = await seedTask(fx.store, { id: "gh-761-conflict" });
    const pr = { ...syncPr(taskId), number: 80, url: "https://github.com/underwright/underwright/pull/80" };
    await fx.store.linkTask(taskId, pr.url);
    const runner = makeRunner(calls, pr, [], {
      prs: [pr],
      mergeError: "X Pull request underwright/underwright#80 is not mergeable: the merge commit cannot be cleanly created.",
    });
    const res = await syncPRs(fx.store, "underwright/underwright", "test-sync", { runner, policy });
    assert(res.conflicts.some(m => m.taskId === taskId && m.pr === 80), `expected conflict parking got ${JSON.stringify(res)}`);
    assert(calls.some(c => c.cmd.includes("pr comment 80")), "conflict path must comment visibly on the PR");
  } finally {
    await fx.cleanup();
  }
});

await runCase("negative: repeated paused sync emits one deduped board-visible refusal artifact", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = await seedTask(fx.store, { id: "gh-761-pausedstage" });
    const pr = { ...syncPr(taskId), number: 81, url: "https://github.com/underwright/underwright/pull/81" };
    await fx.store.linkTask(taskId, pr.url);
    await fx.store.setAutonomyState("underwright/underwright", true, "human", "hold");
    const assistPolicy = { autonomy: { ...policy.autonomy, mode: "assist", repos: {} } };
    const runner = makeRunner(calls, pr, [], { prs: [pr] });
    await syncPRs(fx.store, "underwright/underwright", "test-sync", { runner, policy: assistPolicy });
    await syncPRs(fx.store, "underwright/underwright", "test-sync", { runner, policy: assistPolicy });
    const artifacts = (await fx.store.listArtifacts(taskId)).filter(a => String(a.title).includes("repo_paused"));
    assert(artifacts.length === 1, `expected one deduped pause artifact, got ${artifacts.length}`);
    assert(!calls.some(c => c.cmd.includes("pr merge")), "paused path must not invoke merge");
  } finally {
    await fx.cleanup();
  }
});


await runCase("positive: CLI autonomy status without --repo does not treat the subcommand as a repo", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uw-autonomy-cli-"));
  try {
    const policyPath = path.join(dir, "policy.json");
    fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2));
    const out = execFileSync(process.execPath, [path.join(root, "dist/cli.js"), "autonomy", "status"], {
      cwd: dir,
      env: { ...process.env, UNDERWRIGHT_POLICY: policyPath },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(out);
    assert(!parsed.repo, `expected no synthetic repo in no-repo status, got ${out}`);
    assert(Array.isArray(parsed.repos) && parsed.repos.includes("underwright/underwright"), `expected configured repo list, got ${out}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


await runCase("positive: webhook pull_request uses autonomy policy without legacy automerge; negative: off repo ignored", async () => {
  const fx = await makeFixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uw-autonomy-webhook-pol-"));
  const prior = process.env.UNDERWRIGHT_POLICY;
  try {
    const webhookPolicy = {
      autonomy: { mode: "assist", repos: { "aut/repo": { mode: "guarded" }, "off/repo": { mode: "off" } } },
    };
    fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify(webhookPolicy));
    process.env.UNDERWRIGHT_POLICY = path.join(dir, "policy.json");
    await fx.store.createTask({ id: "gh-761-webhook", title: "webhook autonomy", spec_ref: "https://github.com/aut/repo/pull/90", ac_ids: [] });
    const head = "abc1234def5678abc1234def5678abc1234def56";
    const res = await dispatchGithubEvent(fx.store, "pull_request", {
      action: "opened",
      repository: { full_name: "aut/repo" },
      pull_request: { number: 90, html_url: "https://github.com/aut/repo/pull/90", body: "", head: { ref: "uw/gh-761-webhook", sha: head } },
    });
    assert(res.effects.some(e => e.action === "review_requested"), `expected review_requested got ${JSON.stringify(res.effects)}`);

    const off = await dispatchGithubEvent(fx.store, "pull_request", {
      action: "opened",
      repository: { full_name: "off/repo" },
      pull_request: { number: 91, html_url: "https://github.com/off/repo/pull/91", body: "", head: { ref: "uw/x", sha: head } },
    });
    assert(off.effects[0]?.action === "ignored" && off.effects[0]?.reason === "autonomy off for repo", `expected off repo ignored got ${JSON.stringify(off.effects)}`);
  } finally {
    if (prior === undefined) delete process.env.UNDERWRIGHT_POLICY;
    else process.env.UNDERWRIGHT_POLICY = prior;
    fs.rmSync(dir, { recursive: true, force: true });
    await fx.cleanup();
  }
});


await runCase("negative/positive: fleet autonomy pause blocks new dispatch and resume restores it", async () => {
  const fx = await makeFixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uw-autonomy-dispatch-pol-"));
  const prior = process.env.UNDERWRIGHT_POLICY;
  const priorThrottle = process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS;
  try {
    process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
    fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify({
      dispatch: {
        enabled: true,
        default_workspace: "underwright",
        workspaces: { "underwright/underwright": "underwright" },
        harness_order: ["claude"],
      },
      dispatcher: { enabled: true, idle_minutes: 60 },
      model_routing: {
        enabled: true, default_tier: "standard",
        models: { claude: { standard: "sonnet" } },
        flags: { claude: "--model" },
      },
    }));
    process.env.UNDERWRIGHT_POLICY = path.join(dir, "policy.json");
    const secret = randomBytes(32).toString("hex");
    const enrollment = await fx.store.createNodeEnrollment({ version: 1, name: "dispatch-node", device_secret_hash: createHash("sha256").update(secret).digest("hex"), platform: "linux", arch: "x64" });
    await fx.store.approveNodeEnrollment(enrollment.id, enrollment.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "admin");
    const issued = await fx.store.exchangeNodeEnrollment(enrollment.id, secret);
    const session = await fx.store.startNodeSession(issued.token);
    const caps = await fx.store.putNodeCapabilities(issued.token, session.session_id, 1, {
      protocol_version: 1,
      max_concurrency: 1,
      supported_operation_kinds: ["launch-agent"],
      harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
    });
    assert(!caps.error, `capability attestation failed: ${JSON.stringify(caps)}`);
    await fx.store.createTask({ title: "dispatch pause fixture", estimate: "S", ac_ids: ["ac-dispatch"], spec_ref: "https://github.com/underwright/underwright/issues/761" });

    await fx.store.setAutonomyState("fleet", true, "tester", "freeze");
    const paused = await fx.store.pollNodeJob(issued.token, session.session_id, 0);
    assert(paused.empty === true, `expected no job while paused got ${JSON.stringify(paused)}`);
    assert((paused.match?.skipped?.autonomy_paused ?? 0) >= 1, `expected autonomy_paused dispatch skip got ${JSON.stringify(paused.match)}`);

    await fx.store.setAutonomyState("fleet", false, "tester", "thaw");
    const resumed = await fx.store.pollNodeJob(issued.token, session.session_id, 0);
    assert(!resumed.empty && resumed.node_spec?.kind === "launch-agent", `expected dispatch after resume got ${JSON.stringify(resumed)}`);

    // Free the node capacity before probing repo-scoped starvation.
    await fx.store.finishNodeJob(issued.token, session.session_id, resumed.id, resumed.lease_token, "done", "dispatch resume fixture complete");

    // gh-761 review regression: repo pause must not fill the candidate pool
    // and starve an eligible task in another repo. Exceed the candidate pool
    // so filtering after the pool LIMIT would still fail.
    await fx.store.setAutonomyState("underwright/underwright", true, "tester", "repo-hold");
    for (let i = 0; i < 205; i++) {
      await fx.store.createTask({ title: `paused filler ${i}`, estimate: "S", priority: 1, ac_ids: ["ac-paused"], spec_ref: `https://github.com/underwright/underwright/issues/${9000 + i}` });
    }
    const other = await fx.store.createTask({ title: "other repo dispatch fixture", estimate: "S", priority: 2, ac_ids: ["ac-other"], spec_ref: "https://github.com/other/repo/issues/1" });
    const repoPaused = await fx.store.pollNodeJob(issued.token, session.session_id, 0);
    assert(repoPaused.task_id === other.id, `expected other-repo task despite paused backlog got ${JSON.stringify({ task_id: repoPaused.task_id, other: other.id, match: repoPaused.match })}`);
    await fx.store.finishNodeJob(issued.token, session.session_id, repoPaused.id, repoPaused.lease_token, "done", "other-repo fixture complete");
    const pausedRest = await fx.store.pollNodeJob(issued.token, session.session_id, 0);
    assert(pausedRest.empty === true, `expected no unpaused work after other-repo job got ${JSON.stringify(pausedRest)}`);
    assert((pausedRest.match?.skipped?.repo_paused ?? 0) >= 205, `expected repo_paused count got ${JSON.stringify(pausedRest.match)}`);
    await fx.store.setAutonomyState("underwright/underwright", false, "tester", "repo-resume");
  } finally {
    if (prior === undefined) delete process.env.UNDERWRIGHT_POLICY;
    else process.env.UNDERWRIGHT_POLICY = prior;
    if (priorThrottle === undefined) delete process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS;
    else process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = priorThrottle;
    fs.rmSync(dir, { recursive: true, force: true });
    await fx.cleanup();
  }
});

await runCase("positive: require_independent_review=false merge is audited and does not throw", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const taskId = "gh-761-review-optional";
    await fx.store.createTask({ id: taskId, title: "fixture", spec_ref: "https://github.com/underwright/underwright/pull/82", ac_ids: [], type: "feature", estimate: "S", created_by: "test" });
    await fx.store.reportEvidence({ task_id: taskId, agent_id: "impl@host", kind: "test_run", command: "npm test", exit_code: 0, output: "ok", ac_ids: [] });
    const optionalReviewPolicy = {
      autonomy: {
        mode: "full",
        merge: { enabled: true, require_green_checks: true, require_independent_review: false, require_validation_evidence: true },
      },
    };
    const runner = makeRunner(calls, { number: 82, headRefOid: "abc1234def5678abc1234def5678abc1234def56" });
    const res = await autoMergePR(fx.store, "underwright/underwright", taskId, { actor: "automerge-bot", runner, policy: optionalReviewPolicy, headSha: "abc1234def5678abc1234def5678abc1234def56" });
    assert(res.merged === true, `expected merged=true got ${JSON.stringify(res)}`);
    const events = (await fx.store.auditLog(200)).map(e => ({ ...e, data: typeof e.data === 'string' ? JSON.parse(e.data) : e.data }));
    const merged = events.find(e => e.action === "autonomy_merged");
    assert(merged, "expected autonomy_merged audit event when review is optional");
    assert(events.some(e => e.action === "automerge"), "expected legacy automerge audit event when review is optional");
    assert((await fx.store.getTask(taskId)).status === "done", "task should be done after audited merge");
  } finally {
    await fx.cleanup();
  }
});

await runCase("negative/positive: manual acceptance enforces validation, dedupes refusals, and records risk lookup failure", async () => {
  const fx = await makeFixture();
  const calls = [];
  try {
    const acceptPolicy = {
      autonomy: {
        mode: "assist",
        merge: { enabled: false, require_green_checks: true, require_independent_review: true, require_validation_evidence: true },
        risk_exceptions: { paths: ["src/"], require_human: true },
      },
    };
    const missing = "gh-761-accept-missing-validation";
    await fx.store.createTask({ id: missing, title: "missing validation", spec_ref: "https://github.com/underwright/underwright/pull/83", ac_ids: [], type: "feature", estimate: "S", created_by: "test" });
    await fx.store.reportEvidence({ task_id: missing, agent_id: "reviewer@other", kind: "review", command: "review", exit_code: 0, output: "head_sha: abc1234def5678abc1234def5678abc1234def56\nPASS", ac_ids: [] });
    const runner83 = makeRunner(calls, { number: 83, headRefOid: "abc1234def5678abc1234def5678abc1234def56" });
    for (let i = 0; i < 3; i++) {
      const refused = await acceptPR(fx.store, "underwright/underwright", missing, { actor: "operator", runner: runner83, policy: acceptPolicy });
      assert(refused.merged === false && refused.reason === "missing_validation", `expected missing_validation refusal got ${JSON.stringify(refused)}`);
    }
    assert(!calls.some(c => c.cmd.includes("pr merge 83")), "missing-validation accept must not merge");
    const refusalArtifacts = (await fx.store.listArtifacts(missing)).filter(a => String(a.title).includes("accept: refused"));
    assert(refusalArtifacts.length === 1, `expected one deduped accept refusal artifact got ${refusalArtifacts.length}`);
    const refusalAudit = (await fx.store.auditLog(200)).filter(e => e.entity_id === missing && e.action === "accept_refused");
    assert(refusalAudit.length === 3, `expected three accept_refused audit events got ${refusalAudit.length}`);

    const acceptedId = "gh-761-accept-risk-lookup";
    await fx.store.createTask({ id: acceptedId, title: "risk lookup audit", spec_ref: "https://github.com/underwright/underwright/pull/84", ac_ids: [], type: "feature", estimate: "S", created_by: "test" });
    await fx.store.reportEvidence({ task_id: acceptedId, agent_id: "impl@host", kind: "test_run", command: "npm test", exit_code: 0, output: "ok", ac_ids: [] });
    await fx.store.reportEvidence({ task_id: acceptedId, agent_id: "reviewer@other", kind: "review", command: "review", exit_code: 0, output: "head_sha: abc1234def5678abc1234def5678abc1234def56\nPASS", ac_ids: [] });
    const failingFilesRunner = async (cmd, input) => {
      if (cmd.includes("api repos/") && cmd.includes("/files")) throw new Error("502 bad gateway");
      return makeRunner(calls, { number: 84, headRefOid: "abc1234def5678abc1234def5678abc1234def56" })(cmd, input);
    };
    const accepted = await acceptPR(fx.store, "underwright/underwright", acceptedId, { actor: "operator", runner: failingFilesRunner, policy: acceptPolicy });
    assert(accepted.merged === true, `expected explicit acceptance merge got ${JSON.stringify(accepted)}`);
    const artifact = (await fx.store.listArtifacts(acceptedId)).find(a => String(a.title).includes("accepted merge"));
    assert(artifact && String(artifact.content).includes("502 bad gateway"), "accepted artifact must record touched-path lookup failure");
    const audit = (await fx.store.auditLog(200)).map(e => ({ ...e, data: typeof e.data === 'string' ? JSON.parse(e.data) : e.data }))
      .find(e => e.entity_id === acceptedId && e.action === "accepted");
    assert(audit?.data?.touched_paths_error?.includes("502"), `accepted audit must record touched-path lookup failure got ${JSON.stringify(audit)}`);
  } finally {
    await fx.cleanup();
  }
});

await runCase("positive: /autonomy dashboard route redirects to the fleet autonomy panel", async () => {
  const fx = await makeFixture();
  try {
    const res = await handleDashboardRequest(fx.store, "GET", new URL("http://board.test/autonomy"), new URLSearchParams());
    assert(res.redirect === "/fleet#autonomy", `expected /fleet#autonomy redirect got ${JSON.stringify(res)}`);
    const fleet = await handleDashboardRequest(fx.store, "GET", new URL("http://board.test/fleet"), new URLSearchParams());
    assert(String(fleet.html ?? "").includes('id="autonomy"'), "fleet page should render a named autonomy panel");
  } finally {
    await fx.cleanup();
  }
});

if (failures > 0) {
  console.error(`\n${failures} case(s) failed`);
  process.exit(1);
}
console.log("\nAll autonomy validation cases passed.");
