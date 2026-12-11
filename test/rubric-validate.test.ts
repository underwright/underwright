// task-3507c835: rubric validation gate — config resolution, re-run/compare,
// and the block/warn transitions on both store backends.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { Policy } from "../src/policy.js";
import {
  getValidation, validationDecision, buildValidationScript, parseValidationRun, compareValidation,
  claimedHeadSha, parseDedupeKey, validationDedupeKey, scriptCommandNames, RUBRIC_ACTOR,
} from "../src/rubric-validate.js";

const AURA = "https://github.com/covasant/Aura/issues/7";
const SHA = "abcdef1234567";

describe("validation-config", () => {
  const policy: Policy = {
    dod: {}, enforcement: "warn",
    rubrics: {
      "covasant/Aura": {
        enforcement: "block",
        validate: {
          commands: ["npm run build", { name: "test", command: "npm test" }],
          timeout_seconds: 60, types: ["bug", "feature"],
          by_type: { docs: { commands: ["npm run lint:docs"] } },
        },
      },
      "*": { validate: { commands: ["make check"] } },
      "empty/repo": { validate: { commands: [] } },
    },
  };

  it("repo wins over *, inherits enforcement, names commands", () => {
    const v = getValidation("covasant/Aura", "bug", policy)!;
    expect(v.enforcement).toBe("block");
    expect(v.timeout_seconds).toBe(60);
    expect(v.commands).toEqual([{ name: "cmd1", command: "npm run build" }, { name: "test", command: "npm test" }]);
    const star = getValidation("other/repo", "bug", policy)!;
    expect(star.commands[0].command).toBe("make check");
    expect(star.enforcement).toBe("warn");
    expect(star.timeout_seconds).toBe(900);
  });

  it("types scopes the gate; by_type overrides per type", () => {
    expect(getValidation("covasant/Aura", "chore", policy)).toBeUndefined();
    expect(getValidation("covasant/Aura", "docs", policy)!.commands).toEqual([{ name: "cmd1", command: "npm run lint:docs" }]);
  });

  it("no validate block or no commands → no gate", () => {
    expect(getValidation("empty/repo", "bug", policy)).toBeUndefined();
    expect(getValidation("x/y", "bug", { dod: {}, enforcement: "warn" })).toBeUndefined();
  });

  it("dedupe key round-trips", () => {
    expect(parseDedupeKey(validationDedupeKey("task-1:x", SHA))).toEqual({ task_id: "task-1:x", sha: SHA });
    expect(parseDedupeKey("dispatch:task-1")).toBeNull();
  });
});

describe("validation decision + compare", () => {
  const ev = (o: any) => ({ id: `ev-${Math.random().toString(16).slice(2, 8)}`, agent_id: "claude@x", exit_code: 0, output: "", command: "", ...o });

  it("claimed head is the latest live agent head_sha", () => {
    const rows = [ev({ kind: "test_run", output: `head_sha: ${SHA}` }), ev({ kind: "test_run", output: "head_sha: 1111111aaaa", rejected_at: "x" })];
    expect(claimedHeadSha(rows)).toBe(SHA);
  });

  it("NEGATIVE: unverifiable pass (no head_sha) is refused under block, warned otherwise", () => {
    const rows = [ev({ kind: "test_run", output: "all green" })];
    expect(validationDecision(rows, { enforcement: "block" }).action).toBe("refuse");
    expect(validationDecision(rows, { enforcement: "warn" }).action).toBe("warn");
  });

  it("submits when unverified, proceeds on a passing verification, refuses a failed one", () => {
    const rows = [ev({ kind: "test_run", output: `head_sha: ${SHA}` })];
    expect(validationDecision(rows, { enforcement: "block" })).toEqual({ action: "submit", sha: SHA });
    const pass = ev({ kind: "ci_check", agent_id: RUBRIC_ACTOR, exit_code: 0, output: `head_sha: ${SHA}\nPASS` });
    expect(validationDecision([...rows, pass], { enforcement: "block" }).action).toBe("proceed");
    const fail = ev({ kind: "ci_check", agent_id: RUBRIC_ACTOR, exit_code: 1, output: `head_sha: ${SHA}\nFAIL` });
    expect(validationDecision([...rows, fail], { enforcement: "block" }).action).toBe("refuse");
  });

  it("match: passing re-run with consistent coverage has no findings", () => {
    const run = parseValidationRun({ commands: [{ name: "test" }] },
      `::uw-validate:: head ${SHA}\nLines : 80%\n::uw-validate:: test exit=0\n`, "done");
    expect(run.ok).toBe(true);
    const cmp = compareValidation([ev({ kind: "test_run" }), ev({ kind: "coverage", output: "Lines : 80.5%" })], run);
    expect(cmp).toEqual({ ok: true, findings: [], reject: [] });
  });

  it("mismatch: failed re-run implicates reported passes; inflated coverage is caught", () => {
    const passed = ev({ kind: "test_run" });
    const cov = ev({ kind: "coverage", output: "Lines : 95%" });
    const failRun = parseValidationRun({ commands: [{ name: "test" }] }, "::uw-validate:: test exit=1\n", "failed");
    const c1 = compareValidation([passed], failRun);
    expect(c1.ok).toBe(false);
    expect(c1.reject).toEqual([passed.id]);
    const covRun = parseValidationRun({ commands: [{ name: "test" }] }, "Lines : 60%\n::uw-validate:: test exit=0\n", "done");
    const c2 = compareValidation([passed, cov], covRun);
    expect(c2.reject).toEqual([cov.id]);
    expect(c2.findings[0].message).toContain("exceeds re-run");
  });

  it("a declared command with no exit marker counts as failed", () => {
    const run = parseValidationRun({ commands: [{ name: "a" }, { name: "b" }] }, "::uw-validate:: a exit=0\n", "done");
    expect(run.ok).toBe(false);
    expect(run.results[1]).toEqual({ name: "b", exit_code: -1 });
  });
});

// ── real execution: the generated script, a real git repo ────────────────────

const dirs: string[] = [];
afterEach(() => { delete process.env.UNDERWRIGHT_POLICY; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function gitRepo(): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), "uw-validate-repo-"));
  dirs.push(dir);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "ok.txt"), "ok\n");
  writeFileSync(join(dir, "cov.sh"), "echo 'Lines : 60%'\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return { dir, sha: git("rev-parse", "HEAD") };
}

function runScript(script: string, cwd: string) {
  const r = spawnSync("/bin/sh", ["-c", script], { cwd, encoding: "utf8" });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

describe("generated validation script (real shell + git)", () => {
  it("runs each command in a detached worktree at the claimed sha", () => {
    const { dir, sha } = gitRepo();
    const cfg = getValidation(null, "bug", { dod: {}, enforcement: "block",
      rubrics: { "*": { validate: { commands: [{ name: "has_ok", command: "test -f ok.txt" }, { name: "missing", command: "test -f nope.txt" }] } } } })!;
    const script = buildValidationScript(cfg, sha);
    expect(scriptCommandNames(script)).toEqual([{ name: "has_ok" }, { name: "missing" }]);
    const r = runScript(script, dir);
    expect(r.status).toBe(1);
    const run = parseValidationRun(cfg, r.output, "failed");
    expect(run.head).toBe(sha);
    expect(run.results).toEqual([{ name: "has_ok", exit_code: 0 }, { name: "missing", exit_code: 1 }]);
    // the runner's checkout is untouched and the temp worktree is cleaned up
    expect(execFileSync("git", ["worktree", "list"], { cwd: dir, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
  });

  it("NEGATIVE: an unknown sha fails checkout", () => {
    const { dir } = gitRepo();
    const cfg = getValidation(null, "bug", { dod: {}, enforcement: "block", rubrics: { "*": { validate: { commands: ["true"] } } } })!;
    const r = runScript(buildValidationScript(cfg, "deadbeefdeadbeef"), dir);
    expect(r.status).not.toBe(0);
    expect(parseValidationRun(cfg, r.output, "failed").checkout_failed).toBe(true);
  });

  it("rejects a non-sha before building shell", () => {
    const cfg = getValidation(null, "bug", { dod: {}, enforcement: "block", rubrics: { "*": { validate: { commands: ["true"] } } } })!;
    expect(() => buildValidationScript(cfg, "HEAD; rm -rf /")).toThrow();
  });
});

// ── store transitions, run on SQLite and (when configured) Postgres ──────────

type AnyStore = any;
const RUNNER = "runner@test";
const AGENT = "claude@laptop";

function writePolicy(pol: object) {
  const dir = mkdtempSync(join(tmpdir(), "uw-validate-"));
  dirs.push(dir);
  process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
  writeFileSync(process.env.UNDERWRIGHT_POLICY, JSON.stringify(pol));
  return dir;
}

const blockPolicy = (commands: any[], extra: object = {}) => ({
  dod: {}, enforcement: "warn",
  rubrics: { "covasant/Aura": { enforcement: "block", validate: { commands, types: ["bug"], ...extra } } },
});
const warnPolicy = (commands: any[]) => ({
  dod: {}, enforcement: "warn",
  rubrics: { "covasant/Aura": { enforcement: "warn", validate: { commands } } },
});

/** Act as the job runner: lease the validation job, execute it for real in
 *  `repo`, and finish it with the captured output. */
async function runValidationJob(store: AnyStore, repo: string) {
  const job = await store.nextJob(RUNNER);
  expect(job?.dedupe_key).toMatch(/^validate:/);
  const r = runScript(job.command, repo);
  await store.finishJob(job.id, r.status === 0 ? "done" : "failed", r.output, RUNNER, job.lease_token);
  return job;
}

async function seed(store: AnyStore, sha: string | null, extra: any[] = [], type = "bug") {
  const t = await store.createTask({ title: "fix it", spec_ref: AURA, type, estimate: "M", ac_ids: ["ac1"] });
  await store.claimTask(t.id, AGENT);
  await store.reportEvidence({ task_id: t.id, agent_id: AGENT, kind: "test_run", command: "npm test",
    output: sha ? `head_sha: ${sha}\nall green` : "all green", exit_code: 0, ac_ids: ["ac1"] });
  for (const e of extra) await store.reportEvidence({ task_id: t.id, agent_id: AGENT, ...e });
  return t;
}

function scenarios(name: string, make: () => Promise<AnyStore>, enabled = true) {
  const d = enabled ? describe : describe.skip;
  d(`rubric validation gate — ${name}`, () => {
    it("POSITIVE block/match: pending in_review, then closed by the rubric with ci_check evidence", async () => {
      const { dir, sha } = gitRepo();
      writePolicy(blockPolicy([{ name: "has_ok", command: "test -f ok.txt" }]));
      const store = await make();
      try {
        const t = await seed(store, sha);
        const res = await store.completeTask(t.id, AGENT);
        expect(res.error).toBeUndefined();
        expect(res.validation_pending.head_sha).toBe(sha);
        expect((await store.getTask(t.id)).status).toBe("in_review");
        // repeat complete while pending reuses the live job
        const again = await store.completeTask(t.id, AGENT);
        expect(again.validation_pending.job_id).toBe(res.validation_pending.job_id);
        await runValidationJob(store, dir);
        expect((await store.getTask(t.id)).status).toBe("done");
        const ci = (await store.getEvidence(t.id)).filter((e: any) => e.agent_id === RUBRIC_ACTOR);
        expect(ci).toHaveLength(1);
        expect(ci[0].kind).toBe("ci_check");
        expect(ci[0].exit_code).toBe(0);
        expect(ci[0].output).toContain(`head_sha: ${sha}`);
        const audit = JSON.stringify(await store.auditLog(200));
        expect(audit).toContain("validation_passed");
      } finally { await store.close(); }
    });

    it("NEGATIVE block/mismatch: reported pass, re-run fails → evidence rejected, task reopened with findings", async () => {
      const { dir, sha } = gitRepo();
      writePolicy(blockPolicy([{ name: "missing", command: "test -f nope.txt" }]));
      const store = await make();
      try {
        const t = await seed(store, sha);
        await store.completeTask(t.id, AGENT);
        await runValidationJob(store, dir);
        const task = await store.getTask(t.id);
        expect(task.status).toBe("open");
        expect(task.claim ?? null).toBeNull();
        const agentEv = (await store.getEvidence(t.id)).filter((e: any) => e.agent_id === AGENT);
        expect(agentEv[0].rejected_at).toBeTruthy();
        expect(agentEv[0].rejected_reason).toContain("mismatch");
        const findings = (await store.listArtifacts(t.id)).find((a: any) => a.title === "Rubric validation findings");
        expect(findings?.kind).toBe("review");
        expect(findings?.content).toContain("missing failed");
        const audit = JSON.stringify(await store.auditLog(200));
        expect(audit).toContain("\"rejected\"");
        expect(audit).toContain("validation_rejected");
        // re-claim and retry with the same (rejected) evidence → still refused
        await store.claimTask(t.id, AGENT);
        const retry = await store.completeTask(t.id, AGENT);
        expect(retry.error).toBeTruthy();
        expect((await store.getTask(t.id)).status).not.toBe("done");
        // re-reporting a pass at the already-failed head is refused too
        await store.reportEvidence({ task_id: t.id, agent_id: AGENT, kind: "test_run", output: `head_sha: ${sha}`, exit_code: 0, ac_ids: ["ac1"] });
        const retry2 = await store.completeTask(t.id, AGENT);
        expect(retry2.error).toContain("rubric validation failed");
      } finally { await store.close(); }
    });

    it("NEGATIVE block: an unverifiable pass (no head_sha) is refused outright", async () => {
      writePolicy(blockPolicy(["true"]));
      const store = await make();
      try {
        const t = await seed(store, null);
        const res = await store.completeTask(t.id, AGENT);
        expect(res.error).toContain("head_sha");
        expect((await store.getTask(t.id)).status).toBe("claimed");
        expect(await store.nextJob(RUNNER)).toBeNull();
      } finally { await store.close(); }
    });

    it("block/coverage mismatch: inflated reported coverage is rejected", async () => {
      const { dir, sha } = gitRepo();
      writePolicy(blockPolicy([{ name: "cov", command: "sh cov.sh" }]));
      const store = await make();
      try {
        const t = await seed(store, sha, [{ kind: "coverage", output: "Lines : 95%", exit_code: 0 }]);
        await store.completeTask(t.id, AGENT);
        await runValidationJob(store, dir);
        expect((await store.getTask(t.id)).status).toBe("open");
        const cov = (await store.getEvidence(t.id)).find((e: any) => e.kind === "coverage");
        expect(cov.rejected_at).toBeTruthy();
      } finally { await store.close(); }
    });

    it("warn: completes immediately; a post-hoc mismatch only adds a warning", async () => {
      const { dir, sha } = gitRepo();
      writePolicy(warnPolicy([{ name: "missing", command: "test -f nope.txt" }]));
      const store = await make();
      try {
        const t = await seed(store, sha);
        const res = await store.completeTask(t.id, AGENT);
        expect(res.completed).toBe(t.id);
        expect(res.warnings.join(" ")).toContain("post-hoc");
        await runValidationJob(store, dir);
        expect((await store.getTask(t.id)).status).toBe("done");
        const agentEv = (await store.getEvidence(t.id)).filter((e: any) => e.agent_id === AGENT);
        expect(agentEv[0].rejected_at ?? null).toBeNull();
        const note = (await store.listArtifacts(t.id)).find((a: any) => a.title === "Rubric validation warning");
        expect(note?.kind).toBe("note");
      } finally { await store.close(); }
    });

    it("types filter: an out-of-scope task type is not gated", async () => {
      writePolicy(blockPolicy(["false"]));
      const store = await make();
      try {
        const t = await seed(store, null, [], "docs");
        expect((await store.completeTask(t.id, AGENT)).completed).toBe(t.id);
      } finally { await store.close(); }
    });

    it("rejectEvidence: audit-logged, idempotent, and stops proving ACs", async () => {
      writePolicy({ dod: {}, enforcement: "warn" });
      const store = await make();
      try {
        const t = await seed(store, null);
        const ev = (await store.getEvidence(t.id))[0];
        expect(await store.rejectEvidence(ev.id, "human@x", "fabricated")).toEqual({ id: ev.id, rejected: true });
        expect((await store.rejectEvidence(ev.id, "human@x", "again")).already).toBe(true);
        expect((await store.rejectEvidence("ev-nope", "human@x", "x")).error).toBeTruthy();
        expect((await store.completeTask(t.id, AGENT)).error).toContain("unproven acceptance criteria");
        expect(JSON.stringify(await store.auditLog(100))).toContain("fabricated");
      } finally { await store.close(); }
    });
  });
}

scenarios("sqlite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-validate-db-"));
  dirs.push(dir);
  return new SqliteStore(join(dir, "t.db"));
});

// A dedicated test database is required: never point fixtures at a production store.
scenarios("postgres", async () => PgStore.connect(process.env.UNDERWRIGHT_TEST_DATABASE_URL!), !!process.env.UNDERWRIGHT_TEST_DATABASE_URL);
