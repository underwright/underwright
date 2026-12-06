#!/usr/bin/env node
// gh-117 post-deploy validation: versioned prompt registry + workflow-as-data.
// Run from the deployed checkout/package root after `npm run build`:
//
//   node scripts/validate-gh-117.mjs
//
// Requirements: built dist/ and the shipped prompts/ dir next to it. No store,
// network or identity needed — fixtures are temp dirs/files, removed at exit.
// Every case prints PASS/FAIL; exit code is non-zero on any FAIL.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilePromptProvider, setPromptProvider } from "../dist/prompts.js";
import { LAUNCH_PROMPT } from "../dist/dispatcher.js";
import { buildLaunchSpec } from "../dist/node-dispatch.js";
import { loadPolicy } from "../dist/policy.js";
import { needsGroom, groomExitGate } from "../dist/groom.js";
import { DEFAULT_WORKFLOW, parseWorkflow, transitionAllowed } from "../dist/workflow.js";

let failed = 0;
const report = (ok, name, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(String(e?.message ?? e)); } };
const dir = mkdtempSync(join(tmpdir(), "uw-gh117-"));
const input = { workspace: "w", harness: "claude", agentId: "claude@h", host: "h", taskId: "gh-1", jobId: "job-1" };

try {
  // --- prompt registry -------------------------------------------------------
  const shipped = new FilePromptProvider([]);
  const names = shipped.list().map(t => `${t.name}@${t.version}`);
  for (const n of ["launch@1", "launch-resume@1", "groom-task@1", "groom-escalation@1"]) {
    report(names.includes(n), `positive: shipped prompt ${n} is addressable`, names.join(", "));
  }
  const spec = buildLaunchSpec(input).payload.prompt;
  report(spec.startsWith("You are claude@h on h. Task gh-1") && spec.endsWith("Job: job-1.") && !spec.includes("{{"),
    "positive: launch spec renders the shipped launch prompt with no placeholders left");
  report(LAUNCH_PROMPT.includes("{{task_id}}") && LAUNCH_PROMPT.includes("UW-RESULT"), "positive: LAUNCH_PROMPT export still exposes the template");
  report(throws(() => shipped.getTemplate("launch", 99), /not found/), "negative: unknown prompt version is refused");
  report(throws(() => shipped.getPrompt("launch", { version: 1, vars: {} }), /missing vars/), "negative: rendering with missing vars is refused");

  writeFileSync(join(dir, "launch.md"), "---\nname: launch\nversion: 1\nvars: [task_id, agent_id, host, job_id]\n---\nORG {{task_id}}\n");
  writeFileSync(join(dir, "launch-resume.md"), "---\nname: launch-resume\nversion: 9\nvars: [resume]\n---\nSTALE {{resume}}\n");
  setPromptProvider(new FilePromptProvider([dir]));
  report(buildLaunchSpec(input).payload.prompt === "ORG gh-1", "positive: same-version override replaces the launch prompt");
  report(buildLaunchSpec({ ...input, resumeContext: "x" }).payload.prompt === "ORG gh-1 RESUMING AFTER BLOCKER RESOLVED: x",
    "negative: override with a different version is ignored (shipped launch-resume@1 used)");
  setPromptProvider(null);

  // --- workflow as policy data ----------------------------------------------
  const base = { dod: {}, enforcement: "observe" };
  report(needsGroom("feature", base) && !needsGroom("review", base), "positive: default workflow grooms features, skips reviews");
  report(transitionAllowed(DEFAULT_WORKFLOW, "done", "open"), "positive: default workflow allows every transition (unchanged behavior)");
  const custom = { ...base, lifecycle: { workflow: { phases: [{ id: "groom", applies_to: ["bug"] }], transitions: { open: ["claimed"] } } } };
  report(!needsGroom("feature", custom) && needsGroom("bug", custom), "positive: policy phases decide groom membership");
  report(groomExitGate({ id: "g", type: "groom" }, [{ id: "s", status: "open", ac_ids: [] }], { ...custom, dor: { require_ac_ids: true } }) === null,
    "positive: removing the dor gate from the groom phase turns the gate off");
  report(!transitionAllowed(parseWorkflow(custom.lifecycle.workflow), "open", "done"), "negative: a transition the policy omits is refused");
  const bad = join(dir, "bad.json");
  writeFileSync(bad, JSON.stringify({ lifecycle: { workflow: { phases: [{ id: "groom", gates: ["nope"] }] } } }));
  report(throws(() => loadPolicy(bad), /unknown gate "nope"/), "negative: policy with an unknown gate fails at load");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `${failed} FAIL` : "all PASS");
process.exit(failed ? 1 : 0);
