import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/store.js";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildValidateSpec, classifyExit, getValidationPolicy, parseValidationSpec, phaseAccepts,
  runFromNodeResult, validationGate, validationSpecHash, validatorNodeEligible,
} from "../src/validation.js";
import { createExecutorRegistry } from "../src/node-executors.js";

// gh-150: executable DoD checks run by the node runner, not agents.

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
let policyPath = "";
function writePolicy(validation: Record<string, unknown> | null = {}) {
  writeFileSync(policyPath, JSON.stringify({
    dod: {}, enforcement: "observe",
    dispatch: { enabled: false, default_workspace: "ws-1", workspaces: {} },
    ...(validation ? { validation } : {}),
  }));
}
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-validation-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  policyPath = join(dir, "policy.json");
  writePolicy();
  process.env.UNDERWRIGHT_POLICY = policyPath;
});
afterEach(() => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach(f => f());
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-validation-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  return { store };
}
async function enrolled(store: any, name = "val") {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["validate"], workspace_ids: ["ws-1"] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  return { ...issued, session };
}
const SPEC = { validator: "bash", args: ["scripts/validate.sh"] };
const COMMIT = "a".repeat(40);
const evidence = (store: any, task_id: string) =>
  store.reportEvidence({ task_id, agent_id: "impl@host", kind: "test_run", command: "npm test", exit_code: 0, output: "PASS", ac_ids: [] });
/** create + claim + self-reported evidence (which alone never satisfies the gate). */
function claimed(store: any, over: Record<string, unknown> = {}) {
  const t = store.createTask({ title: "feature", type: "feature", ac_ids: [], ...over });
  store.claimTask(t.id, "impl@host");
  evidence(store, t.id);
  return t;
}

/** Implementer claims, attaches a spec, delivers → task parks in in_review. */
async function deliver(store: any, over: Record<string, unknown> = {}) {
  const t = claimed(store, over);
  expect(store.setValidation({ task_id: t.id, agent_id: "impl@host", spec: SPEC }).error).toBeUndefined();
  const res = store.completeTask(t.id, "impl@host");
  return { t, res };
}
async function runNode(store: any, node: any, exit: number | null, opts: { status?: "done" | "failed"; timed_out?: boolean } = {}) {
  const job = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(job.node_spec?.kind).toBe("validate");
  const status = opts.status ?? (exit === 0 ? "done" : "failed");
  const meta = { validation: { exit_code: exit, timed_out: opts.timed_out ?? false, ref: job.node_spec.payload.ref, commit: COMMIT, phase: job.node_spec.payload.phase } };
  const fin = await store.finishNodeJob(node.token, node.session.session_id, job.id, job.lease_token, status, `exit ${exit}`, meta);
  expect(fin.error).toBeUndefined();
  return job;
}

describe("validation module (pure)", () => {
  it("parses specs and explicit waivers, rejects junk", () => {
    expect("spec" in parseValidationSpec(SPEC)).toBe(true);
    expect("spec" in parseValidationSpec(JSON.stringify({ none: true, reason: "docs only" }))).toBe(true);
    expect("error" in parseValidationSpec({ none: true })).toBe(true);              // waiver needs a reason
    expect("error" in parseValidationSpec({ validator: "../bin/sh" })).toBe(true);   // ids only, no paths
    expect("error" in parseValidationSpec({ validator: "bash", ref: "../x" })).toBe(true);
    expect("error" in parseValidationSpec({ validator: "bash", command: "rm -rf /" })).toBe(true); // strict
    expect("error" in parseValidationSpec("")).toBe(true);
  });
  it("exit-code contract: 0 pass, 1 fail, else error; timeouts never pass", () => {
    expect(classifyExit(0)).toBe("pass");
    expect(classifyExit(1)).toBe("fail");
    expect(classifyExit(2)).toBe("error");
    expect(classifyExit(null)).toBe("error");
    expect(classifyExit(0, true)).toBe("error");
    expect(phaseAccepts("verify", "pass")).toBe(true);
    expect(phaseAccepts("baseline", "fail")).toBe(true);
    expect(phaseAccepts("baseline", "error")).toBe(false);
  });
  it("a runner claiming failed with exit 0, or missing metadata, is not green", () => {
    expect(runFromNodeResult("failed", { validation: { exit_code: 0 } }).verdict).toBe("error");
    expect(runFromNodeResult("done", undefined).verdict).toBe("error");
    expect(runFromNodeResult("done", { validation: { exit_code: 0, commit: "not-a-sha" } }).commit).toBe("");
  });
  it("policy knobs: defaults, timeout clamp, node and harness eligibility", () => {
    expect(getValidationPolicy({} as any).enabled).toBe(false);
    const vp = getValidationPolicy({ validation: { timeout_seconds: 60, nodes: ["n1", "n2"], exclude_harness_nodes: ["claude"], on_fail: "escalate", max_failures: 2 } } as any);
    expect(vp).toMatchObject({ enabled: true, timeout_seconds: 60, on_fail: "escalate", max_failures: 2, require_types: ["feature", "bug", "tdd"] });
    expect(validatorNodeEligible(vp, "n3")).toBe(false);
    expect(validatorNodeEligible(vp, "n1", JSON.stringify({ harnesses: [{ id: "codex", installed: true }] }))).toBe(true);
    expect(validatorNodeEligible(vp, "n2", JSON.stringify({ harnesses: [{ id: "claude", installed: true }] }))).toBe(false);
    const spec = buildValidateSpec({ task_id: "gh-1", spec: { version: 1, validator: "bash", args: [], cwd: ".", timeout_seconds: 3000 }, phase: "verify", workspace_id: "w", policy: vp });
    expect(spec.timeout_seconds).toBe(60);
    expect(spec.payload.ref).toBe("uw/gh-1");
  });
  it("gate: required types refuse without a spec; waiver completes; spec pends until green", () => {
    const policy = getValidationPolicy({ validation: {} } as any);
    expect(validationGate({ policy, task: { type: "feature" } }).action).toBe("refuse");
    expect(validationGate({ policy, task: { type: "review" } }).action).toBe("complete");
    expect(validationGate({ policy, task: { type: "feature", validation: JSON.stringify({ none: true, reason: "x" }) } }).action).toBe("complete");
    expect(validationGate({ policy, task: { type: "feature", validation: JSON.stringify(SPEC) } }).action).toBe("pending");
    expect(validationGate({ policy, task: { type: "feature", validation: JSON.stringify(SPEC) }, latestVerify: { verdict: "fail" } }).action).toBe("pending");
    expect(validationGate({ policy, task: { type: "feature", validation: JSON.stringify(SPEC) }, latestVerify: { verdict: "pass" } }).action).toBe("complete");
    expect(validationSpecHash({ ...SPEC, version: 1, cwd: "." } as any)).toBe(validationSpecHash({ cwd: ".", version: 1, args: SPEC.args, validator: "bash" } as any));
  });
});

describe("validation queue (SqliteStore)", () => {
  it("validation disabled: completion behaves as before (no gate)", async () => {
    writePolicy(null);
    const { store } = fixture();
    const t = claimed(store);
    expect(store.completeTask(t.id, "impl@host").error).toBeUndefined();
    expect(store.getTask(t.id).status).toBe("done");
  });

  it("complete_task refuses code tasks without a spec; non-code tasks may waive explicitly", async () => {
    const { store } = fixture();
    const t = claimed(store);
    expect(store.completeTask(t.id, "impl@host").error).toMatch(/validation spec required/);
    // A waiver is not allowed for a code type…
    expect(store.setValidation({ task_id: t.id, agent_id: "impl@host", spec: { none: true, reason: "trust me" } }).error).toMatch(/require an executable/);
    // …and the hand-typed PASS evidence already filed does not satisfy the gate.
    expect(store.completeTask(t.id, "impl@host").error).toMatch(/validation spec required/);
    expect(store.getTask(t.id).status).not.toBe("done");

    const d = claimed(store, { title: "docs", type: "docs" });
    expect(store.setValidation({ task_id: d.id, agent_id: "impl@host", spec: { none: true, reason: "docs only" } }).error).toBeUndefined();
    expect(store.completeTask(d.id, "impl@host").error).toBeUndefined();
    expect(store.getTask(d.id).status).toBe("done");
    expect(JSON.stringify(store.auditLog(200))).toContain("validation_set");
  });

  it("only the claimant may set the spec", async () => {
    const { store } = fixture();
    const t = claimed(store);
    expect(store.setValidation({ task_id: t.id, agent_id: "other@host", spec: SPEC }).error).toMatch(/claimed by/);
  });

  it("green verify on the node completes the parked task and records exit/ref/commit", async () => {
    const { store } = fixture();
    const node = await enrolled(store);
    const { t, res } = await deliver(store);
    expect(res.status).toBe("in_review");
    expect(res.validation_job?.id).toBeTruthy();
    expect(store.getTask(t.id).status).toBe("in_review");
    // Agent cannot complete it out of in_review while pending.
    expect(store.completeTask(t.id, "impl@host").status).toBe("in_review");

    const job = await runNode(store, node, 0);
    expect(job.node_spec.payload).toMatchObject({ validator: "bash", args: ["scripts/validate.sh"], ref: `uw/${t.id}`, phase: "verify" });
    const task = store.getTask(t.id);
    expect(task.status).toBe("done");
    const [run] = store.listValidationRuns(t.id);
    expect(run).toMatchObject({ phase: "verify", verdict: "pass", exit_code: 0, ref: `uw/${t.id}`, commit_sha: COMMIT, node_id: node.node_id, stale: 0 });
    const ev = store.getEvidence(t.id) as any[];
    expect(ev.some(e => e.agent_id === `node:${node.node_id}` && e.command.includes(COMMIT))).toBe(true);
    expect(task.artifacts.some((a: any) => a.title === "validation verify: pass")).toBe(true);
  });

  it("red verify re-queues to the implementer with the verdict attached", async () => {
    const { store } = fixture();
    const node = await enrolled(store);
    const { t } = await deliver(store);
    await runNode(store, node, 1);
    const task = store.getTask(t.id);
    expect(task.status).toBe("open");
    expect(task.artifacts.some((a: any) => a.title === "validation verify: fail")).toBe(true);
    const inbox = store.inbox("impl@host") as any[];
    expect(inbox.some(m => /validation fail/.test(m.body) && /re-queued to you/.test(m.body))).toBe(true);
    // No auto re-run of a red verify without re-delivery or force.
    expect(store.requestValidation(t.id, "verify", "impl@host").skipped).toMatch(/latest verify verdict is fail/);
    // Re-delivery stales the red run and queues a fresh validate job.
    store.claimTask(t.id, "impl@host");
    const again = store.completeTask(t.id, "impl@host");
    expect(again.status).toBe("in_review");
    expect(store.listValidationRuns(t.id)[0].stale).toBe(1);
    await runNode(store, node, 0);
    expect(store.getTask(t.id).status).toBe("done");
  });

  it("timeouts and harness errors are never green", async () => {
    const { store } = fixture();
    const node = await enrolled(store);
    const { t } = await deliver(store);
    await runNode(store, node, 0, { status: "failed", timed_out: true });
    expect(store.listValidationRuns(t.id)[0].verdict).toBe("error");
    expect(store.getTask(t.id).status).toBe("open");
  });

  it("escalates to the human per policy instead of re-queuing", async () => {
    writePolicy({ on_fail: "escalate" });
    const { store } = fixture();
    const node = await enrolled(store);
    const { t } = await deliver(store);
    await runNode(store, node, 1);
    const task = store.getTask(t.id);
    expect(task.status).toBe("in_review");
    expect(task.artifacts.some((a: any) => a.kind === "blocked" && /validation failed/.test(a.title))).toBe(true);
    expect((store.inbox("human") as any[]).some(m => /escalated/.test(m.body))).toBe(true);
  });

  it("escalates after max_failures red runs", async () => {
    writePolicy({ max_failures: 1 });
    const { store } = fixture();
    const node = await enrolled(store);
    const { t } = await deliver(store);
    await runNode(store, node, 1);
    expect(store.getTask(t.id).status).toBe("in_review");
    expect((store.inbox("human") as any[]).some(m => /escalated after 1/.test(m.body))).toBe(true);
  });

  it("changing the spec stales prior verdicts", async () => {
    const { store } = fixture();
    const node = await enrolled(store);
    const t = claimed(store);
    store.setValidation({ task_id: t.id, agent_id: "impl@host", spec: SPEC });
    store.requestValidation(t.id, "verify", "impl@host");
    await runNode(store, node, 0);
    expect(store.listValidationRuns(t.id)[0].stale).toBe(0);
    store.setValidation({ task_id: t.id, agent_id: "impl@host", spec: { ...SPEC, args: ["other.sh"] } });
    expect(store.listValidationRuns(t.id)[0].stale).toBe(1);
    // Green from the old spec no longer counts: delivery parks again.
    expect(store.completeTask(t.id, "impl@host").status).toBe("in_review");
  });

  it("baseline must be red by assertion; passing or erroring baselines are rejected", async () => {
    const { store } = fixture();
    const node = await enrolled(store);
    const t = claimed(store);
    store.setValidation({ task_id: t.id, agent_id: "impl@host", spec: SPEC });
    store.requestValidation(t.id, "baseline", "impl@host");
    const job = await runNode(store, node, 0);
    expect(job.node_spec.payload.ref).toBe("main");
    expect((store.inbox("impl@host") as any[]).some(m => /baseline .* rejected/.test(m.body))).toBe(true);
    store.requestValidation(t.id, "baseline", "impl@host");
    await runNode(store, node, 1);
    expect(JSON.stringify(store.auditLog(200))).toContain("validation_baseline_accepted");
  });

  it("validate jobs only route to eligible nodes", async () => {
    const { store } = fixture();
    const a = await enrolled(store, "a");
    const b = await enrolled(store, "b");
    writePolicy({ nodes: [b.node_id] });
    await deliver(store);
    expect((await store.pollNodeJob(a.token, a.session.session_id, 0)).node_spec).toBeUndefined();
    expect((await store.pollNodeJob(b.token, b.session.session_id, 0)).node_spec?.kind).toBe("validate");
    writePolicy({ nodes: ["nobody"] });
    const t = claimed(store);
    store.setValidation({ task_id: t.id, agent_id: "impl@host", spec: SPEC });
    expect(store.requestValidation(t.id, "verify", "impl@host").error).toMatch(/no node eligible/);
  });
});

describe("validate executor (real git + subprocess)", () => {
  function repo() {
    const ws = mkdtempSync(join(tmpdir(), "uw-val-ws-"));
    cleanup.push(() => rmSync(ws, { recursive: true, force: true }));
    const g = (...a: string[]) => execFileSync("git", ["-C", ws, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
    g("init", "-q", "-b", "main");
    writeFileSync(join(ws, "check.js"), "process.exit(require('fs').existsSync(__dirname + '/feature.txt') ? 0 : 1)\n");
    g("add", "."); g("commit", "-q", "-m", "base");
    g("checkout", "-q", "-b", "uw/gh-1");
    writeFileSync(join(ws, "feature.txt"), "done\n");
    g("add", "."); g("commit", "-q", "-m", "feature");
    const head = g("rev-parse", "HEAD");
    g("checkout", "-q", "main");
    // An uncommitted file in the implementer's dir must not leak into validation.
    writeFileSync(join(ws, "feature.txt"), "dirty\n");
    return { ws, head };
  }
  const reg = (ws: string) => createExecutorRegistry(
    { allowed_task_types: ["validate"], workspace_ids: ["w1"], repository_ids: [] } as any,
    { workspaces: { w1: ws }, validators: { node: { executable: process.execPath } } } as any,
  );
  const vtask = (ref: string, phase: "baseline" | "verify", validator = "node") =>
    ({ id: `j-${phase}-${ref.replace(/\W/g, "")}`, type: "validate" as const, params: { workspace_id: "w1", validator, args: ["check.js"], cwd: ".", ref, phase } });

  it("verify runs committed task-branch content and reports exit/ref/commit", async () => {
    const { ws, head } = repo();
    const r = await reg(ws).execute(vtask("uw/gh-1", "verify"));
    expect(r.status).toBe("done");
    expect(r.metadata?.validation).toMatchObject({ exit_code: 0, ref: "uw/gh-1", commit: head, phase: "verify" });
    expect(runFromNodeResult(r.status, r.metadata).verdict).toBe("pass");
  });
  it("baseline on main is red even though the working dir has an uncommitted file", async () => {
    const { ws } = repo();
    const r = await reg(ws).execute(vtask("main", "baseline"));
    expect(r.metadata?.validation).toMatchObject({ exit_code: 1, phase: "baseline" });
    expect(runFromNodeResult(r.status, r.metadata).verdict).toBe("fail");
  });
  it("unapproved validators and missing refs are denied as errors, not passes", async () => {
    const { ws } = repo();
    const bad = await reg(ws).execute(vtask("uw/gh-1", "verify", "bash"));
    expect(bad.status).toBe("failed");
    expect(runFromNodeResult(bad.status, bad.metadata).verdict).toBe("error");
    const missing = await reg(ws).execute(vtask("uw/nope", "verify"));
    expect(missing.result).toMatch(/not found/);
    expect(runFromNodeResult(missing.status, missing.metadata).verdict).toBe("error");
  });
});
