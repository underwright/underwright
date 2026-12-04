import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteStore } from "../src/store.js";
import { syncPRs, autoMergePR } from "../src/github.js";
import { evaluatePrRubric } from "../src/rubric.js";
import { getPrTypeRubric, DEFAULT_PR_TYPE_RUBRICS, type Policy, type PrTypeRubric } from "../src/policy.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";

const DB = "/tmp/uw-test-pr-rubric.db";
let store: SqliteStore;

beforeEach(() => {
  rmSync(DB, { force: true });
  rmSync(`${DB}-wal`, { force: true });
  rmSync(`${DB}-shm`, { force: true });
  process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
  store = new SqliteStore(DB);
});

afterEach(() => store.close());

const greenRollup = {
  statusCheckRollup: [
    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci/test" },
    { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci/build" },
  ],
};

function usePolicy(pol: object) {
  const dir = mkdtempSync("/tmp/uw-pr-rubric-pol-");
  writeFileSync(`${dir}/policy.json`, JSON.stringify(pol));
  process.env.UNDERWRIGHT_POLICY = `${dir}/policy.json`;
  return dir;
}

describe("gh-89 rubric-schema: policy block + per-type defaults", () => {
  const policy = {
    dod: {},
    enforcement: "warn",
    rubrics: {
      "org/repo": {
        enforcement: "block",
        pr: { types: { docs: { evidence: ["design"] } } },
      },
      "other/repo": {
        pr: { enforcement: "observe", types: { default: { evidence: ["smoke_test"] } } },
      },
      "*": { pr: { types: { feature: { evidence: ["test_run"] } } } },
    },
  } as Policy;

  it("repo per-type entry wins over the built-in default", () => {
    const docs = getPrTypeRubric("docs", "org/repo", policy);
    expect(docs.rubric.evidence).toEqual(["design"]);
    expect(docs.source).toBe("policy");
    expect(docs.enforcement).toBe("block"); // inherited from the repo rubric
  });

  it("falls back to the best-practice per-type defaults", () => {
    const feat = getPrTypeRubric("feature", "org/repo", policy);
    expect(feat.source).toBe("default");
    expect(feat.rubric.evidence).toEqual(["test_run", "review"]);
    expect(getPrTypeRubric("deploy", "org/repo", policy).rubric.evidence).toEqual(
      DEFAULT_PR_TYPE_RUBRICS.default.evidence
    );
  });

  it("repo-level default entry and pr.enforcement override", () => {
    const other = getPrTypeRubric("feature", "other/repo", policy);
    expect(other.rubric.evidence).toEqual(["smoke_test"]);
    expect(other.enforcement).toBe("observe");
  });

  it("resolves the * repo fallback and the policy enforcement floor", () => {
    expect(getPrTypeRubric("feature", "new/repo", policy).rubric.evidence).toEqual(["test_run"]);
    const bare = getPrTypeRubric("feature", null, { dod: {}, enforcement: "observe" } as Policy);
    expect(bare.enforcement).toBe("observe");
    expect(bare.rubric.evidence).toEqual(["test_run", "review"]);
  });

  it("pr.enabled:false disables the gate for the repo", () => {
    const off = getPrTypeRubric("feature", "x/y", {
      dod: {},
      enforcement: "warn",
      rubrics: { "x/y": { pr: { enabled: false } } },
    } as Policy);
    expect(off.enabled).toBe(false);
  });
});

describe("gh-89 evaluatePrRubric: pure scoring", () => {
  const rubric: PrTypeRubric = {
    evidence: ["test_run"],
    criteria: [
      { id: "ci-green", check: "ci_green" },
      { id: "touches-tests", check: "diff_match", pattern: "test/" },
      { id: "validator", check: "evidence", kind: "test_run", pattern: "scripts/validate/", severity: "warn", desc: "validator run" },
    ],
  };
  const checks = { ok: true, total: 2, passed: 2, failed: 0, pending: 0 };

  it("passes when evidence, CI and diff all meet the bar; warn criteria annotate", () => {
    const res = evaluatePrRubric({
      type: "feature",
      evidence: [{ kind: "test_run", command: "npm test", output: "ok" }],
      checks,
      diff: "diff --git a/test/a.ts b/test/a.ts",
      rubric,
      enforcement: "block",
    });
    expect(res.verdict).toBe("pass");
    expect(res.blocked).toBe(false);
    expect(res.criteria.find((c) => c.id === "validator")?.status).toBe("warn");
    expect(res.warned).toBe(1);
  });

  it("fails on missing required evidence; blocked only at block enforcement", () => {
    const hard = evaluatePrRubric({ type: "feature", evidence: [], checks, diff: "x", rubric, enforcement: "block" });
    expect(hard.verdict).toBe("fail");
    expect(hard.blocked).toBe(true);
    expect(hard.criteria.find((c) => c.id === "evidence:test_run")?.status).toBe("fail");

    const soft = evaluatePrRubric({ type: "feature", evidence: [], checks, diff: "x", rubric, enforcement: "warn" });
    expect(soft.verdict).toBe("fail");
    expect(soft.blocked).toBe(false);
  });

  it("degrades unavailable CI/diff to warnings, never failures", () => {
    const res = evaluatePrRubric({
      type: "feature",
      evidence: [{ kind: "test_run", command: "python scripts/validate/1.py", output: "ok" }],
      checks: null,
      diff: null,
      rubric,
      enforcement: "block",
    });
    expect(res.criteria.find((c) => c.id === "ci-green")?.status).toBe("warn");
    expect(res.criteria.find((c) => c.id === "touches-tests")?.status).toBe("warn");
    expect(res.verdict).toBe("pass");
  });

  it("red CI fails the ci_green criterion", () => {
    const res = evaluatePrRubric({
      type: "feature",
      evidence: [{ kind: "test_run", command: "npm test scripts/validate/", output: "ok" }],
      checks: { ok: false, total: 2, passed: 1, failed: 1, pending: 0 },
      diff: "test/",
      rubric,
      enforcement: "block",
    });
    expect(res.criteria.find((c) => c.id === "ci-green")?.status).toBe("fail");
    expect(res.verdict).toBe("fail");
  });

  it("fingerprint is stable for the same outcome and moves with it", () => {
    const a = evaluatePrRubric({ type: "feature", evidence: [], checks, diff: "x", rubric, enforcement: "block" });
    const b = evaluatePrRubric({ type: "feature", evidence: [], checks, diff: "x", rubric, enforcement: "block" });
    expect(a.fingerprint).toBe(b.fingerprint);
    const c = evaluatePrRubric({
      type: "feature",
      evidence: [{ kind: "test_run", command: "npm test", output: "ok" }],
      checks,
      diff: "test/",
      rubric,
      enforcement: "block",
    });
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });
});

describe("gh-89 pr-eval: linked PRs scored, artifacted and commented", () => {
  it("posts a rubric artifact + PR comment, deduped until the outcome changes", async () => {
    const dir = usePolicy({
      rubrics: { "org/repo": { pr: { enforcement: "warn", types: { feature: { evidence: ["test_run"] } } } } },
    });
    try {
      const task = store.createTask({ id: "task-pe-1", title: "PR eval" });
      const pr = {
        number: 90,
        title: "PR",
        body: "uw:task-pe-1",
        url: "https://github.com/org/repo/pull/90",
        state: "OPEN",
        labels: [],
        headRefName: "feat/pe",
      };
      const comments: string[] = [];
      const runner = (cmd: string, input?: string) => {
        if (cmd.startsWith("pr list")) return [pr];
        if (cmd.includes("pr view 90")) return greenRollup;
        if (cmd.startsWith("pr comment 90")) {
          comments.push(input ?? "");
          return "";
        }
        throw new Error(`Unexpected command: ${cmd}`);
      };

      await syncPRs(store, "org/repo", "github-pr-sync", { runner });
      let arts = store.listArtifacts(task.id).filter((a: any) => a.kind === "rubric");
      expect(arts).toHaveLength(1);
      expect(JSON.parse(arts[0].content).verdict).toBe("fail"); // no test_run yet
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain("Rubric gate");
      expect(comments[0]).toContain("evidence:test_run");

      // steady state: no duplicate artifact or comment
      await syncPRs(store, "org/repo", "github-pr-sync", { runner });
      arts = store.listArtifacts(task.id).filter((a: any) => a.kind === "rubric");
      expect(arts).toHaveLength(1);
      expect(comments).toHaveLength(1);

      // evidence arrives → verdict flips → new artifact + comment
      store.reportEvidence({ task_id: task.id, agent_id: "agent-author", kind: "test_run", command: "npm test", exit_code: 0 });
      await syncPRs(store, "org/repo", "github-pr-sync", { runner });
      arts = store.listArtifacts(task.id).filter((a: any) => a.kind === "rubric");
      expect(arts).toHaveLength(2);
      expect(JSON.parse(arts[1].content).verdict).toBe("pass");
      expect(comments).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("degrades gracefully when gh fails: link still lands, CI scores as a warning", async () => {
    const dir = usePolicy({ rubrics: { "org/repo": { pr: { enforcement: "warn" } } } });
    try {
      store.createTask({ id: "task-pe-2", title: "PR eval degraded" });
      const pr = {
        number: 91,
        title: "PR",
        body: "uw:task-pe-2",
        url: "https://github.com/org/repo/pull/91",
        state: "OPEN",
        labels: [],
        headRefName: "feat/pe2",
      };
      const runner = (cmd: string) => {
        if (cmd.startsWith("pr list")) return [pr];
        throw new Error("gh down");
      };
      const res = await syncPRs(store, "org/repo", "github-pr-sync", { runner });
      expect(res.linked).toEqual([{ taskId: "task-pe-2", pr: 91 }]);
      const arts = store.listArtifacts("task-pe-2").filter((a: any) => a.kind === "rubric");
      expect(arts).toHaveLength(1);
      const content = JSON.parse(arts[0].content);
      expect(content.criteria.find((c: any) => c.id === "ci-green")?.status).toBe("warn");
      expect(content.blocked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gh-89 merge-gate: automerge requires a rubric pass", () => {
  const blockPolicy = {
    automerge: { "org/repo": true },
    rubrics: {
      "org/repo": {
        pr: {
          enforcement: "block",
          types: { feature: { evidence: ["test_run", "review", "coverage"] } },
        },
      },
    },
  };

  it("blocks the merge on rubric fail and reopens the task with findings artifacted", async () => {
    const dir = usePolicy(blockPolicy);
    try {
      const task = store.createTask({
        id: "task-rb-1",
        title: "Rubric blocked",
        spec_ref: "https://github.com/org/repo/pull/80",
      });
      store.claimTask(task.id, "agent-author");
      store.watchTask("watcher-1", task.id);
      store.reportEvidence({ task_id: task.id, agent_id: "agent-author", kind: "test_run", command: "npm test", exit_code: 0 });
      store.reportEvidence({ task_id: task.id, agent_id: "agent-reviewer", kind: "review", output: "LGTM", exit_code: 0 });

      const cmds: string[] = [];
      let commentBody = "";
      const runner = (cmd: string, input?: string) => {
        cmds.push(cmd);
        if (cmd.includes("pr view 80")) return greenRollup;
        if (cmd.startsWith("pr comment 80")) {
          commentBody = input ?? "";
          return "";
        }
        if (cmd.startsWith("pr merge 80")) return "merged";
        throw new Error(`Unexpected command: ${cmd}`);
      };

      const res = await autoMergePR(store, "org/repo", task.id, { actor: "automerge-bot", runner });
      expect(res.merged).toBe(false);
      expect(res.reason).toBe("rubric_failed");
      expect(cmds.some((c) => c.startsWith("pr merge"))).toBe(false);

      // task reopened, findings artifacted
      expect(store.getTask(task.id).status).toBe("open");
      const arts = store.listArtifacts(task.id).filter((a: any) => a.kind === "rubric");
      expect(arts).toHaveLength(1);
      const content = JSON.parse(arts[0].content);
      expect(content.verdict).toBe("fail");
      expect(content.blocked).toBe(true);
      expect(content.criteria.find((c: any) => c.id === "evidence:coverage")?.status).toBe("fail");

      // findings commented on the PR, watchers + claim holder notified, audit event
      expect(commentBody).toContain("Rubric gate");
      expect(commentBody).toContain("evidence:coverage");
      expect(store.inbox("watcher-1").some((m: any) => /rubric gate/i.test(m.body))).toBe(true);
      expect(store.inbox("agent-author").some((m: any) => /Rubric gate blocked/.test(m.body))).toBe(true);
      const events = store.auditLog(50).filter((e: any) => e.entity_id === task.id && e.action === "rubric_gate");
      expect(events).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges when the rubric passes, scoring the diff when the rubric asks for it", async () => {
    const dir = usePolicy({
      automerge: { "org/repo": { enabled: true, method: "squash" } },
      rubrics: {
        "org/repo": {
          pr: {
            enforcement: "block",
            types: {
              feature: {
                evidence: ["test_run", "review"],
                criteria: [{ id: "touches-tests", check: "diff_match", pattern: "test/", desc: "PR touches tests" }],
              },
            },
          },
        },
      },
    });
    try {
      const task = store.createTask({
        id: "task-rb-2",
        title: "Rubric pass",
        spec_ref: "https://github.com/org/repo/pull/81",
      });
      store.claimTask(task.id, "agent-author");
      store.reportEvidence({ task_id: task.id, agent_id: "agent-author", kind: "test_run", command: "npm test", exit_code: 0 });
      store.reportEvidence({ task_id: task.id, agent_id: "agent-reviewer", kind: "review", output: "LGTM", exit_code: 0 });

      const cmds: string[] = [];
      const runner = (cmd: string) => {
        cmds.push(cmd);
        if (cmd.includes("pr view 81")) return greenRollup;
        if (cmd.startsWith("pr diff 81")) return "diff --git a/test/foo.test.ts b/test/foo.test.ts\n+expect(1).toBe(1);";
        if (cmd.startsWith("pr merge 81")) return "merged";
        throw new Error(`Unexpected command: ${cmd}`);
      };

      const res = await autoMergePR(store, "org/repo", task.id, { actor: "automerge-bot", runner });
      expect(res.merged).toBe(true);
      expect(cmds).toContain("pr merge 81 --repo org/repo --squash");
      expect(store.getTask(task.id).status).toBe("done");
      const arts = store.listArtifacts(task.id).filter((a: any) => a.kind === "rubric");
      expect(JSON.parse(arts[0].content).verdict).toBe("pass");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warn enforcement annotates a failing rubric but still merges", async () => {
    const dir = usePolicy({
      automerge: { "org/repo": true },
      rubrics: { "org/repo": { pr: { types: { feature: { evidence: ["test_run", "review", "coverage"] } } } } },
    });
    try {
      const task = store.createTask({
        id: "task-rb-3",
        title: "Rubric warn",
        spec_ref: "https://github.com/org/repo/pull/82",
      });
      store.claimTask(task.id, "agent-author");
      store.reportEvidence({ task_id: task.id, agent_id: "agent-author", kind: "test_run", command: "npm test", exit_code: 0 });
      store.reportEvidence({ task_id: task.id, agent_id: "agent-reviewer", kind: "review", output: "LGTM", exit_code: 0 });

      const runner = (cmd: string) => {
        if (cmd.includes("pr view 82")) return greenRollup;
        if (cmd.startsWith("pr comment 82")) return "";
        if (cmd.startsWith("pr merge 82")) return "merged";
        throw new Error(`Unexpected command: ${cmd}`);
      };

      const res = await autoMergePR(store, "org/repo", task.id, { actor: "automerge-bot", runner });
      expect(res.merged).toBe(true);
      expect(store.getTask(task.id).status).toBe("done");
      const arts = store.listArtifacts(task.id).filter((a: any) => a.kind === "rubric");
      const content = JSON.parse(arts[0].content);
      expect(content.verdict).toBe("fail");
      expect(content.enforcement).toBe("warn");
      expect(content.blocked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies the rubric per member task on a clustered PR (gh-85)", async () => {
    const dir = usePolicy({
      automerge: { "org/repo": true },
      rubrics: {
        "org/repo": {
          pr: {
            enforcement: "block",
            types: {
              feature: { evidence: ["test_run", "review"] },
              bug: { evidence: ["test_run", "review"] },
            },
          },
        },
      },
    });
    try {
      const a = store.createTask({
        id: "task-cl-a",
        title: "Cluster member A",
        type: "feature",
        cluster: "batch-1",
        spec_ref: "https://github.com/org/repo/pull/83",
      });
      const b = store.createTask({ id: "task-cl-b", title: "Cluster member B", type: "bug", cluster: "batch-1" });
      store.claimTask(a.id, "agent-author");
      store.claimTask(b.id, "agent-b");
      store.reportEvidence({ task_id: a.id, agent_id: "agent-author", kind: "test_run", command: "npm test", exit_code: 0 });
      store.reportEvidence({ task_id: a.id, agent_id: "agent-reviewer", kind: "review", output: "LGTM", exit_code: 0 });
      // member B owes a test_run under the bug rubric
      store.reportEvidence({ task_id: b.id, agent_id: "agent-b", kind: "review", output: "LGTM", exit_code: 0 });

      const runner = (cmd: string) => {
        if (cmd.includes("pr view 83")) return greenRollup;
        if (cmd.startsWith("pr comment 83")) return "";
        if (cmd.startsWith("pr merge 83")) return "merged";
        throw new Error(`Unexpected command: ${cmd}`);
      };

      const res = await autoMergePR(store, "org/repo", a.id, { actor: "automerge-bot", runner });
      expect(res.merged).toBe(false);
      expect(res.reason).toBe("rubric_failed");
      expect(res.rubric?.failing).toEqual(["task-cl-b"]);
      // the failing member is reopened with findings; the passing member is untouched
      expect(store.getTask("task-cl-b").status).toBe("open");
      expect(store.getTask("task-cl-a").status).toBe("claimed");
      const bArts = store.listArtifacts("task-cl-b").filter((x: any) => x.kind === "rubric");
      expect(JSON.parse(bArts[0].content).verdict).toBe("fail");

      // member catches up → the shared PR merges
      store.reportEvidence({ task_id: "task-cl-b", agent_id: "agent-b", kind: "test_run", command: "npm test", exit_code: 0 });
      const res2 = await autoMergePR(store, "org/repo", a.id, { actor: "automerge-bot", runner });
      expect(res2.merged).toBe(true);
      expect(store.getTask("task-cl-a").status).toBe("done");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
