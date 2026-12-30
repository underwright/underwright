import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteStore } from "../src/store.js";
import {
  syncIssues,
  syncPRs,
  checkPRGate,
  postEvidenceComment,
  linkPR,
  evidencePack,
  autoMergePR,
  acceptPR,
  stageForAcceptance,
  AWAITING_ACCEPTANCE,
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

  it("links an open PR to its marker task without treating pr-link as delivered", async () => {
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
    expect(proven.has("pr-link")).toBe(false);
  });

  it("reports pr-link evidence only once the marker PR is merged", async () => {
    store.createTask({
      id: "task-feat-merged",
      title: "Merged task",
      ac_ids: ["pr-link"],
    });
    const mockPrs = [
      {
        number: 44,
        title: "Fix merged task",
        body: "uw:task-feat-merged\n",
        url: "https://github.com/org/repo/pull/44",
        state: "MERGED",
        mergedAt: "2026-12-19T00:00:00Z",
        labels: [],
        headRefName: "patch-merged",
      },
    ];
    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return mockPrs;
      throw new Error(`Unexpected command: ${cmd}`);
    };
    await syncPRs(store, "org/repo", "test-agent", { runner });
    const evidence = store.getEvidence("task-feat-merged");
    const proven = new Set(evidence.flatMap((e: any) => JSON.parse(e.ac_ids)));
    expect(proven.has("pr-link")).toBe(true);
  });

  it("linkPR directly links an open PR without treating it as delivery evidence", async () => {
    const task = store.createTask({
      id: "task-direct-1",
      title: "Direct link task",
      ac_ids: ["pr-link"],
    });
    const runner = () => ({ number: 99, url: "https://github.com/org/repo/pull/99", state: "OPEN", mergedAt: null, mergeCommit: null });

    const res = await linkPR(store, "task-direct-1", 99, "org/repo", { actor: "test-agent", runner });

    const updated = store.getTask("task-direct-1");
    expect(updated.spec_ref).toBe("https://github.com/org/repo/pull/99");
    expect(res.pr_link_evidence).toBe("withheld_not_merged");

    const evidence = store.getEvidence("task-direct-1");
    const proven = new Set(evidence.flatMap((e: any) => JSON.parse(e.ac_ids)));
    expect(proven.has("pr-link")).toBe(false);
    expect(store.auditLog(20).some((e: any) => e.entity_id === "task-direct-1" && e.action === "pr_link_evidence_withheld")).toBe(true);
  });

  it("linkPR fails closed when the PR state cannot be verified", async () => {
    store.createTask({ id: "task-direct-unknown", title: "Direct unknown link task", ac_ids: ["pr-link"] });
    const runner = () => { throw new Error("gh unavailable"); };
    const res = await linkPR(store, "task-direct-unknown", 99, "org/repo", { actor: "test-agent", runner });
    expect(res.pr_link_evidence).toBe("withheld_unknown");
    expect(store.getEvidence("task-direct-unknown")).toEqual([]);
  });

  it("linkPR reports pr-link evidence when the directly linked PR is already merged", async () => {
    const task = store.createTask({
      id: "task-direct-merged",
      title: "Direct merged link task",
      ac_ids: ["pr-link"],
    });
    const runner = () => ({ number: 99, url: "https://github.com/org/repo/pull/99", state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: "abc1234" } });

    const res = await linkPR(store, "task-direct-merged", 99, "org/repo", { actor: "test-agent", runner });
    expect(res.pr_link_evidence).toBe("reported");
    const evidence = store.getEvidence("task-direct-merged");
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

const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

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
        output: `head_sha: ${HEAD}\nLGTM`,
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
            headRefOid: HEAD,
          }];
        }
        if (cmd.includes("pr view 71")) return greenRollup;
        if (cmd.startsWith("pr merge 71")) return "Merged PR #71";
        throw new Error(`Unexpected command: ${cmd}`);
      };

      const res = await syncPRs(store, "org/repo", "automerge-bot", { runner });
      expect(res.merged).toEqual([{ taskId: "task-am-pass", pr: 71 }]);
      expect(cmds).toContain("pr merge 71 --repo org/repo --squash --delete-branch --match-head-commit " + HEAD);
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
        output: `Approved — commit ${HEAD.slice(0, 7)}`,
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
            headRefOid: HEAD,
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


describe("gh-544: automerge off → awaiting-acceptance stage, explicit accept merges", () => {
  const green = {
    statusCheckRollup: [
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
    ],
  };
  const HEAD = `${"abc1234"}${"0".repeat(33)}`;
  const NEW_HEAD = `${"def4567"}${"0".repeat(33)}`;
  const openPr = (n: number, marker: string, labels: string[] = [], head = HEAD) => ({
    number: n,
    title: `PR ${n}`,
    body: `uw:${marker}`,
    url: `https://github.com/org/repo/pull/${n}`,
    state: "OPEN",
    labels: labels.map((name) => ({ name })),
    headRefName: `feat/${marker}`,
    headRefOid: head,
  });
  function usePolicy(pol: object) {
    const dir = mkdtempSync("/tmp/uw-gh544-pol-");
    writeFileSync(`${dir}/policy.json`, JSON.stringify(pol));
    process.env.UNDERWRIGHT_POLICY = `${dir}/policy.json`;
    return dir;
  }
  function reviewedTask(id: string) {
    const t = store.createTask({ id, title: "done work" });
    store.claimTask(t.id, "agent-author");
    store.reportEvidence({ task_id: t.id, agent_id: "agent-author", kind: "test_run", command: "npm test", exit_code: 0 });
    store.reportEvidence({ task_id: t.id, agent_id: "agent-reviewer", kind: "review", output: "head_sha: abc1234\nPASS", exit_code: 0 });
    return t;
  }
  function fakeRunner(prs: any[]) {
    const cmds: string[] = [];
    const runner = (cmd: string) => {
      cmds.push(cmd);
      if (cmd.startsWith("pr list")) return prs;
      const prNumber = Number(cmd.match(/^pr view (\d+)/)?.[1]);
      const pr = prs.find((p) => p.number === prNumber);
      if (cmd.startsWith("pr view") && cmd.includes("--json headRefOid")) return { headRefOid: pr?.headRefOid ?? HEAD };
      if (cmd.startsWith("pr view")) return green;
      if (cmd.startsWith("label create") || cmd.startsWith("pr edit")) return "";
      if (cmd.startsWith("pr merge")) return "merged";
      throw new Error(`Unexpected command: ${cmd}`);
    };
    return { runner, cmds };
  }
  const merges = (cmds: string[]) => cmds.filter((c) => c.startsWith("pr merge"));

  it("awaiting-acceptance-stage + no-merge-without-accept: green+reviewed PR is staged, human notified, zero merge calls", async () => {
    for (const pol of [{}, { automerge: false }, { automerge: { "org/repo": false } }]) {
      const dir = usePolicy(pol);
      try {
        rmSync(DB, { force: true });
        store.close();
        store = new SqliteStore(DB);
        reviewedTask("task-aa");
        const { runner, cmds } = fakeRunner([openPr(90, "task-aa")]);

        const res = await syncPRs(store, "org/repo", "pr-sync", { runner });
        expect(res.awaiting_acceptance).toEqual([{ taskId: "task-aa", pr: 90 }]);
        expect(res.merged).toEqual([]);
        expect(merges(cmds)).toHaveLength(0);
        expect(cmds).toContain(`pr edit 90 --repo org/repo --add-label ${AWAITING_ACCEPTANCE}`);

        const ev = store.auditLog(100).filter((e: any) => e.entity_id === "task-aa" && e.action === "awaiting_acceptance");
        expect(ev).toHaveLength(1);
        const human = store.inbox("human");
        expect(human.some((m: any) => /awaiting acceptance/.test(m.body) && /underwright github accept/.test(m.body))).toBe(true);
        const arts = store.listArtifacts("task-aa").filter((a: any) => a.title === AWAITING_ACCEPTANCE);
        expect(arts).toHaveLength(1);
        expect(store.getTask("task-aa").status).not.toBe("done");

        // Repeated syncs (label now on PR, or same head without label) never re-stage or merge.
        const again = fakeRunner([openPr(90, "task-aa", [AWAITING_ACCEPTANCE])]);
        expect((await syncPRs(store, "org/repo", "pr-sync", { runner: again.runner })).awaiting_acceptance).toEqual([]);
        const sameHead = fakeRunner([openPr(90, "task-aa")]);
        expect((await syncPRs(store, "org/repo", "pr-sync", { runner: sameHead.runner })).awaiting_acceptance).toEqual([]);
        expect(merges([...again.cmds, ...sameHead.cmds])).toHaveLength(0);
        const newHead = fakeRunner([openPr(90, "task-aa", [], NEW_HEAD)]);
        expect((await syncPRs(store, "org/repo", "pr-sync", { runner: newHead.runner })).awaiting_acceptance).toHaveLength(0);
        expect(merges(newHead.cmds)).toHaveLength(0);
        expect(store.listArtifacts("task-aa").some((a: any) => String(a.content).includes("stale_review_head_sha"))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("no-merge-without-accept: unreviewed, self-reviewed or red PRs are not staged and nothing merges", async () => {
    const dir = usePolicy({});
    try {
      store.createTask({ id: "task-norev", title: "no review" });
      store.claimTask("task-norev", "agent-author");
      const self = store.createTask({ id: "task-self", title: "self review" });
      store.claimTask(self.id, "agent-author");
      store.reportEvidence({ task_id: self.id, agent_id: "agent-author", kind: "review", exit_code: 0 });
      reviewedTask("task-red");
      const cmds: string[] = [];
      const runner = (cmd: string) => {
        cmds.push(cmd);
        if (cmd.startsWith("pr list")) return [openPr(91, "task-norev"), openPr(92, "task-self"), openPr(93, "task-red")];
        if (cmd.startsWith("pr view 93")) {
          return { statusCheckRollup: [{ __typename: "CheckRun", name: "t", status: "COMPLETED", conclusion: "FAILURE" }] };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      };
      const res = await syncPRs(store, "org/repo", "pr-sync", { runner });
      expect(res.awaiting_acceptance).toEqual([]);
      expect(merges(cmds)).toHaveLength(0);
      // Unreviewed/self-reviewed PRs cost no gh call at all.
      expect(cmds.filter((c) => c.startsWith("pr view")).map((c) => c.split(" ")[2])).toEqual(["93"]);
      expect(await autoMergePR(store, "org/repo", "task-red", { runner })).toMatchObject({ merged: false, reason: "policy_disabled" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accept-action-merges: explicit accept merges, removes the label, audit-logs `accepted` with actor", async () => {
    const dir = usePolicy({ automerge: { "org/repo": { enabled: false, method: "squash" } } });
    try {
      reviewedTask("task-acc");
      store.linkTask("task-acc", "https://github.com/org/repo/pull/94");
      const staged = fakeRunner([]);
      expect(await stageForAcceptance(store, "org/repo", "task-acc", { runner: staged.runner })).toMatchObject({ staged: true, pr: 94 });
      expect(merges(staged.cmds)).toHaveLength(0);

      // The implementer cannot accept their own PR.
      const selfTry = fakeRunner([]);
      expect(await acceptPR(store, "org/repo", "task-acc", { actor: "agent-author", runner: selfTry.runner }))
        .toMatchObject({ merged: false, reason: "self_accept" });
      expect(merges(selfTry.cmds)).toHaveLength(0);

      const { runner, cmds } = fakeRunner([]);
      const res = await acceptPR(store, "org/repo", "task-acc", { actor: "alan", runner });
      expect(res).toMatchObject({ merged: true, reason: "accepted", pr: 94 });
      expect(merges(cmds)).toEqual(["pr merge 94 --repo org/repo --squash --match-head-commit " + HEAD]);
      expect(cmds).toContain(`pr edit 94 --repo org/repo --remove-label ${AWAITING_ACCEPTANCE}`);
      expect(store.getTask("task-acc").status).toBe("done");
      const ev = store.auditLog(100).filter((e: any) => e.entity_id === "task-acc" && e.action === "accepted");
      expect(ev).toHaveLength(1);
      expect(ev[0].actor).toBe("alan");
      const data = typeof ev[0].data === "string" ? JSON.parse(ev[0].data) : ev[0].data;
      expect(data).toMatchObject({ accepted_by: "alan", reviewer: "agent-reviewer", pr: 94, repo: "org/repo" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("automerge true bypasses the stage: same conditions merge directly", async () => {
    const dir = usePolicy({ automerge: { "org/repo": true } });
    try {
      reviewedTask("task-am");
      const { runner, cmds } = fakeRunner([openPr(95, "task-am")]);
      const res = await syncPRs(store, "org/repo", "pr-sync", { runner });
      expect(res.merged).toEqual([{ taskId: "task-am", pr: 95 }]);
      expect(res.awaiting_acceptance).toEqual([]);
      expect(cmds.some((c) => c.includes(AWAITING_ACCEPTANCE))).toBe(false);
      expect(await stageForAcceptance(store, "org/repo", "task-am", { runner })).toMatchObject({ staged: false, reason: "automerge_enabled" });
      expect(store.auditLog(100).some((e: any) => e.action === "awaiting_acceptance")).toBe(false);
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

  it("lane key survives re-sync: same cluster label is a no-op, removed label keeps it (gh-669)", async () => {
    await syncIssues(store, "covasant/Aura", "test-agent", { runner: issueRunner([auraIssue(["sp-5", "cluster:lane-x"])]) });
    expect(store.getTask("gh-501").cluster).toBe("lane-x");
    const same = await syncIssues(store, "covasant/Aura", "test-agent", { runner: issueRunner([auraIssue(["sp-5", "cluster:lane-x"])]) });
    expect(same.updated).toEqual([]);
    const dropped = await syncIssues(store, "covasant/Aura", "test-agent", { runner: issueRunner([auraIssue(["sp-5"])]) });
    expect(dropped.updated).toEqual([]);
    expect(store.getTask("gh-501").cluster).toBe("lane-x");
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
    // gh-321: bare gh-N belongs to the primary repo (inferred as covasant/Aura
    // — gh-501's spec_ref); a second repo's issues get slugged ids.
    const otherTask = store.getTask("gh-other-502");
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

describe("gh-626: spec_ref reconcile for non-gh-* tasks", () => {
  const runner = (open: any[], closed: any[] = []) => (cmd: string) => {
    if (cmd.startsWith("issue list") && cmd.includes("--state open")) return open;
    if (cmd.startsWith("issue list") && cmd.includes("--state closed")) return closed;
    throw new Error(`Unexpected command: ${cmd}`);
  };
  const issue = (n: number, state: "OPEN" | "CLOSED") => ({
    number: n, title: `issue ${n}`, body: "", state,
    url: `https://github.com/underwright/underwright/issues/${n}`, labels: [],
  });

  it("closes a blocked task-* row whose spec_ref issue is closed", async () => {
    store.createTask({
      id: "task-mirror-1", title: "mirror of #700",
      spec_ref: "https://github.com/underwright/underwright/issues/700",
    });
    store.setTaskStatus("task-mirror-1", "blocked", "test");

    const res = await syncIssues(store, "underwright/underwright", "github-sync", {
      runner: runner([], [issue(700, "CLOSED")]),
    });
    expect(res.closed_tasks).toContain("task-mirror-1");
    expect(store.getTask("task-mirror-1").status).toBe("done");
  });

  it("leaves a task-* row whose spec_ref issue is still open", async () => {
    store.createTask({
      id: "task-mirror-2", title: "mirror of #701",
      spec_ref: "https://github.com/underwright/underwright/issues/701",
    });
    store.setTaskStatus("task-mirror-2", "blocked", "test");

    const res = await syncIssues(store, "underwright/underwright", "github-sync", {
      runner: runner([issue(701, "OPEN")], []),
    });
    expect(res.closed_tasks).not.toContain("task-mirror-2");
    expect(store.getTask("task-mirror-2").status).toBe("blocked");
  });

  it("does not touch tasks whose spec_ref is an issue outside this repo's fetched set", async () => {
    store.createTask({
      id: "task-mirror-3", title: "mirror of Aura #9",
      spec_ref: "https://github.com/covasant/Aura/issues/9",
    });
    await syncIssues(store, "underwright/underwright", "github-sync", {
      runner: runner([], [issue(9, "CLOSED")]),
    });
    expect(store.getTask("task-mirror-3").status).toBe("open");
  });
});

describe("gh-682: per-item error isolation in sync loops", () => {
  const issue = (n: number, state: "OPEN" | "CLOSED") => ({
    number: n, title: `issue ${n}`, body: "", state,
    url: `https://github.com/org/repo/issues/${n}`, labels: [],
  });
  const issuesRunner = (open: any[], closed: any[] = []) => (cmd: string) => {
    if (cmd.startsWith("issue list") && cmd.includes("--state open")) return open;
    if (cmd.startsWith("issue list") && cmd.includes("--state closed")) return closed;
    throw new Error(`Unexpected command: ${cmd}`);
  };
  const prRunner = (prs: any[]) => (cmd: string) => {
    if (cmd.startsWith("pr list")) return prs;
    throw new Error(`Unexpected command: ${cmd}`);
  };
  const pr = (n: number, branch: string) => ({
    number: n, title: `pr ${n}`, body: "", state: "OPEN",
    url: `https://github.com/org/repo/pull/${n}`, labels: [],
    headRefName: branch, headRefOid: "abc1234", baseRefName: "main", mergedAt: null,
  });
  const throwingGetTask = (failId: string) => new Proxy(store as any, {
    get(t, prop, recv) {
      if (prop === "getTask") return (id: string) => {
        if (id === failId) throw new Error("deadlock detected");
        return t.getTask(id);
      };
      const v = Reflect.get(t, prop, recv);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });

  it("syncIssues continues past a throwing item and reports errors[]", async () => {
    const res = await syncIssues(throwingGetTask("gh-5") as any, "org/repo", "github-sync", {
      runner: issuesRunner([issue(3, "OPEN"), issue(5, "OPEN"), issue(9, "OPEN")]),
    });
    expect(res.imported).toBe(2);                                    // 3 + 9 landed
    expect(res.errors).toEqual([{ item: "issue-5", error: "deadlock detected" }]);
    expect(store.getTask("gh-3")).toBeTruthy();
    expect(store.getTask("gh-9")).toBeTruthy();
  });

  it("syncPRs continues past a throwing item and reports errors[]", async () => {
    const res = await syncPRs(throwingGetTask("gh-7") as any, "org/repo", "github-pr-sync", {
      runner: prRunner([pr(1, "feat/gh-1"), pr(2, "feat/gh-7"), pr(3, "feat/other")]),
    });
    expect(res.errors).toEqual([{ item: "pr-2", error: "deadlock detected" }]);
    expect(store.getTask("pr-1")).toBeTruthy();                     // marker-matched import ran
    expect(res.imported).toBe(2);                                   // pr-1 (marker task absent) + pr-3 (unmatched)
    expect(store.getTask("pr-3")).toBeTruthy();
  });

  it("pgInstrumented logs failing queries and propagates the error", async () => {
    const { pgInstrumented } = await import("../src/pstore.js");
    const lines: string[] = [];
    const origErr = console.error;
    console.error = (...a: any[]) => { lines.push(a.join(" ")); };
    try {
      const ok: any = (() => Promise.resolve([{ n: 1 }])) as any;
      ok.unsafe = (s: string) => Promise.resolve([{ n: 2 }]);
      const wrappedOk = pgInstrumented(ok);
      expect(await wrappedOk`select 1`).toEqual([{ n: 1 }]);
      expect(await wrappedOk.unsafe("select 2")).toEqual([{ n: 2 }]);
      expect(lines.filter(l => l.includes("pg query failed"))).toEqual([]);

      const boom = Object.assign(new Error("deadlock detected"), { code: "40P01" });
      const bad: any = (() => Promise.reject(boom)) as any;
      bad.unsafe = (s: string) => Promise.reject(boom);
      const wrappedBad = pgInstrumented(bad);
      await expect(wrappedBad`update t set x=1 where id=${1}`).rejects.toThrow("deadlock detected");
      await expect(wrappedBad.unsafe("delete from t")).rejects.toThrow("deadlock detected");
      const failures = lines.filter(l => l.includes("pg query failed"));
      expect(failures.length).toBe(2);
      expect(failures[0]).toContain("40P01");
      expect(failures[0]).toContain("update t set x=1 where id=$1");
      expect(failures[1]).toContain("delete from t");
    } finally {
      console.error = origErr;
    }
  });
});

describe("ADR-0017 decision mirror sweep", () => {
  it("mirrors expiry-applied defaults during issue sync exactly once", async () => {
    store.createTask({
      id: "gh-900",
      title: "decision mirror target",
      spec_ref: "https://github.com/org/repo/issues/900",
    });
    const asked = store.askDecision({
      task_id: "gh-900",
      question: "Expired default mirror?",
      options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }],
      default_option: "x",
      expires_at: "2000-01-01T00:00:00.000Z",
      gate: "decision_gate",
      created_by: "test-agent",
    } as any);
    const transitioned = store.setTaskStatus("gh-900", "blocked", "test-agent") as any;
    expect(transitioned.error).toBeUndefined();
    expect((store.getDecision(asked.id) as any).decider).toBe("system:expiry");

    const comments: Array<{ cmd: string; input?: string }> = [];
    const runner = (cmd: string, input?: string) => {
      if (cmd.startsWith("issue list")) return [];
      if (cmd.startsWith("issue comment")) {
        comments.push({ cmd, input });
        return "https://github.com/org/repo/issues/900#issuecomment-1\n";
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    await syncIssues(store, "org/repo", "github-sync", { runner });
    expect(comments).toHaveLength(1);
    expect(comments[0].input).toContain(asked.id);
    expect(comments[0].input).toContain("system:expiry");
    expect(comments[0].input).toContain("— github-sync (job");
    expect(comments[0].input).not.toContain("— system:expiry (job");
    const mirrored = store.getDecision(asked.id) as any;
    expect(mirrored.github_comment_url).toBe("https://github.com/org/repo/issues/900#issuecomment-1");
    expect(mirrored.github_target).toBe("org/repo#900");

    await syncIssues(store, "org/repo", "github-sync", { runner });
    expect(comments).toHaveLength(1);
  });

  it("sweeps interactively decided rows that have no persisted mirror", async () => {
    store.createTask({
      id: "gh-901",
      title: "interactive decision mirror target",
      spec_ref: "https://github.com/org/repo/issues/901",
    });
    const asked = store.askDecision({
      task_id: "gh-901",
      question: "Interactive mirror?",
      options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }],
      created_by: "test-agent",
    } as any);
    const recorded = store.recordDecision({
      decision_id: asked.id,
      chosen_option: "x",
      decider: "alan",
      recorded_by: "human",
      actor: "recording-agent",
    } as any);
    expect(recorded.error).toBeUndefined();

    const comments: Array<{ cmd: string; input?: string }> = [];
    const runner = (cmd: string, input?: string) => {
      if (cmd.startsWith("issue list")) return [];
      if (cmd.startsWith("issue comment")) {
        comments.push({ cmd, input });
        return "https://github.com/org/repo/issues/901#issuecomment-2\n";
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    await syncIssues(store, "org/repo", "github-sync", { runner });
    expect(comments).toHaveLength(1);
    expect(comments[0].input).toContain(asked.id);
    expect(comments[0].input).toContain("- decider: alan");
    expect(comments[0].input).toContain("— github-sync (job");
    expect((store.getDecision(asked.id) as any).github_target).toBe("org/repo#901");
  });

  it("skips unlinkable decided rows without accreting mirror failures", async () => {
    store.createTask({ id: "gh-902", title: "no github mirror target" });
    const asked = store.askDecision({
      task_id: "gh-902",
      question: "No mirror target?",
      options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }],
      created_by: "test-agent",
    } as any);
    const recorded = store.recordDecision({ decision_id: asked.id, chosen_option: "x", decider: "alan", recorded_by: "human" } as any);
    expect(recorded.error).toBeUndefined();
    const comments: Array<{ cmd: string; input?: string }> = [];
    const runner = (cmd: string, input?: string) => {
      if (cmd.startsWith("issue list")) return [];
      if (cmd.startsWith("issue comment")) comments.push({ cmd, input });
      return "";
    };

    await syncIssues(store, "org/repo", "github-sync", { runner });
    await syncIssues(store, "org/repo", "github-sync", { runner });
    expect(comments).toHaveLength(0);
    const audit = store.auditLog(500) as any[];
    expect(audit.filter(e => e.entity_type === "decision" && e.entity_id === asked.id && e.action === "mirror_failed")).toHaveLength(0);
  });
});

describe("gh-761 review regressions: autonomy merge/acceptance edge cases", () => {
  const greenChecks = {
    statusCheckRollup: [
      { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" },
    ],
  };

  function useRegressionPolicy(pol: object) {
    const dir = mkdtempSync("/tmp/uw-761-regression-pol-");
    const file = `${dir}/policy.json`;
    writeFileSync(file, JSON.stringify(pol));
    process.env.UNDERWRIGHT_POLICY = file;
    return dir;
  }

  function regressionRunner(cmds: string[], overrides: Record<string, unknown> = {}) {
    return (cmd: string) => {
      cmds.push(cmd);
      if (cmd.includes("statusCheckRollup")) return greenChecks;
      if (cmd.includes("--json headRefOid")) return { headRefOid: HEAD };
      if (cmd.includes("/files")) {
        if (overrides.filesError) throw new Error(String(overrides.filesError));
        return String(overrides.files ?? "");
      }
      if (cmd.startsWith("pr merge")) return "merged";
      if (cmd.includes("--json mergeCommit")) return { mergeCommit: { oid: "fedcba9876543210fedcba9876543210fedcba98" } };
      if (cmd.startsWith("pr edit")) return "edited";
      return "";
    };
  }

  it("positive: full mode can merge without review only when require_independent_review is explicitly false", async () => {
    const dir = useRegressionPolicy({
      autonomy: {
        mode: "full",
        merge: { require_independent_review: false, require_validation_evidence: true },
      },
    });
    try {
      const task = store.createTask({
        id: "task-761-no-review-required",
        title: "Policy-optional review merge",
        spec_ref: "https://github.com/org/repo/pull/80",
        ac_ids: ["automerge"],
      });
      store.claimTask(task.id, "agent-author");
      store.reportEvidence({ task_id: task.id, agent_id: "agent-author", kind: "test_run", command: "npm test", exit_code: 0 });

      const cmds: string[] = [];
      const res = await autoMergePR(store, "org/repo", task.id, { actor: "automerge-bot", runner: regressionRunner(cmds) });
      expect(res.merged).toBe(true);
      expect(cmds.find((c) => c.startsWith("pr merge"))).toContain(`--match-head-commit ${HEAD}`);

      const events = store.auditLog(100).filter((e: any) => e.entity_id === task.id && e.action === "automerge");
      const data = typeof events[0].data === "string" ? JSON.parse(events[0].data) : events[0].data;
      expect(data.reviewer).toBeNull();
      const evidence = store.getEvidence(task.id).filter((e: any) => e.kind === "ci_check" && String(e.output).includes("Auto-merged"));
      expect(String(evidence[0]?.output)).not.toContain("undefined");
      expect(String(evidence[0]?.output)).toContain("without an independent-review requirement");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("negative: explicit acceptance refuses missing validation evidence before merging", async () => {
    const dir = useRegressionPolicy({
      autonomy: {
        mode: "guarded",
        merge: { enabled: false, require_validation_evidence: true },
      },
    });
    try {
      const task = store.createTask({
        id: "task-761-accept-validation",
        title: "Acceptance validation gate",
        spec_ref: "https://github.com/org/repo/pull/81",
      });
      store.claimTask(task.id, "agent-author");
      store.reportEvidence({ task_id: task.id, agent_id: "agent-reviewer", kind: "review", exit_code: 0, output: `head_sha: ${HEAD}\nPASS` });

      const cmds: string[] = [];
      const res = await acceptPR(store, "org/repo", task.id, { actor: "alan", runner: regressionRunner(cmds) });
      expect(res.merged).toBe(false);
      expect(res.reason).toBe("missing_validation");
      expect(cmds.some((c) => c.startsWith("pr merge"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("positive: explicit acceptance records a failed touched-path lookup in artifact and audit", async () => {
    const dir = useRegressionPolicy({
      autonomy: {
        mode: "assist",
        merge: { enabled: false, require_validation_evidence: true },
        risk_exceptions: { paths: ["src/"], require_human: true },
      },
    });
    try {
      const task = store.createTask({
        id: "task-761-accept-risk-audit",
        title: "Acceptance risk audit",
        spec_ref: "https://github.com/org/repo/pull/82",
      });
      store.claimTask(task.id, "agent-author");
      store.reportEvidence({ task_id: task.id, agent_id: "agent-author", kind: "test_run", command: "npm test", exit_code: 0 });
      store.reportEvidence({ task_id: task.id, agent_id: "agent-reviewer", kind: "review", exit_code: 0, output: `head_sha: ${HEAD}\nPASS` });

      const cmds: string[] = [];
      const res = await acceptPR(store, "org/repo", task.id, {
        actor: "alan",
        runner: regressionRunner(cmds, { filesError: "502 bad gateway" }),
      });
      expect(res.merged).toBe(true);

      const accepted = store.auditLog(100).find((e: any) => e.entity_id === task.id && e.action === "accepted");
      expect(accepted).toBeTruthy();
      const auditData = typeof accepted.data === "string" ? JSON.parse(accepted.data) : accepted.data;
      expect(auditData.touched_paths_error).toContain("502");
      const artifact = (store.listArtifacts(task.id) as any[]).find((a) => String(a.title).includes("accepted merge"));
      expect(artifact).toBeTruthy();
      const body = JSON.parse(String(artifact.content));
      expect(body.touched_paths_error).toContain("502");
      expect(body.risk_match).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("negative: repeated acceptance refusals are audited each time but artifact-deduped", async () => {
    const dir = useRegressionPolicy({
      autonomy: { mode: "assist", merge: { enabled: false } },
    });
    try {
      const task = store.createTask({
        id: "task-761-accept-dedupe",
        title: "Acceptance refusal dedupe",
        spec_ref: "https://github.com/org/repo/pull/83",
      });
      store.claimTask(task.id, "agent-author");
      const runner = regressionRunner([]);
      for (let i = 0; i < 3; i++) {
        const res = await acceptPR(store, "org/repo", task.id, { actor: "alan", runner });
        expect(res.merged).toBe(false);
        expect(res.reason).toBe("missing_review");
      }
      const artifacts = (store.listArtifacts(task.id) as any[]).filter((a) => String(a.title).includes("accept: refused"));
      expect(artifacts).toHaveLength(1);
      const audit = store.auditLog(100).filter((e: any) => e.entity_id === task.id && e.action === "accept_refused");
      expect(audit).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
