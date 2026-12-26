// gh-543: PR review gate — independent, stronger-or-equal tier, bound to head SHA,
// spawned on PR existence (not only on task completion).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { autoMergePR, syncPRs } from "../src/github.js";
import { dispatchGithubEvent } from "../src/webhook.js";
import { foldHeadSha, reviewedHeadSha, shaMatches } from "../src/review-sha.js";
import { getAutoMergePolicy, getDispatcherPolicy, getModelRouting, tierForTask } from "../src/policy.js";

const DB = "/tmp/uw-test-review-gate.db";
const OLD = "1111111111111111111111111111111111111111";
const HEAD = "2222222222222222222222222222222222222222";
const REPO = "org/repo";
const green = {
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
};

let store: SqliteStore;
let polDir: string;

beforeEach(() => {
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) rmSync(f, { force: true });
  polDir = mkdtempSync("/tmp/uw-review-gate-pol-");
  writeFileSync(`${polDir}/policy.json`, JSON.stringify({ automerge: { [REPO]: { enabled: true, method: "merge" } } }));
  process.env.UNDERWRIGHT_POLICY = `${polDir}/policy.json`;
  store = new SqliteStore(DB);
});

afterEach(() => {
  store.close();
  rmSync(polDir, { recursive: true, force: true });
});

function runner(pr: number, cmds: string[]) {
  return (cmd: string) => {
    cmds.push(cmd);
    if (cmd.startsWith(`pr view ${pr}`) && cmd.includes("headRefOid")) return { headRefOid: HEAD };
    if (cmd.startsWith(`pr view ${pr}`)) return green;
    if (cmd.startsWith(`pr merge ${pr}`)) return "merged";
    throw new Error(`unexpected gh ${cmd}`);
  };
}

function implemented(id: string, pr: number, author = "claude@yoga") {
  store.createTask({ id, title: `Work ${id}`, spec_ref: `https://github.com/${REPO}/pull/${pr}` });
  store.claimTask(id, author);
  store.reportEvidence({ task_id: id, agent_id: author, kind: "test_run", command: "npm test", exit_code: 0 });
}

const review = (taskId: string, agent: string, sha: string | null, exit = 0) =>
  store.reportEvidence(foldHeadSha({ task_id: taskId, agent_id: agent, kind: "review", output: "verdict", exit_code: exit, ...(sha ? { head_sha: sha } : {}) }) as any);

const merges = (cmds: string[]) => cmds.filter((c) => c.startsWith("pr merge"));

describe("gh-543 head-sha plumbing", () => {
  it("folds head_sha into evidence output and parses agent + GitHub review formats", () => {
    expect(foldHeadSha({ output: "LGTM", head_sha: "ABCDEF1" })).toEqual({ output: "head_sha: abcdef1\nLGTM" });
    expect(foldHeadSha({ output: "x", head_sha: "not-a-sha" })).toEqual({ output: "x" });
    expect(reviewedHeadSha({ output: "head_sha: abcdef1\nLGTM" })).toBe("abcdef1");
    expect(reviewedHeadSha({ output: "pull_request_review approved by bob\ncommit 2222222222" })).toBe("2222222222");
    expect(reviewedHeadSha({ output: "LGTM" })).toBeNull();
    expect(shaMatches("2222222", HEAD)).toBe(true);
    expect(shaMatches("1111111", HEAD)).toBe(false);
    expect(shaMatches("222", HEAD)).toBe(false);
  });
});

describe("gh-543 stronger-tier-gate", () => {
  it("positive: green CI + fresh equal-tier independent review merges", async () => {
    implemented("t-pos", 101);
    review("t-pos", "agy@box", HEAD);
    const cmds: string[] = [];
    const res = await autoMergePR(store, REPO, "t-pos", { runner: runner(101, cmds) });
    expect(res).toMatchObject({ merged: true, pr: 101 });
    expect(merges(cmds)).toEqual([`pr merge 101 --repo ${REPO} --merge --match-head-commit ${HEAD}`]);
    const ev = store.auditLog(100).find((e: any) => e.entity_id === "t-pos" && e.action === "automerge");
    const data = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
    expect(data).toMatchObject({ reviewer: "agy@box", reviewer_tier: 2, author: "claude@yoga", author_tier: 2, head_sha: HEAD });
  });

  it("negative: a weaker-tier reviewer does not satisfy the gate", async () => {
    implemented("t-weak", 102);
    review("t-weak", "codex@laptop", HEAD);
    const cmds: string[] = [];
    const res = await autoMergePR(store, REPO, "t-weak", { runner: runner(102, cmds) });
    expect(res).toMatchObject({ merged: false, reason: "weaker_reviewer" });
    expect(merges(cmds)).toEqual([]);
  });

  it("negative: reviewer == author is self_review", async () => {
    implemented("t-self", 103);
    review("t-self", "claude@yoga", HEAD);
    const cmds: string[] = [];
    const res = await autoMergePR(store, REPO, "t-self", { runner: runner(103, cmds) });
    expect(res).toMatchObject({ merged: false, reason: "self_review" });
    expect(merges(cmds)).toEqual([]);
  });

  it("a stronger reviewer of a weaker implementer passes; human GitHub reviews always meet the floor", async () => {
    implemented("t-up", 104, "codex@laptop");
    review("t-up", "claude@yoga", HEAD);
    const cmds: string[] = [];
    expect((await autoMergePR(store, REPO, "t-up", { runner: runner(104, cmds) })).merged).toBe(true);

    implemented("t-human", 105);
    store.reportEvidence({ task_id: "t-human", agent_id: "github:alice", kind: "review", exit_code: 0, output: `pull_request_review approved by alice\ncommit ${HEAD}` });
    expect((await autoMergePR(store, REPO, "t-human", { runner: runner(105, []) })).merged).toBe(true);
  });

  it("dispatch: shipped policy requires the tier floor and routes code review to heavy", () => {
    const policy = JSON.parse(readFileSync(new URL("../underwright.policy.json", import.meta.url), "utf8"));
    expect(getDispatcherPolicy(policy).review.require_tier_floor).toBe(true);
    expect(tierForTask({ type: "review", review_kind: "code" }, getModelRouting(policy))).toBe("heavy");
    expect(getAutoMergePolicy("underwright/underwright", policy)).toEqual({ enabled: true, method: "merge", delete_branch: false });
    expect(getAutoMergePolicy("covasant/Aura", policy).enabled).toBe(false);
  });
});

describe("gh-543 head-sha-freshness", () => {
  it("negative: a review of an older commit is stale and dispatches a fresh review bound to the new head", async () => {
    implemented("t-stale", 106);
    review("t-stale", "agy@box", OLD);
    const cmds: string[] = [];
    const res = await autoMergePR(store, REPO, "t-stale", { runner: runner(106, cmds) });
    expect(res).toMatchObject({ merged: false, reason: "stale_review_head_sha", head_sha: HEAD });
    expect(merges(cmds)).toEqual([]);

    const reviews = store.getTask("t-stale").reviews as string[];
    expect(reviews).toHaveLength(1);
    const rt = store.getTask(reviews[0]);
    expect(rt).toMatchObject({ type: "review", review_of: "t-stale", review_kind: "code" });
    expect(rt.description).toContain(`head_sha: ${HEAD}`);
    expect(rt.title).toContain("@ 2222222");

    // Idempotent while open, and no respawn for the same head once done without a fresh verdict.
    await autoMergePR(store, REPO, "t-stale", { runner: runner(106, []) });
    expect(store.getTask("t-stale").reviews).toHaveLength(1);
    store.setTaskStatus(reviews[0], "done", "agy@box");
    await autoMergePR(store, REPO, "t-stale", { runner: runner(106, []) });
    expect(store.getTask("t-stale").reviews).toHaveLength(1);

    // The fresh review lands on the review task and satisfies the gate.
    review(reviews[0], "agy@box", HEAD.slice(0, 7));
    const merged: string[] = [];
    expect((await autoMergePR(store, REPO, "t-stale", { runner: runner(106, merged) })).merged).toBe(true);
    expect(merges(merged)).toHaveLength(1);
  });

  it("negative: review evidence with no head_sha cannot prove freshness", async () => {
    implemented("t-nosha", 107);
    review("t-nosha", "agy@box", null);
    const res = await autoMergePR(store, REPO, "t-nosha", { runner: runner(107, []) });
    expect(res.reason).toBe("stale_review_head_sha");
  });

  it("negative: newest fresh verdict FAIL blocks the merge without respawning a review", async () => {
    implemented("t-fail", 108);
    review("t-fail", "agy@box", HEAD, 0);
    review("t-fail", "kimi@box", HEAD, 1);
    const cmds: string[] = [];
    const res = await autoMergePR(store, REPO, "t-fail", { runner: runner(108, cmds) });
    expect(res).toMatchObject({ merged: false, reason: "review_failed" });
    expect(merges(cmds)).toEqual([]);
    expect(store.getTask("t-fail").reviews).toEqual([]);
  });

  it("webhook pull_request synchronize spawns a review for the pushed head", async () => {
    implemented("gh-77", 109);
    review("gh-77", "agy@box", OLD);
    const res = await dispatchGithubEvent(store, "pull_request", {
      action: "synchronize",
      repository: { full_name: REPO },
      pull_request: { number: 109, html_url: `https://github.com/${REPO}/pull/109`, body: "", head: { ref: "uw/gh-77", sha: HEAD } },
    });
    expect(res.effects).toEqual([expect.objectContaining({ action: "review_requested", reason: "stale_review" })]);
    const rt = store.getTask((store.getTask("gh-77").reviews as string[])[0]);
    expect(rt.description).toContain(`head_sha: ${HEAD}`);

    writeFileSync(`${polDir}/policy.json`, JSON.stringify({
      automerge: { [REPO]: { enabled: true, method: "merge" } },
      autonomy: { mode: "assist", repos: { "other/repo": { mode: "off" } } },
    }));
    const off = await dispatchGithubEvent(store, "pull_request", {
      action: "synchronize",
      repository: { full_name: "other/repo" },
      pull_request: { number: 109, head: { sha: HEAD } },
    });
    expect(off.effects[0]).toMatchObject({ action: "ignored", reason: "autonomy off for repo" });
  });

  it("webhook pull_request uses autonomy policy even without legacy automerge", async () => {
    writeFileSync(`${polDir}/policy.json`, JSON.stringify({
      autonomy: { mode: "assist", repos: { "aut/repo": { mode: "guarded" } } },
    }));
    store.createTask({ id: "t-aut", title: "autonomy-only PR", spec_ref: "https://github.com/aut/repo/pull/111" });
    const res = await dispatchGithubEvent(store, "pull_request", {
      action: "opened",
      repository: { full_name: "aut/repo" },
      pull_request: { number: 111, html_url: "https://github.com/aut/repo/pull/111", body: "", head: { ref: "uw/t-aut", sha: HEAD } },
    });
    expect(res.effects).toEqual([expect.objectContaining({ action: "review_requested", reason: "missing_review" })]);
  });
});

describe("gh-543 spawn-on-pr", () => {
  it("a PR opened after its task completed gets a claimable review task from PR sync", async () => {
    store.createTask({ id: "t-late", title: "Closed before the PR" });
    store.claimTask("t-late", "claude@yoga");
    store.setTaskStatus("t-late", "done", "claude@yoga");
    expect(store.getTask("t-late").reviews).toEqual([]);

    const cmds: string[] = [];
    const run = (cmd: string) => {
      cmds.push(cmd);
      if (cmd.startsWith("pr list")) {
        expect(cmd).toContain("headRefOid");
        return [{ number: 110, title: "follow-up", body: "uw:t-late", url: `https://github.com/${REPO}/pull/110`, state: "OPEN", labels: [], headRefName: "fix/follow-up", headRefOid: HEAD }];
      }
      return runner(110, cmds)(cmd);
    };
    const res = await syncPRs(store, REPO, "github-pr-sync", { runner: run });
    expect(res.reviews_requested).toEqual([expect.objectContaining({ taskId: "t-late", pr: 110, reason: "missing_review" })]);
    expect(res.merged).toEqual([]);
    expect(merges(cmds)).toEqual([]);
    const rid = res.reviews_requested[0].review_id;
    expect(store.getTask(rid).unfinished_blockers).toEqual([]);
    expect(store.auditLog(100).some((e: any) => e.entity_id === "t-late" && e.action === "review_spawned")).toBe(true);

    // A second sync does not duplicate the open review.
    const again = await syncPRs(store, REPO, "github-pr-sync", { runner: run });
    expect(again.reviews_requested).toEqual([]);
    expect(store.getTask("t-late").reviews).toHaveLength(1);
  });

  it("an imported pr-N task moves to in_review so its code review is not blocked", async () => {
    const run = (cmd: string) => {
      if (cmd.startsWith("pr list")) {
        return [{ number: 111, title: "human PR", body: "", url: `https://github.com/${REPO}/pull/111`, state: "OPEN", labels: [], headRefName: "human/thing", headRefOid: HEAD }];
      }
      return runner(111, [])(cmd);
    };
    await syncPRs(store, REPO, "github-pr-sync", { runner: run }); // import
    const res = await syncPRs(store, REPO, "github-pr-sync", { runner: run });
    expect(res.reviews_requested).toEqual([expect.objectContaining({ taskId: "pr-111", pr: 111 })]);
    expect(store.getTask("pr-111").status).toBe("in_review");
    expect(store.getTask(res.reviews_requested[0].review_id).unfinished_blockers).toEqual([]);
  });
});
