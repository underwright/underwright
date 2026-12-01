#!/usr/bin/env node
// gh-150 post-deploy validation: executable DoD checks run by the node runner.
// Usage: npm run build && node scripts/validate-gh-150.mjs
// Uses a throwaway SQLite store + temp git repo; touches no shared state.
// Prints PASS/FAIL per case; exits 1 on any failure.
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "uw-gh150-"));
writeFileSync(join(dir, "policy.json"), JSON.stringify({
  dod: {}, enforcement: "observe",
  dispatch: { enabled: false, default_workspace: "ws-1", workspaces: {} },
  validation: { enabled: true },
}));
process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");

const { SqliteStore } = await import("../dist/store.js");
const { createExecutorRegistry } = await import("../dist/node-executors.js");
const { runFromNodeResult } = await import("../dist/validation.js");

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};

const store = new SqliteStore(join(dir, "store.db"));
try {
  const hash = s => createHash("sha256").update(s).digest("hex");
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "val", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["validate"], workspace_ids: ["ws-1"] }, "admin");
  const node = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(node.token);
  const SPEC = { validator: "bash", args: ["validate.sh"] };
  const deliver = () => {
    const t = store.createTask({ title: "f", type: "feature", ac_ids: [] });
    store.claimTask(t.id, "impl");
    store.reportEvidence({ task_id: t.id, agent_id: "impl", kind: "test_run", command: "npm test", exit_code: 0, output: "PASS", ac_ids: [] });
    return t;
  };
  const runNode = async (exit, timedOut = false) => {
    const job = await store.pollNodeJob(node.token, session.session_id, 0);
    const status = exit === 0 && !timedOut ? "done" : "failed";
    await store.finishNodeJob(node.token, session.session_id, job.id, job.lease_token, status, `exit ${exit}`,
      { validation: { exit_code: exit, timed_out: timedOut, ref: job.node_spec?.payload?.ref, commit: "b".repeat(40), phase: "verify" } });
    return job;
  };

  // NEGATIVE: code task without a spec is refused, even with hand-typed PASS evidence.
  const a = deliver();
  const ra = store.completeTask(a.id, "impl");
  check("negative: no spec + self-reported PASS refuses completion", /validation spec required/.test(ra.error ?? "") && store.getTask(a.id).status !== "done", ra.error);

  // POSITIVE: spec → in_review → node exit 0 → done.
  const b = deliver();
  store.setValidation({ task_id: b.id, agent_id: "impl", spec: SPEC });
  const rb = store.completeTask(b.id, "impl");
  check("positive: delivery parks task in_review with a validate job", rb.status === "in_review" && !!rb.validation_job?.id, JSON.stringify(rb.validation_job));
  const job = await runNode(0);
  check("positive: validate job targets the task branch", job.node_spec?.kind === "validate" && job.node_spec.payload.ref === `uw/${b.id}`);
  check("positive: green node verdict completes the task", store.getTask(b.id).status === "done", store.getTask(b.id).status);

  // NEGATIVE: red verdict re-queues to implementer.
  const c = deliver();
  store.setValidation({ task_id: c.id, agent_id: "impl", spec: SPEC });
  store.completeTask(c.id, "impl");
  await runNode(1);
  const msgs = store.inbox("impl");
  check("negative: red verdict re-opens task and mails implementer", store.getTask(c.id).status === "open" && msgs.some(m => /re-queued/.test(m.body)));

  // NEGATIVE: timeout is never green.
  const d = deliver();
  store.setValidation({ task_id: d.id, agent_id: "impl", spec: SPEC });
  store.completeTask(d.id, "impl");
  await runNode(0, true);
  check("negative: timed-out run is an error, task not done", store.listValidationRuns(d.id)[0]?.verdict === "error" && store.getTask(d.id).status !== "done");

  // POSITIVE (executor): real git worktree at ref, commit reported, dirty files ignored.
  const ws = join(dir, "ws");
  const g = (...args) => execFileSync("git", ["-C", ws, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", ws]);
  writeFileSync(join(ws, "check.js"), "process.exit(require('fs').existsSync(__dirname + '/ok') ? 0 : 1)\n");
  g("add", "."); g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "uw/x"); writeFileSync(join(ws, "ok"), ""); g("add", "."); g("commit", "-q", "-m", "feat");
  const head = g("rev-parse", "HEAD"); g("checkout", "-q", "main"); writeFileSync(join(ws, "ok"), "dirty");
  const reg = createExecutorRegistry({ allowed_task_types: ["validate"], workspace_ids: ["w"], repository_ids: [] },
    { workspaces: { w: ws }, validators: { node: { executable: process.execPath } } });
  const exec = (ref, validator = "node") => reg.execute({ id: `j-${ref.replace(/\W/g, "")}-${validator}`, type: "validate", params: { workspace_id: "w", validator, args: ["check.js"], cwd: ".", ref, phase: "verify" } });
  const v = await exec("uw/x");
  check("positive: executor reports exit 0 + commit at task ref", v.metadata?.validation?.exit_code === 0 && v.metadata.validation.commit === head);
  const base = await exec("main");
  check("negative: base ref is red despite dirty working file", runFromNodeResult(base.status, base.metadata).verdict === "fail");
  const denied = await exec("uw/x", "bash");
  check("negative: unapproved validator is denied, not green", runFromNodeResult(denied.status, denied.metadata).verdict === "error", denied.result);
} catch (err) {
  check("script ran without exception", false, String(err?.stack ?? err));
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} case(s) FAILED` : "\nall cases PASS");
process.exit(failed ? 1 : 0);
