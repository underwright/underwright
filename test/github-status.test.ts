import { describe, expect, it } from "vitest";
import { SqliteStore } from "../src/store.js";
import { mirrorGithubStatus, postGithubDigest } from "../src/github-status.js";
import type { Policy } from "../src/policy.js";

const repo = "org/repo";
const policy: Policy = {
  dod: {}, enforcement: "observe",
  github_status: { enabled: true, status_comments: true, digest_hours: 1, digest_issue: 7 },
};

function runnerCapture(options: { failOn?: string } = {}) {
  const calls: Array<{ cmd: string; input?: string }> = [];
  const runner = (cmd: string, input?: string) => {
    calls.push({ cmd, input });
    if (options.failOn && cmd.includes(options.failOn)) throw new Error("induced gh failure");
    if (cmd.includes("issue list")) return [];
    if (cmd.includes("issue create")) return "https://github.com/org/repo/issues/77";
    return "";
  };
  return { calls, runner };
}

describe("github status mirror", () => {
  it("posts lifecycle comments for new issue-linked task events and advances the cursor", async () => {
    const store = new SqliteStore(":memory:");
    const { calls, runner } = runnerCapture();
    await store.createTask({
      id: "gh-100", title: "Mirror me", spec_ref: "https://github.com/org/repo/issues/100",
      ac_ids: ["a"], type: "feature", estimate: "S",
    });

    const first = await mirrorGithubStatus(store, repo, { runner, policy });
    expect(first).toMatchObject({ ok: true, comments_posted: 0, events_scanned: 0 });

    await store.claimTask("gh-100", "agent-1");
    const second = await mirrorGithubStatus(store, repo, { runner, policy });
    expect(second).toMatchObject({ ok: true, comments_posted: 1, events_scanned: 1 });
    expect(second.cursor).toBeGreaterThan(second.started_cursor);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("issue comment 100 --repo org/repo --body-file -");
    expect(calls[0].input).toContain("**Underwright status:** `claimed`");
    expect(calls[0].input).toContain("gh-100");
    await store.close();
  });

  it("negative: a failed comment keeps the event pending for retry", async () => {
    const store = new SqliteStore(":memory:");
    await store.createTask({
      id: "gh-101", title: "Retry me", spec_ref: "https://github.com/org/repo/issues/101",
      ac_ids: ["a"], type: "feature", estimate: "S",
    });
    await mirrorGithubStatus(store, repo, { runner: runnerCapture().runner, policy });
    await store.setTaskStatus("gh-101", "blocked", "agent-1");

    const failing = runnerCapture({ failOn: "issue comment" });
    const failed = await mirrorGithubStatus(store, repo, { runner: failing.runner, policy });
    expect(failed.ok).toBe(false);
    expect(failed.comments_posted).toBe(0);
    expect(failed.errors[0]).toContain("induced gh failure");

    const succeeding = runnerCapture();
    const retried = await mirrorGithubStatus(store, repo, { runner: succeeding.runner, policy });
    expect(retried).toMatchObject({ ok: true, comments_posted: 1 });
    expect(succeeding.calls[0].cmd).toContain("issue comment 101");
    await store.close();
  });
});

describe("github digest mirror", () => {
  it("positive: posts a cadence-due digest once and suppresses the immediate repeat", async () => {
    const store = new SqliteStore(":memory:");
    const { calls, runner } = runnerCapture();
    const now = new Date("2026-12-03T18:00:00Z");
    const first = await postGithubDigest(store, repo, { runner, policy, dueOnly: true, now });
    expect(first).toMatchObject({ ok: true, due: true, posted: true, issue: 7 });
    expect(calls.some(c => c.cmd === "issue comment 7 --repo org/repo --body-file -" && c.input?.includes("Board digest"))).toBe(true);

    const second = await postGithubDigest(store, repo, { runner, policy, dueOnly: true, now: new Date("2026-12-03T18:30:00Z") });
    expect(second).toMatchObject({ ok: true, due: false, posted: false, reason: "not_due" });
    expect(calls.filter(c => c.cmd.includes("issue comment")).length).toBe(1);
    await store.close();
  });

  it("negative: comment failure is reported and can retry on a later watch tick", async () => {
    const store = new SqliteStore(":memory:");
    const failing = runnerCapture({ failOn: "issue comment" });
    const bad = await postGithubDigest(store, repo, { runner: failing.runner, policy, dueOnly: true, now: new Date("2026-12-03T18:00:00Z") });
    expect(bad).toMatchObject({ ok: false, due: true, posted: false });
    expect(bad.error).toContain("induced gh failure");

    const succeeding = runnerCapture();
    const retry = await postGithubDigest(store, repo, { runner: succeeding.runner, policy, dueOnly: true, now: new Date("2026-12-03T18:10:00Z") });
    expect(retry).toMatchObject({ ok: true, due: true, posted: true, issue: 7 });
    await store.close();
  });

  it("creates a marked digest issue when policy does not configure one", async () => {
    const store = new SqliteStore(":memory:");
    const { calls, runner } = runnerCapture();
    const noFixedIssue: Policy = { dod: {}, enforcement: "observe", github_status: { digest_hours: 1 } };
    const result = await postGithubDigest(store, repo, { runner, policy: noFixedIssue, dueOnly: true, now: new Date("2026-12-03T18:00:00Z") });
    expect(result).toMatchObject({ ok: true, posted: true, issue: 77 });
    expect(calls.some(c => c.cmd.includes("issue create") && c.input?.includes("underwright-board-digest"))).toBe(true);
    await store.close();
  });
});
