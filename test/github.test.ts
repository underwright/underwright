import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteStore } from "../src/store.js";
import {
  syncIssues,
  syncPRs,
  checkPRGate,
  postEvidenceComment,
  mirrorEvidenceComment,
  mirrorEvidenceForTask,
  linkPR,
  evidencePack,
  autoMergePR,
  EVIDENCE_MIRROR_MARKER_PREFIX,
} from "../src/github.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";

const DB = "/tmp/uw-test-github.db";
let store: SqliteStore;

beforeEach(() => {
  rmSync(DB, { force: true });
  rmSync(`${DB}-wal`, { force: true });
  rmSync(`${DB}-shm`, { force: true });
  process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
  store = new SqliteStore(DB);
});

afterEach(() => store.close());

describe("pr-link: syncPRs & linkPR", () => {
  it("imports new open PR as task when unmapped", async () => {
    const mockPrs = [
      {
        number: 42,
        title: "Add awesome feature",
        body: "Detailed description",
        url: "https://github.com/org/repo/pull/42",
        state: "OPEN",
        labels: [{ name: "p1" }],
        headRefName: "feat/awesome",
      },
    ];

    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return mockPrs;
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const res = await syncPRs(store, "org/repo", "test-agent", { runner });
    expect(res.imported).toBe(1);

    const task = store.getTask("pr-42");
    expect(task).toBeDefined();
    expect(task.title).toBe("[PR #42] Add awesome feature");
    expect(task.spec_ref).toBe("https://github.com/org/repo/pull/42");
    expect(task.priority).toBe(1);
  });

  it("links PR to existing task via uw:task-id marker in body and reports pr-link", async () => {
    const task = store.createTask({
      id: "task-feat-1",
      title: "Existing task",
      ac_ids: ["pr-link"],
    });

    const mockPrs = [
      {
        number: 43,
        title: "Fix existing task",
        body: "Work on feature.\n\nuw:task-feat-1\n",
        url: "https://github.com/org/repo/pull/43",
        state: "OPEN",
        labels: [],
        headRefName: "patch-1",
      },
    ];

    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return mockPrs;
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const res = await syncPRs(store, "org/repo", "test-agent", { runner });
    expect(res.linked).toEqual([{ taskId: "task-feat-1", pr: 43 }]);

    const updated = store.getTask("task-feat-1");
    expect(updated.spec_ref).toBe("https://github.com/org/repo/pull/43");

    const evidence = store.getEvidence("task-feat-1");
    const proven = new Set(evidence.flatMap((e: any) => JSON.parse(e.ac_ids)));
    expect(proven.has("pr-link")).toBe(true);
  });

  it("linkPR directly links task to PR and attaches pr-link evidence", async () => {
    const task = store.createTask({
      id: "task-direct-1",
      title: "Direct link task",
      ac_ids: ["pr-link"],
    });

    await linkPR(store, "task-direct-1", 99, "org/repo", { actor: "test-agent" });

    const updated = store.getTask("task-direct-1");
    expect(updated.spec_ref).toBe("https://github.com/org/repo/pull/99");

    const evidence = store.getEvidence("task-direct-1");
    const proven = new Set(evidence.flatMap((e: any) => JSON.parse(e.ac_ids)));
    expect(proven.has("pr-link")).toBe(true);
  });
});

describe("checks-gate: checkPRGate", () => {
  it("blocks task completion when PR checks fail or are pending", async () => {
    const task = store.createTask({
      id: "task-gate-1",
      title: "Gate test task",
      spec_ref: "https://github.com/org/repo/pull/50",
      ac_ids: ["checks-gate"],
    });

    const mockChecksFail = {
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "test",
          status: "COMPLETED",
          conclusion: "FAILURE",
          detailsUrl: "https://ci/test",
        },
        {
          __typename: "CheckRun",
          name: "build",
          status: "IN_PROGRESS",
          conclusion: null,
          detailsUrl: "https://ci/build",
        },
      ],
    };

    const runner = (cmd: string) => {
      if (cmd.includes("pr view 50")) return mockChecksFail;
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const gate = await checkPRGate(store, "org/repo", "task-gate-1", {
      actor: "gate-agent",
      runner,
    });

    expect(gate.ok).toBe(false);
    expect(gate.failed).toBe(1);
    expect(gate.pending).toBe(1);

    // completeTask must refuse because checks-gate has no valid proof
    const completion = store.completeTask("task-gate-1", "test-agent");
    expect(completion).toHaveProperty("error");
    expect(completion.error).toContain("checks-gate");
  });

  it("proves checks-gate and allows completion when all PR checks succeed", async () => {
    const task = store.createTask({
      id: "task-gate-2",
      title: "Passing gate task",
      spec_ref: "https://github.com/org/repo/pull/51",
      ac_ids: ["checks-gate"],
    });

    const mockChecksPass = {
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "test",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://ci/test",
        },
        {
          __typename: "CheckRun",
          name: "build",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://ci/build",
        },
      ],
    };

    const runner = (cmd: string) => {
      if (cmd.includes("pr view 51")) return mockChecksPass;
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const gate = await checkPRGate(store, "org/repo", "task-gate-2", {
      actor: "gate-agent",
      runner,
    });

    expect(gate.ok).toBe(true);
    expect(gate.passed).toBe(2);
    expect(gate.failed).toBe(0);

    const completion = store.completeTask("task-gate-2", "gate-agent");
    expect(completion).toHaveProperty("completed", "task-gate-2");
  });
});

describe("evidence-comment: postEvidenceComment", () => {
  it("posts evidence comment to PR and attaches evidence-comment proof", async () => {
    const task = store.createTask({
      id: "task-comm-1",
      title: "Comment test task",
      spec_ref: "https://github.com/org/repo/pull/60",
      ac_ids: ["evidence-comment"],
    });

    store.reportEvidence({
      task_id: "task-comm-1",
      agent_id: "agent-1",
      kind: "test_run",
      command: "npm test",
      exit_code: 0,
      output: "All 10 tests passed",
    });

    let postedCmd = "";
    let postedInput = "";
    const runner = (cmd: string, input?: string) => {
      if (cmd.includes("api repos/org/repo/issues/60/comments --paginate")) return [];
      postedCmd = cmd;
      postedInput = input ?? "";
      return "";
    };

    const res = await postEvidenceComment(store, "org/repo", "task-comm-1", {
      actor: "agent-1",
      runner,
    });

    expect(res).toEqual({ posted: "pr#60" });
    expect(postedCmd).toContain("pr comment 60 --repo org/repo");
    expect(postedInput).toContain("### Evidence pack — task-comm-1");
    expect(postedInput).toContain("npm test");

    // Check evidence-comment was proven
    const completion = store.completeTask("task-comm-1", "agent-1");
    expect(completion).toHaveProperty("completed", "task-comm-1");
  });
});


describe("gh-311: evidence mirror", () => {
  it("mirror-comment-full-substance: mirror comment includes full evidence substance", async () => {
    store.createTask({
      id: "gh-311-substance",
      title: "Mirror substance",
      spec_ref: "https://github.com/org/repo/issues/311",
      ac_ids: ["mirror-comment-full-substance"],
    });
    const longOutput = "line\\n".repeat(400);
    store.reportEvidence({
      task_id: "gh-311-substance",
      agent_id: "agent-1",
      kind: "test_run",
      command: "npm test -- --run",
      exit_code: 0,
      output: longOutput,
      ac_ids: ["mirror-comment-full-substance"],
    });

    const calls: { cmd: string; input?: string }[] = [];
    const runner = (cmd: string, input?: string) => {
      calls.push({ cmd, input });
      if (cmd.includes("comments --paginate")) return [];
      return {};
    };
    const res = await mirrorEvidenceComment(store, "org/repo", "gh-311-substance", { runner });
    expect(res).toMatchObject({ posted: "issue#311", created: true });
    const post = calls.find((c) => c.cmd.includes("/issues/311/comments --input -"));
    expect(post).toBeDefined();
    const body = JSON.parse(post!.input ?? "{}").body as string;
    expect(body).toContain(`<!-- ${EVIDENCE_MIRROR_MARKER_PREFIX}gh-311-substance -->`);
    expect(body).toContain("**test_run** by agent-1");
    expect(body).toContain("`npm test -- --run`");
    expect(body).toContain("exit_code: 0");
    expect(body).toContain("`mirror-comment-full-substance`");
    expect(body).toContain("line");
    expect(body.length).toBeGreaterThan(1200);
  });

  it("ledger-write-survives-github-down: reportEvidence succeeds and mirror failure is isolated", async () => {
    store.createTask({
      id: "gh-311-down",
      title: "GH down",
      spec_ref: "https://github.com/org/repo/issues/311",
      ac_ids: ["ledger-write-survives-github-down"],
    });
    (store as any).evidenceMirror = async (taskId: string) => {
      return mirrorEvidenceForTask(store, taskId, {
        runner: () => { throw new Error("GitHub unreachable"); },
      });
    };

    const res = store.reportEvidence({
      task_id: "gh-311-down",
      agent_id: "agent-1",
      kind: "test_run",
      command: "npm test",
      exit_code: 0,
      output: "ok",
      ac_ids: ["ledger-write-survives-github-down"],
    });
    expect(res).toHaveProperty("id");
    expect(res).not.toHaveProperty("error");
    await new Promise((r) => setTimeout(r, 20));
    const ev = store.getEvidence("gh-311-down");
    expect(ev).toHaveLength(1);
    expect(JSON.parse(ev[0].ac_ids)).toContain("ledger-write-survives-github-down");
  });

  it("mirror-idempotent-no-duplicates: second mirror updates existing marker comment", async () => {
    store.createTask({
      id: "gh-311-idem",
      title: "Idempotent mirror",
      spec_ref: "https://github.com/org/repo/issues/311",
      ac_ids: ["mirror-idempotent-no-duplicates"],
    });
    store.reportEvidence({ task_id: "gh-311-idem", agent_id: "a", kind: "test_run", command: "npm test", exit_code: 0, output: "first" });
    const calls: { cmd: string; input?: string }[] = [];
    const runner = (cmd: string, input?: string) => {
      calls.push({ cmd, input });
      if (cmd.includes("comments --paginate")) return [{ id: 99, body: `<!-- ${EVIDENCE_MIRROR_MARKER_PREFIX}gh-311-idem --> old` }];
      return {};
    };
    const res = await mirrorEvidenceComment(store, "org/repo", "gh-311-idem", { runner });
    expect(res).toMatchObject({ posted: "issue#311", updated: true, comment_id: 99 });
    expect(calls.filter((c) => c.cmd.includes("issues/311/comments --input -")).length).toBe(0);
    const patch = calls.find((c) => c.cmd.includes("issues/comments/99 -X PATCH"));
    expect(patch).toBeDefined();
    expect(JSON.parse(patch!.input ?? "{}").body).toContain("first");
  });
});
describe("automerge: PR green + independent review -> merge to main", () => {
  const greenRollup = {
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "test",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: "https://ci/test",
      },
      {
        __typename: "CheckRun",
        name: "build",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: "https://ci/build",
      },
    ],
  };

  function usePolicy(pol: object) {
    const dir = mkdtempSync("/tmp/uw-automerge-pol-");
    const file = `${dir}/policy.json`;
    writeFileSync(file, JSON.stringify(pol));
    process.env.UNDERWRIGHT_POLICY = file;
    return dir;
  }

  it("policy: skips automerge unless repo is opted in via policy file", async () => {
    const dir = usePolicy({ automerge: { "other/repo": true } });
    try {
      const task = store.createTask({
        id: "task-am-skip",
        title: "Unopted repo PR",
        spec_ref: "https://github.com/org/repo/pull/70",
      });
      store.claimTask(task.id, "agent-author");
      store.reportEvidence({ task_id: task.id, agent_id: "agent-reviewer", kind: "review", exit_code: 0 });

      const cmds: string[] = [];
      const runner = (cmd: string) => {
        cmds.push(cmd);
        if (cmd.startsWith("pr list")) {
          return [{
            number: 70,
            title: "Unopted PR",
            body: "uw:task-am-skip",
            url: "https://github.com/org/repo/pull/70",
            state: "OPEN",
            labels: [],
            headRefName: "feat/am-skip",
          }];
        }
        return greenRollup;
      };

      const res = await syncPRs(store, "org/repo", "automerge-bot", { runner });
      expect(res.merged).toEqual([]);
      expect(cmds.some((c) => c.startsWith("pr merge"))).toBe(false);
      expect(store.getTask(task.id).status).toBe("claimed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("automerge & policy: merges via gh when checks green and independent review exists, recording audit event", async () => {
    const dir = usePolicy({
      automerge: {
        "org/repo": { enabled: true, method: "squash", delete_branch: true },
      },
    });
    try {
      const task = store.createTask({
        id: "task-am-pass",
        title: "Ready to merge",
        ac_ids: ["automerge"],
      });
      store.claimTask(task.id, "agent-author");
      store.reportEvidence({
        task_id: task.id,
        agent_id: "agent-author",
        kind: "test_run",
        command: "npm test",
        exit_code: 0,
      });
      store.reportEvidence({
        task_id: task.id,
        agent_id: "agent-reviewer",
        kind: "review",
        output: "LGTM",
        exit_code: 0,
      });

      const cmds: string[] = [];
      const runner = (cmd: string) => {
        cmds.push(cmd);
        if (cmd.startsWith("pr list")) {
          return [{
            number: 71,
            title: "Auto-merge ready PR",
            body: "Implements feature\n\nuw:task-am-pass",
            url: "https://github.com/org/repo/pull/71",
            state: "OPEN",
            labels: [],
            headRefName: "feat/am-pass",
          }];
        }
        if (cmd.includes("pr view 71")) return greenRollup;
        if (cmd.startsWith("pr merge 71")) return "Merged PR #71";
        throw new Error(`Unexpected command: ${cmd}`);
      };

      const res = await syncPRs(store, "org/repo", "automerge-bot", { runner });
      expect(res.merged).toEqual([{ taskId: "task-am-pass", pr: 71 }]);
      expect(cmds).toContain("pr merge 71 --repo org/repo --squash --delete-branch");
      expect(store.getTask("task-am-pass").status).toBe("done");

      const events = store.auditLog(50).filter((e: any) => e.entity_id === "task-am-pass" && e.action === "automerge");
      expect(events).toHaveLength(1);
      expect(events[0].actor).toBe("automerge-bot");
      const data = typeof events[0].data === "string" ? JSON.parse(events[0].data) : events[0].data;
      expect(data).toMatchObject({
        repo: "org/repo",
        pr: 71,
        method: "squash",
        merged_by: "automerge-bot",
        reviewer: "agent-reviewer",
        author: "agent-author",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("automerge: refuses to merge on self-review or missing review or failing checks", async () => {
    const dir = usePolicy({ automerge: { "org/repo": true } });
    try {
      const task = store.createTask({
        id: "task-am-self",
        title: "Self-reviewed PR",
        spec_ref: "https://github.com/org/repo/pull/72",
      });
      store.claimTask(task.id, "agent-author");
      // Self-review from the same agent_id as claim holder
      store.reportEvidence({
        task_id: task.id,
        agent_id: "agent-author",
        kind: "review",
        output: "Self LGTM",
        exit_code: 0,
      });

      const cmds: string[] = [];
      const runner = (cmd: string) => {
        cmds.push(cmd);
        if (cmd.includes("pr view 72")) return greenRollup;
        throw new Error(`Unexpected command: ${cmd}`);
      };

      const resSelf = await autoMergePR(store, "org/repo", "task-am-self", {
        actor: "automerge-bot",
        runner,
      });
      expect(resSelf.merged).toBe(false);
      expect(resSelf.reason).toBe("self_review");
      expect(cmds.some((c) => c.startsWith("pr merge"))).toBe(false);

      // Now add independent review, but make CI checks fail
      store.reportEvidence({
        task_id: task.id,
        agent_id: "agent-reviewer",
        kind: "review",
        output: "Independent LGTM",
        exit_code: 0,
      });
      const resFailChecks = await autoMergePR(store, "org/repo", "task-am-self", {
        actor: "automerge-bot",
        runner: (cmd: string) => {
          if (cmd.includes("pr view 72")) {
            return {
              statusCheckRollup: [
                { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" },
              ],
            };
          }
          throw new Error(`Unexpected command: ${cmd}`);
        },
      });
      expect(resFailChecks.merged).toBe(false);
      expect(resFailChecks.reason).toBe("checks_not_green");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("conflict-handling: on merge conflict, comments on PR, notifies watchers, and leaves task to agent", async () => {
    const dir = usePolicy({ automerge: { "org/repo": true } });
    try {
      const task = store.createTask({
        id: "task-am-conflict",
        title: "Conflicting PR",
      });
      store.claimTask(task.id, "agent-author");
      store.watchTask("watcher-1", task.id);
      store.watchTask("agent-author", task.id);
      store.reportEvidence({
        task_id: task.id,
        agent_id: "agent-reviewer",
        kind: "review",
        output: "Approved",
        exit_code: 0,
      });

      let commentCmd = "";
      let commentBody = "";
      const runner = (cmd: string, input?: string) => {
        if (cmd.startsWith("pr list")) {
          return [{
            number: 73,
            title: "Conflicting PR",
            body: "uw:task-am-conflict",
            url: "https://github.com/org/repo/pull/73",
            state: "OPEN",
            labels: [],
            headRefName: "feat/am-conflict",
          }];
        }
        if (cmd.includes("pr view 73")) return greenRollup;
        if (cmd.startsWith("pr merge 73")) {
          throw new Error("GraphQL: Pull Request is not mergeable: merge conflict (mergePullRequest)");
        }
        if (cmd.startsWith("pr comment 73")) {
          commentCmd = cmd;
          commentBody = input ?? "";
          return "";
        }
        throw new Error(`Unexpected command: ${cmd}`);
      };

      const res = await syncPRs(store, "org/repo", "automerge-bot", { runner });
      expect(res.merged).toEqual([]);
      expect(res.conflicts).toEqual([{ taskId: "task-am-conflict", pr: 73 }]);

      // Commented on PR
      expect(commentCmd).toContain("pr comment 73 --repo org/repo");
      expect(commentBody).toMatch(/conflict/i);

      // Notified task watchers (includes evidence notifications + merge conflict)
      const watcherMsgs = store.inbox("watcher-1");
      const conflictMsg = watcherMsgs.find((m: any) => /merge conflict/i.test(m.body));
      expect(conflictMsg).toBeTruthy();
      expect(conflictMsg.body).toContain("73");

      const authorMsgs = store.inbox("agent-author");
      const authorConflict = authorMsgs.find((m: any) => /merge conflict/i.test(m.body));
      expect(authorConflict).toBeTruthy();

      // Left to agent: still claimed by agent-author, not marked done
      const updated = store.getTask("task-am-conflict");
      expect(updated.status).toBe("claimed");
      expect(updated.claim?.agent_id).toBe("agent-author");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("gh-171: label → task field mapping in syncIssues", () => {
  const issueRunner = (open: any[], closed: any[] = []) => (cmd: string) => {
    if (cmd.startsWith("issue list") && cmd.includes("--state open")) return open;
    if (cmd.startsWith("issue list") && cmd.includes("--state closed")) return closed;
    throw new Error(`Unexpected command: ${cmd}`);
  };

  const auraIssue = (labels: string[]) => ({
    number: 501,
    title: "Aura fixture issue",
    body: "body",
    url: "https://github.com/covasant/Aura/issues/501",
    state: "OPEN",
    labels: labels.map((name) => ({ name })),
  });

  it("maps the Aura label set on import: sp→estimate, P→priority, cluster→cluster, type label→type", async () => {
    const runner = issueRunner([auraIssue(["sp-5", "P1", "cluster:auth", "bug"])]);
    const res = await syncIssues(store, "covasant/Aura", "test-agent", { runner });
    expect(res.imported).toBe(1);

    const task = store.getTask("gh-501");
    expect(task.estimate).toBe("M");
    expect(task.priority).toBe(1);
    expect(task.cluster).toBe("auth");
    expect(task.type).toBe("bug");
  });

  it("re-sync updates drifted fields but never clears values labels don't name", async () => {
    await syncIssues(store, "covasant/Aura", "test-agent", {
      runner: issueRunner([auraIssue(["sp-3", "P2", "cluster:auth"])]),
    });
    let task = store.getTask("gh-501");
    expect(task.estimate).toBe("M");
    expect(task.priority).toBe(2);

    const res = await syncIssues(store, "covasant/Aura", "test-agent", {
      runner: issueRunner([auraIssue(["sp-8", "P0", "cluster:billing"])]),
    });
    expect(res.updated).toEqual(["gh-501"]);
    task = store.getTask("gh-501");
    expect(task.estimate).toBe("L");
    expect(task.priority).toBe(0);
    expect(task.cluster).toBe("billing");

    // Labels removed → no opinion → triaged values survive the next sync.
    const quiet = await syncIssues(store, "covasant/Aura", "test-agent", {
      runner: issueRunner([auraIssue([])]),
    });
    expect(quiet.updated).toEqual([]);
    task = store.getTask("gh-501");
    expect(task.estimate).toBe("L");
    expect(task.priority).toBe(0);
    expect(task.cluster).toBe("billing");
  });

  it("never rewrites a hand-triaged type; moves type only while it holds the default", async () => {
    await syncIssues(store, "covasant/Aura", "test-agent", {
      runner: issueRunner([auraIssue(["feature"])]),
    });
    expect(store.getTask("gh-501").type).toBe("feature");

    // Still the schema default → the bug label moves it.
    await syncIssues(store, "covasant/Aura", "test-agent", {
      runner: issueRunner([auraIssue(["bug"])]),
    });
    expect(store.getTask("gh-501").type).toBe("bug");

    // Triaged away from default → label no longer rewrites it.
    store.updateTask("gh-501", { type: "architecture" }, "human");
    await syncIssues(store, "covasant/Aura", "test-agent", {
      runner: issueRunner([auraIssue(["docs"])]),
    });
    expect(store.getTask("gh-501").type).toBe("architecture");
  });

  it("honors a per-repo github_labels policy table with field-level fallback to defaults", async () => {
    const policy = {
      dod: {},
      enforcement: "observe" as const,
      github_labels: {
        "covasant/Aura": {
          estimate: { "size:s": "S", "size:l": "L" },
          priority: { urgent: 0 },
          cluster_prefix: "epic:",
        },
      },
    };
    const runner = issueRunner([auraIssue(["size:l", "urgent", "epic:payments", "bug"])]);
    await syncIssues(store, "covasant/Aura", "test-agent", { runner, policy });

    const task = store.getTask("gh-501");
    expect(task.estimate).toBe("L");      // repo table
    expect(task.priority).toBe(0);        // repo table
    expect(task.cluster).toBe("payments"); // repo prefix
    expect(task.type).toBe("bug");        // default table still applies

    // A different repo sees none of it — defaults only.
    const other = await syncIssues(store, "org/other", "test-agent", {
      runner: issueRunner([{ ...auraIssue(["size:l", "urgent", "epic:payments", "sp-1", "p3"]), number: 502, url: "https://github.com/org/other/issues/502" }]),
      policy,
    });
    expect(other.imported).toBe(1);
    const otherTask = store.getTask("gh-502");
    expect(otherTask.estimate).toBe("S");
    expect(otherTask.priority).toBe(3);
    expect(otherTask.cluster).toBe("");
  });

  it("string labels (webhook shape) map the same as {name} objects", async () => {
    const res = await syncIssues(store, "covasant/Aura", "test-agent", {
      runner: issueRunner([{ ...auraIssue([]), labels: ["sp-13", "P3", "cluster:infra", "tech-debt"] as any }]),
    });
    expect(res.imported).toBe(1);
    const task = store.getTask("gh-501");
    expect(task.estimate).toBe("L");
    expect(task.priority).toBe(3);
    expect(task.cluster).toBe("infra");
    expect(task.type).toBe("tech-debt");
  });
});
