#!/usr/bin/env node
// gh-155 post-deploy validation: configurable repo rubrics.
// Uses the covasant/Aura rubric from the deployed policy file
// (UW_POLICY_SOURCE, default ./underwright.policy.json) against a temp
// SQLite store and a temp enrolled node, driving the real store paths:
//   AC evidence_match
//     negative: block rubric refuses completion with no matching evidence row
//     positive: a matching scripts/validate/<n>.py run lets it complete
//     positive: the shipped Aura warn-severity match annotates, does not block
//   AC aura-launch-agent-job-spec-contains-the-rubric
//     positive: Aura task's launch-agent prompt contains the rubric prompt
//     negative: a non-Aura task's prompt does not
//   AC completed-aura-task-spawns-a-review-of-review
//     positive: completion spawns a review_of task with the rubric checklist,
//               claimed by a different-harness agent
//     negative: the implementer cannot claim its own review
// Requirements: `npm run build` first (imports dist/). No shared state touched;
// temp dir removed on exit. Prints PASS/FAIL, exits non-zero on any failure.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = process.env.UW_POLICY_SOURCE ?? "underwright.policy.json";
const AURA_RUBRIC = JSON.parse(readFileSync(source, "utf8")).rubrics?.["covasant/Aura"];
if (!AURA_RUBRIC) { console.log(`FAIL preflight — no covasant/Aura rubric in ${source}`); process.exit(1); }

const dir = mkdtempSync(join(tmpdir(), "uw-validate-155-"));
const policyPath = join(dir, "policy.json");
process.env.UNDERWRIGHT_POLICY = policyPath;
process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
const writePolicy = (p) => writeFileSync(policyPath, JSON.stringify({ dod: {}, enforcement: "observe", ...p }));
writePolicy({});

const { SqliteStore } = await import("../../dist/store.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const AURA = "https://github.com/covasant/Aura/issues/4242";
const IMPL = "claude@validator";
let n = 0;
const newStore = () => new SqliteStore(join(dir, `s${n++}.db`));
const claimedFeature = (s) => {
  const t = s.createTask({ title: "aura feature", spec_ref: AURA, type: "feature", estimate: "M", ac_ids: ["ac1"] });
  s.claimTask(t.id, IMPL);
  s.reportEvidence({ task_id: t.id, agent_id: IMPL, kind: "test_run", command: "uv run pytest", output: "ok", exit_code: 0, ac_ids: ["ac1"] });
  return t;
};

try {
  // --- AC evidence_match
  writePolicy({ rubrics: { "covasant/Aura": { enforcement: "block", dod: { types: ["feature"],
    evidence_match: [{ kind: "test_run", pattern: "scripts/validate/\\d+\\.py", desc: "no validator run" }] } } } });
  let s = newStore();
  let t = claimedFeature(s);
  const denied = s.completeTask(t.id, IMPL);
  check("evidence_match: block refuses without matching row", String(denied.error ?? "").includes("no validator run"), denied.error);
  s.reportEvidence({ task_id: t.id, agent_id: IMPL, kind: "test_run", command: "python scripts/validate/4242.py", output: "PASS", exit_code: 0, ac_ids: ["ac1"] });
  const ok = s.completeTask(t.id, IMPL);
  check("evidence_match: matching row allows completion", ok.completed === t.id, ok.error);
  s.close();

  writePolicy({ rubrics: { "covasant/Aura": { ...AURA_RUBRIC, review: undefined } } });
  s = newStore();
  t = claimedFeature(s);
  const warned = s.completeTask(t.id, IMPL);
  check("evidence_match: shipped Aura warn check annotates, does not block",
    warned.completed === t.id && (warned.warnings ?? []).join(" ").includes("scripts/validate/"), JSON.stringify(warned.warnings));
  s.close();

  // --- AC launch spec
  writePolicy({
    dispatch: { enabled: true, default_workspace: "underwright", harness_order: ["claude"],
      workspaces: { "covasant/Aura": "aura4", "underwright/underwright": "underwright" } },
    rubrics: { "covasant/Aura": AURA_RUBRIC },
  });
  for (const [label, spec_ref, expectRubric] of [
    ["Aura launch-agent prompt contains rubric", AURA, true],
    ["non-Aura launch-agent prompt omits Aura rubric", "https://github.com/underwright/underwright/issues/1", false],
  ]) {
    s = newStore();
    const secret = randomBytes(32).toString("hex");
    const e = await s.createNodeEnrollment({ version: 1, name: "node", device_secret_hash: createHash("sha256").update(secret).digest("hex"), platform: "linux", arch: "x64" });
    await s.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["aura4", "underwright"], repository_ids: [] }, "admin");
    const issued = await s.exchangeNodeEnrollment(e.id, secret);
    const session = await s.startNodeSession(issued.token);
    await s.putNodeCapabilities(issued.token, session.session_id, 1, { protocol_version: 1, max_concurrency: 1,
      supported_operation_kinds: ["launch-agent"], features: [],
      harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] });
    const task = s.createTask({ title: "dispatch", spec_ref, type: "feature", estimate: "M", ac_ids: ["ac1"] });
    const leased = await s.pollNodeJob(issued.token, session.session_id, 0);
    const prompt = String(leased?.node_spec?.payload?.prompt ?? "");
    check(label, leased?.task_id === task.id && prompt.includes(AURA_RUBRIC.prompt) === expectRubric,
      `job=${leased?.id ?? "none"} kind=${leased?.node_spec?.kind ?? "-"}`);
    s.close();
  }

  // --- AC auto-review
  writePolicy({
    dispatcher: { enabled: true, idle_minutes: 60, max_tasks_per_agent: 0,
      review: { require_different_harness: true, prefer_stronger: false, require_tier_floor: false } },
    rubrics: { "covasant/Aura": AURA_RUBRIC },
  });
  s = newStore();
  s.claimTask(s.createTask({ title: "warm", type: "docs", estimate: "S", ac_ids: ["x"] }).id, "codex@validator");
  t = claimedFeature(s);
  s.reportEvidence({ task_id: t.id, agent_id: IMPL, kind: "test_run", command: "python scripts/validate/4242.py", output: "PASS", exit_code: 0, ac_ids: ["ac1"] });
  s.completeTask(t.id, IMPL);
  const reviewId = s.getTask(t.id).reviews?.[0];
  const r = reviewId ? s.getTask(reviewId) : null;
  check("completion spawns review_of task with rubric checklist",
    !!r && r.type === "review" && r.review_of === t.id && r.description === AURA_RUBRIC.review.checklist, reviewId ?? "no review");
  const claimer = r?.claim?.agent_id ?? "";
  check("review claimed by a different harness", !!claimer && claimer.split("@")[0] !== IMPL.split("@")[0], claimer || "unclaimed");
  if (r) {
    s.releaseTask(r.id, claimer);
    const self = s.claimTask(r.id, IMPL);
    check("implementer refused its own review", !!self.error, self.error ?? "claim succeeded");
  }
  s.close();
} catch (err) {
  check("validator ran without exception", false, err?.stack ?? String(err));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((x) => !x).length;
console.log(failed ? `FAIL ${failed}/${results.length} checks failed` : `PASS all ${results.length} checks`);
process.exit(failed ? 1 : 0);
