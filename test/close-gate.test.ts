import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { syncIssues, syncPRs } from "../src/github.js";
import { branchReferencesIssue, closeEligibility, textReferencesIssue, textSignalsFix } from "../src/close-gate.js";
import { getIssueClosePolicy, type Policy } from "../src/policy.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-close-gate-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  return store;
}

const SHA = "8969abcdef0123456789abcdef0123456789abcd";
const fields = "number,title,body,url,state,labels,headRefName,headRefOid,baseRefName,mergedAt,mergeCommit";

type PrFixture = {
  number: number; title?: string; body?: string; url?: string; state: string;
  labels?: { name: string }[]; headRefName?: string; headRefOid?: string;
  baseRefName?: string; mergedAt?: string | null; mergeCommit?: { oid: string } | null;
};
const pr = (n: number, over: Partial<PrFixture>): PrFixture => ({
  number: n,
  title: `pr ${n}`,
  body: "",
  url: `https://github.com/covasant/Aura/pull/${n}`,
  labels: [],
  headRefName: `fix/${n}`,
  headRefOid: "abc1234",
  baseRefName: "develop",
  mergedAt: null,
  ...over,
});

function runnerFor(opts: {
  repo?: string;
  openIssues?: any[];
  closedIssues?: any[];
  prs?: PrFixture[];
  searchPrs?: PrFixture[];
  timeline?: any[];
  compareStatus?: string;
  defaultBranch?: string;
  prDetails?: Record<number, PrFixture>;
}) {
  const repo = opts.repo ?? "covasant/Aura";
  const calls: { cmd: string; input?: string }[] = [];
  const runner = (cmd: string, input?: string): any => {
    calls.push({ cmd, input });
    if (cmd.startsWith("issue list") && cmd.includes("--state open")) return opts.openIssues ?? [];
    if (cmd.startsWith("issue list") && cmd.includes("--state closed")) return opts.closedIssues ?? [];
    if (cmd.startsWith("pr list") && cmd.includes("--search")) return opts.searchPrs ?? opts.prs ?? [];
    if (cmd.startsWith("pr list")) return opts.prs ?? [];
    if (cmd.includes(`/issues/`) && cmd.includes("/timeline")) return opts.timeline ?? [];
    if (cmd.startsWith(`api repos/${repo}/compare/`)) return opts.compareStatus ?? "ahead";
    if (cmd === `api repos/${repo} --jq .default_branch`) return opts.defaultBranch ?? (repo === "covasant/Aura" ? "develop" : "main");
    const view = cmd.match(/^pr view (\d+) /);
    if (view) return opts.prDetails?.[Number(view[1])] ?? opts.prs?.find(p => p.number === Number(view[1]));
    if (/^issue (edit|comment|close) /.test(cmd)) return "";
    throw new Error(`Unexpected command: ${cmd}`);
  };
  return { runner, calls };
}

const auraPolicy: Policy = {
  dod: {}, enforcement: "observe",
  github_sync: {
    enabled: true,
    repos: ["covasant/Aura"],
    issue_close: {
      "covasant/Aura": { mode: "label_only", label: "pending-deploy", base: "develop" },
    },
  },
};

describe("issue-close policy", () => {
  it("defaults every repo to merged-on-base closing and parses the Aura label-only override", () => {
    expect(getIssueClosePolicy("org/repo", { dod: {}, enforcement: "observe" })).toEqual({
      mode: "on_merged_fix", label: "pending-deploy", base: "",
    });
    expect(getIssueClosePolicy("covasant/Aura", auraPolicy)).toEqual({
      mode: "label_only", label: "pending-deploy", base: "develop",
    });
    expect(getIssueClosePolicy("covasant/aura", auraPolicy)).toEqual({
      mode: "label_only", label: "pending-deploy", base: "develop",
    });
    expect(getIssueClosePolicy("covasant/Aura", {
      dod: {}, enforcement: "observe",
      github_sync: { issue_close: { "covasant/aura": { mode: "never" } } },
    })).toEqual({ mode: "never", label: "pending-deploy", base: "" });
  });

  it("falls back to safe defaults for malformed modes and supports a wildcard override", () => {
    const policy: Policy = {
      dod: {}, enforcement: "observe",
      github_sync: {
        enabled: true,
        repos: ["covasant/Aura", "org/repo"],
        issue_close: {
          "*": { mode: "never" },
          "covasant/Aura": { mode: "bogus" as never, label: "", base: "develop" },
        },
      },
    };
    expect(getIssueClosePolicy("org/repo", policy).mode).toBe("never");
    // An explicitly malformed mode is safer as a no-write refusal than as a
    // close-capable fallback; an absent entry still defaults to on_merged_fix.
    expect(getIssueClosePolicy("covasant/Aura", policy)).toEqual({
      mode: "never", label: "pending-deploy", base: "develop",
    });
  });
});

describe("close-gate candidate matching", () => {
  it("recognizes issue-number branches without matching embedded digits", () => {
    for (const branch of ["uw/gh-aura-8925", "uw/gh-8925-drop-orphans", "fix/8925", "feat/8925-orphan-drop"]) {
      expect(branchReferencesIssue(branch, 8925), branch).toBe(true);
    }
    for (const branch of ["fix/18925", "feature/8925", "fix/foo-8925"]) {
      expect(branchReferencesIssue(branch, 8925), branch).toBe(false);
    }
  });

  it("recognizes explicit issue references in title/body without matching longer numbers", () => {
    expect(textReferencesIssue("fixes #8925", 8925)).toBe(true);
    expect(textReferencesIssue("see covasant/Aura#8925", 8925)).toBe(true);
    expect(textReferencesIssue("see 8925", 8925)).toBe(true);
    expect(textSignalsFix("fixes #8925", 8925)).toBe(true);
    expect(textSignalsFix("Documents the adjacent defect filed as #8925", 8925)).toBe(false);
    expect(textSignalsFix("uw:gh-aura-8925", 8925)).toBe(true);
    expect(textSignalsFix("fix: #8925", 8925)).toBe(true);
    expect(textSignalsFix("resolve covasant/Aura#8925", 8925)).toBe(true);
    expect(textReferencesIssue("see 18925", 8925)).toBe(false);
  });
});

describe("closeEligibility", () => {
  it("returns no_pr when discovery finds no candidates", async () => {
    const { runner, calls } = runnerFor({ prs: [], timeline: [] });
    const verdict = await closeEligibility("covasant/Aura", 8908, "develop", runner);
    expect(verdict).toMatchObject({ eligible: false, reason: "no_pr" });
    expect(calls.some(c => c.cmd.includes("/timeline"))).toBe(true);
  });

  it("#8908 fixture: an open candidate refuses as pr_open", async () => {
    const open = pr(8917, { state: "OPEN", headRefName: "fix/8908-run-lakebase-sql", body: "Addresses #8908" });
    const { runner } = runnerFor({ prs: [open] });
    const verdict = await closeEligibility("covasant/Aura", 8908, "develop", runner);
    expect(verdict).toMatchObject({ eligible: false, reason: "pr_open", pr: 8917 });
  });

  it("a closed-unmerged candidate refuses as pr_closed_unmerged", async () => {
    const closed = pr(8949, { state: "CLOSED", mergedAt: null, body: "Addresses #8925" });
    const { runner } = runnerFor({ prs: [closed] });
    const verdict = await closeEligibility("covasant/Aura", 8925, "develop", runner);
    expect(verdict).toMatchObject({ eligible: false, reason: "pr_closed_unmerged", pr: 8949 });
  });

  it("a merged PR on the wrong base or unreachable from base refuses as not_on_base", async () => {
    const wrongBase = pr(8969, {
      state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA },
      baseRefName: "feature-branch", body: "Addresses #8925",
    });
    const { runner } = runnerFor({ prs: [wrongBase] });
    expect(await closeEligibility("covasant/Aura", 8925, "develop", runner))
      .toMatchObject({ eligible: false, reason: "not_on_base", pr: 8969 });

    const unreachable = pr(8969, {
      state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA }, body: "Addresses #8925",
    });
    const diverged = runnerFor({ prs: [unreachable], compareStatus: "diverged" });
    expect(await closeEligibility("covasant/Aura", 8925, "develop", diverged.runner))
      .toMatchObject({ eligible: false, reason: "not_on_base", pr: 8969 });
  });

  it("uses the repository default branch when policy leaves base empty", async () => {
    const featureMerge = pr(8969, {
      state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA },
      title: "fix(#8925): orphan tables", baseRefName: "feature-branch", body: "",
    });
    const { runner, calls } = runnerFor({ prs: [featureMerge], defaultBranch: "develop" });
    const verdict = await closeEligibility("covasant/Aura", 8925, "", runner);
    expect(verdict).toMatchObject({ eligible: false, reason: "not_on_base", pr: 8969 });
    expect(calls.some(c => c.cmd === "api repos/covasant/Aura --jq .default_branch")).toBe(true);
  });

  it("fails closed when neither policy nor the repository API can establish the base", async () => {
    const merged = pr(8969, {
      state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA },
      title: "fix(#8925): orphan tables", body: "",
    });
    const f = runnerFor({ prs: [merged] });
    const runner = (cmd: string, input?: string) => {
      if (cmd === "api repos/covasant/Aura --jq .default_branch") throw new Error("api unavailable");
      return f.runner(cmd, input);
    };
    const verdict = await closeEligibility("covasant/Aura", 8925, "", runner);
    expect(verdict).toMatchObject({ eligible: false, reason: "not_on_base", pr: 8969 });
    expect(verdict.errors.join("\n")).toContain("default-branch");
  });

  it("#8925 positive fixture: merged into develop and reachable means merged_on_base", async () => {
    const merged = pr(8969, {
      state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA },
      headRefName: "uw/gh-aura-8925", body: "Addresses #8925",
    });
    const { runner } = runnerFor({ prs: [merged], compareStatus: "ahead" });
    const verdict = await closeEligibility("covasant/Aura", 8925, "develop", runner);
    expect(verdict).toMatchObject({ eligible: true, reason: "merged_on_base", pr: 8969, sha: SHA });
  });

  it("collects a same-repo cross-referenced PR from the issue timeline and fetches its detail", async () => {
    const merged = pr(8969, {
      state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA },
      title: "fix(#8925): orphan tables", body: "",
    });
    const timeline = [{
      event: "cross-referenced",
      source: { issue: { number: 8969, html_url: "https://github.com/covasant/Aura/pull/8969", pull_request: {} } },
    }];
    const { runner, calls } = runnerFor({ prs: [], searchPrs: [], timeline, prDetails: { 8969: merged } });
    const verdict = await closeEligibility("covasant/Aura", 8925, "develop", runner);
    expect(verdict).toMatchObject({ eligible: true, pr: 8969 });
    expect(calls.some(c => c.cmd.startsWith("pr view 8969 "))).toBe(true);
  });

  it("does not treat a merely cross-referenced merged PR as the fixing PR", async () => {
    const adjacentDocs = pr(8948, {
      state: "MERGED", mergedAt: "2026-12-18T17:01:00Z", mergeCommit: { oid: SHA },
      title: "docs(#8736): confirmed-stale fixture recipe",
      body: "Documents the adjacent defect filed as #8925.",
    });
    const timeline = [{
      event: "cross-referenced",
      source: { issue: { number: 8948, html_url: "https://github.com/covasant/Aura/pull/8948", pull_request: {} } },
    }];
    const { runner } = runnerFor({ prs: [], searchPrs: [], timeline, prDetails: { 8948: adjacentDocs } });
    const verdict = await closeEligibility("covasant/Aura", 8925, "develop", runner);
    expect(verdict.eligible).toBe(false);
    expect(verdict.reason).not.toBe("merged_on_base");
  });

  it("#7866 fixture: open PR #8921 refuses even beside an unrelated merged PR", async () => {
    const open = pr(8921, { state: "OPEN", title: "fix(#7866): validator", body: "Addresses #7866" });
    const unrelated = pr(8948, {
      state: "MERGED", mergedAt: "2026-12-18T17:01:00Z", mergeCommit: { oid: SHA },
      title: "docs(#8736): confirmed-stale fixture recipe", body: "Mentions #7866 only as adjacent context.",
    });
    const { runner } = runnerFor({ prs: [open, unrelated] });
    const verdict = await closeEligibility("covasant/Aura", 7866, "develop", runner);
    expect(verdict).toMatchObject({ eligible: false, reason: "pr_open", pr: 8921 });
  });
});

describe("syncIssues close-gate effects", () => {
  const issue = (n: number, labels: string[] = []) => ({
    number: n, title: `issue ${n}`, body: "", state: "OPEN",
    url: `https://github.com/covasant/Aura/issues/${n}`,
    labels: labels.map(name => ({ name })),
  });

  it("#8908 negative: task done + only open PR emits close_refused and never runs issue close", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-8908", title: "run lakebase sql", spec_ref: "https://github.com/covasant/Aura/issues/8908" });
    await store.setTaskStatus("gh-8908", "done", "test");
    const open = pr(8917, { state: "OPEN", headRefName: "fix/8908-run-lakebase-sql", body: "Addresses #8908" });
    const { runner, calls } = runnerFor({ openIssues: [issue(8908)], prs: [open] });
    const res = await syncIssues(store, "covasant/Aura", "github-sync", { runner, policy: auraPolicy });
    expect(res.closed_issues).toEqual([]);
    expect(calls.filter(c => c.cmd.startsWith("issue close"))).toEqual([]);
    expect(calls.filter(c => c.cmd.startsWith("issue edit"))).toEqual([]);
    expect(store.auditLog(50).some((e: any) => e.action === "close_refused" && String(e.data).includes("pr_open"))).toBe(true);
  });

  it("#8925 positive: Aura label-only labels/comments exactly once, never closes, and repeated sync is idempotent", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-8925", title: "orphan tables", spec_ref: "https://github.com/covasant/Aura/issues/8925" });
    await store.setTaskStatus("gh-8925", "done", "test");
    const merged = pr(8969, {
      state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA },
      headRefName: "uw/gh-aura-8925", body: "Addresses #8925",
    });
    const { runner, calls } = runnerFor({ openIssues: [issue(8925)], prs: [merged], compareStatus: "ahead" });
    const first = await syncIssues(store, "covasant/Aura", "github-sync", { runner, policy: auraPolicy });
    expect(first.closed_issues).toEqual([]);
    expect(calls.filter(c => c.cmd === "issue edit 8925 --repo covasant/Aura --add-label pending-deploy")).toHaveLength(1);
    expect(calls.filter(c => c.cmd.startsWith("issue close"))).toEqual([]);
    const comments = calls.filter(c => c.cmd.startsWith("issue comment 8925 "));
    expect(comments).toHaveLength(1);
    expect(comments[0].input).toContain("<!-- underwright:merged-fix -->");
    expect(comments[0].input).toContain("#8969");
    expect(comments[0].input).toContain(SHA.slice(0, 12));
    expect(comments[0].input).toContain("left OPEN pending deployed validation");
    expect(comments[0].input).toContain("— github-sync");

    calls.length = 0;
    await syncIssues(store, "covasant/Aura", "github-sync", { runner, policy: auraPolicy });
    expect(calls.filter(c => c.cmd.startsWith("issue edit"))).toEqual([]);
    expect(calls.filter(c => c.cmd.startsWith("issue comment"))).toEqual([]);
    expect(calls.filter(c => c.cmd.startsWith("issue close"))).toEqual([]);
  });

  it("marker-linked tasks use the same gate rather than the legacy close path", async () => {
    const store = fixture();
    await store.createTask({ id: "task-marker-1", title: "marker task" });
    await store.setTaskStatus("task-marker-1", "done", "test");
    const marked = { ...issue(8908), body: "uw:task-marker-1" };
    const open = pr(8917, { state: "OPEN", title: "fix(#8908): run lakebase sql", body: "Addresses #8908" });
    const { runner, calls } = runnerFor({ openIssues: [marked], prs: [open] });
    const res = await syncIssues(store, "covasant/Aura", "github-sync", { runner, policy: auraPolicy });
    expect(res.close_refusals).toEqual([{ issue: 8908, taskId: "task-marker-1" }]);
    expect(calls.filter(c => c.cmd.startsWith("issue close"))).toEqual([]);
    expect(store.auditLog(50).some((e: any) => e.entity_id === "task-marker-1" && e.action === "close_refused")).toBe(true);
  });

  it("memoizes read-only PR discovery across done issues in one sync pass", async () => {
    const store = fixture();
    for (const n of [8908, 7866]) {
      await store.createTask({ id: `gh-${n}`, title: `issue ${n}`, spec_ref: `https://github.com/covasant/Aura/issues/${n}` });
      await store.setTaskStatus(`gh-${n}`, "done", "test");
    }
    const open8908 = pr(8917, { state: "OPEN", title: "fix(#8908): run lakebase sql", body: "Addresses #8908" });
    const open7866 = pr(8921, { state: "OPEN", title: "fix(#7866): validators", body: "Addresses #7866" });
    const { runner, calls } = runnerFor({ openIssues: [issue(8908), issue(7866)], prs: [open8908, open7866] });
    await syncIssues(store, "covasant/Aura", "github-sync", { runner, policy: auraPolicy });
    const broad = calls.filter(c => c.cmd.startsWith("pr list") && !c.cmd.includes("--search"));
    expect(broad).toHaveLength(1);
    expect(calls.filter(c => c.cmd.startsWith("issue close"))).toEqual([]);
  });

  it("default on_merged_fix mode closes exactly once only when merged and reachable", async () => {
    const store = fixture();
    const repo = "org/repo";
    await store.createTask({ id: "gh-50", title: "default close", spec_ref: `https://github.com/${repo}/issues/50` });
    await store.setTaskStatus("gh-50", "done", "test");
    const merged = {
      ...pr(51, { state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA }, body: "fixes #50", baseRefName: "main" }),
      url: `https://github.com/${repo}/pull/51`,
    };
    const openIssue = { ...issue(50), url: `https://github.com/${repo}/issues/50` };
    const { runner, calls } = runnerFor({ repo, openIssues: [openIssue], prs: [merged], compareStatus: "identical" });
    const res = await syncIssues(store, repo, "github-sync", { runner });
    expect(res.closed_issues).toEqual([50]);
    const closes = calls.filter(c => c.cmd.startsWith("issue close 50 "));
    expect(closes).toHaveLength(1);
    expect(closes[0].cmd).toContain("Completed via underwright evidence gate.");
    expect(closes[0].cmd).toContain("— github-sync");
  });

  it("label-only uses GitHub label/comment state as idempotence even without a local artifact", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-8925", title: "orphan tables", spec_ref: "https://github.com/covasant/Aura/issues/8925" });
    await store.setTaskStatus("gh-8925", "done", "test");
    const merged = pr(8969, { state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA }, title: "fix(#8925): orphan tables" });
    const timeline = [{ event: "commented", body: "<!-- underwright:merged-fix -->\nalready posted" }];
    const { runner, calls } = runnerFor({ openIssues: [issue(8925, ["pending-deploy"])], prs: [merged], timeline });
    await syncIssues(store, "covasant/Aura", "github-sync", { runner, policy: auraPolicy });
    expect(calls.filter(c => c.cmd.startsWith("issue edit"))).toEqual([]);
    expect(calls.filter(c => c.cmd.startsWith("issue comment"))).toEqual([]);
    expect(calls.filter(c => c.cmd.startsWith("issue close"))).toEqual([]);
  });

  it("mode never performs no close, label, or comment even when eligible", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-8925", title: "orphan tables", spec_ref: "https://github.com/covasant/Aura/issues/8925" });
    await store.setTaskStatus("gh-8925", "done", "test");
    const merged = pr(8969, { state: "MERGED", mergedAt: "2026-12-18T17:06:00Z", mergeCommit: { oid: SHA }, body: "Addresses #8925" });
    const policy: Policy = {
      dod: {}, enforcement: "observe",
      github_sync: { enabled: true, repos: ["covasant/Aura"], issue_close: { "covasant/Aura": { mode: "never" } } },
    };
    const { runner, calls } = runnerFor({ openIssues: [issue(8925)], prs: [merged] });
    await syncIssues(store, "covasant/Aura", "github-sync", { runner, policy });
    expect(calls.filter(c => c.cmd.startsWith("issue close"))).toEqual([]);
    expect(calls.filter(c => c.cmd.startsWith("issue edit"))).toEqual([]);
    expect(calls.filter(c => c.cmd.startsWith("issue comment"))).toEqual([]);
    expect(calls.filter(c => c.cmd.startsWith("pr list"))).toEqual([]);
  });
});

describe("syncPRs closed-unmerged handling", () => {
  it("a marker-matched closed-unmerged PR blocks rather than completes its task", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-99", title: "closed PR fixture" });
    const closed = {
      number: 100, title: "withdrawn fix", body: "", state: "CLOSED", mergedAt: null,
      url: "https://github.com/org/repo/pull/100", labels: [], headRefName: "feat/gh-99", headRefOid: "abc1234",
      baseRefName: "main",
    };
    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return [closed];
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const res = await syncPRs(store, "org/repo", "github-pr-sync", { runner });
    expect(res.closed_tasks).toEqual([]);
    expect(res.blocked_tasks).toEqual(["gh-99"]);
    expect(store.getTask("gh-99").status).toBe("blocked");
    expect(store.auditLog(50).some((e: any) => e.action === "pr_closed_unmerged" && String(e.data).includes("100"))).toBe(true);
    expect(store.listArtifacts("gh-99").some((a: any) => String(a.content).includes("closed without merging"))).toBe(true);
  });

  it("does not re-block a reopened task for the same closed-unmerged PR", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-99", title: "closed PR fixture" });
    const closed = {
      number: 100, title: "withdrawn fix", body: "", state: "CLOSED", mergedAt: null,
      url: "https://github.com/org/repo/pull/100", labels: [], headRefName: "feat/gh-99", headRefOid: "abc1234",
      baseRefName: "main",
    };
    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return [closed];
      throw new Error(`Unexpected command: ${cmd}`);
    };
    await syncPRs(store, "org/repo", "github-pr-sync", { runner });
    expect(store.getTask("gh-99").status).toBe("blocked");
    const reopened = store.reopenTask("gh-99", "human", "superseded manually");
    expect(reopened.error).toBeUndefined();
    await syncPRs(store, "org/repo", "github-pr-sync", { runner });
    expect(store.getTask("gh-99").status).toBe("open");
  });

  it("does not block a task whose closed-unmerged PR has an open sibling replacement", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-99", title: "closed PR fixture" });
    const closed = {
      number: 100, title: "withdrawn fix", body: "", state: "CLOSED", mergedAt: null,
      url: "https://github.com/org/repo/pull/100", labels: [], headRefName: "feat/gh-99", headRefOid: "abc1234",
      baseRefName: "main",
    };
    const open = {
      number: 101, title: "replacement fix", body: "", state: "OPEN", mergedAt: null,
      url: "https://github.com/org/repo/pull/101", labels: [], headRefName: "feat/gh-99-v2", headRefOid: "def4567",
      baseRefName: "main",
    };
    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return [closed, open];
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const res = await syncPRs(store, "org/repo", "github-pr-sync", { runner });
    expect(res.blocked_tasks).toEqual([]);
    expect(store.getTask("gh-99").status).not.toBe("blocked");
  });

  it("resolves namespaced uw/groom branches to their gh-<slug>-<n> task", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-aura-8925", title: "orphan tables" });
    const closed = {
      number: 8949, title: "groom-gh-aura-8925", body: "This groom task fixes #8925.", state: "CLOSED", mergedAt: null,
      url: "https://github.com/covasant/Aura/pull/8949", labels: [], headRefName: "uw/groom-gh-aura-8925-c67460", headRefOid: "abc1234",
      baseRefName: "develop",
    };
    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return [closed];
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const res = await syncPRs(store, "covasant/Aura", "github-pr-sync", { runner });
    expect(res.linked).toEqual([{ taskId: "gh-aura-8925", pr: 8949 }]);
    expect(res.blocked_tasks).toEqual(["gh-aura-8925"]);
    expect(store.getTask("gh-aura-8925").status).toBe("blocked");
  });

  it("infers the repo issue task from fix/<issue> branches", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-7866", title: "validators" });
    const merged = {
      number: 8921, title: "fix(#7866): validators", body: "", state: "MERGED", mergedAt: "2026-12-18T17:06:00Z",
      url: "https://github.com/covasant/Aura/pull/8921", labels: [], headRefName: "fix/7866-validators", headRefOid: "abc1234",
      baseRefName: "develop",
    };
    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return [merged];
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const res = await syncPRs(store, "covasant/Aura", "github-pr-sync", { runner });
    expect(res.linked).toEqual([{ taskId: "gh-7866", pr: 8921 }]);
    expect(res.closed_tasks).toEqual(["gh-7866"]);
    expect(store.getTask("gh-7866").status).toBe("done");
  });

  it("a merged marker-matched PR still completes its task", async () => {
    const store = fixture();
    await store.createTask({ id: "gh-98", title: "merged PR fixture" });
    const merged = {
      number: 101, title: "merged fix", body: "", state: "MERGED", mergedAt: "2026-12-18T17:06:00Z",
      url: "https://github.com/org/repo/pull/101", labels: [], headRefName: "feat/gh-98", headRefOid: "abc1234",
      baseRefName: "main",
    };
    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return [merged];
      throw new Error(`Unexpected command: ${cmd}`);
    };
    const res = await syncPRs(store, "org/repo", "github-pr-sync", { runner });
    expect(res.closed_tasks).toEqual(["gh-98"]);
    expect(res.blocked_tasks).toEqual([]);
    expect(store.getTask("gh-98").status).toBe("done");
  });
});
