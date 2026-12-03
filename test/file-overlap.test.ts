import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteStore } from "../src/store.js";
import { syncPRs } from "../src/github.js";
import { matchGlob } from "../src/filematch.js";
import { rmSync } from "node:fs";

const DB = "/tmp/uw-test-file-overlap.db";
let store: SqliteStore;

beforeEach(() => {
  rmSync(DB, { force: true });
  rmSync(`${DB}-wal`, { force: true });
  rmSync(`${DB}-shm`, { force: true });
  process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
  store = new SqliteStore(DB);
});

afterEach(() => store.close());

const pr = (n: number, marker: string, branch: string) => ({
  number: n,
  title: `PR ${n}`,
  body: `uw:${marker}`,
  url: `https://github.com/org/repo/pull/${n}`,
  state: "OPEN",
  labels: [],
  headRefName: branch,
});

describe("matchGlob", () => {
  it("matches ownership globs against observed paths", () => {
    expect(matchGlob("src/db/**", "src/db/store.ts")).toBe(true);
    expect(matchGlob("src/db/**", "src/db/nested/deep.ts")).toBe(true);
    expect(matchGlob("src/db/**", "src/api/store.ts")).toBe(false);
    expect(matchGlob("**/*.ts", "a/b/c.ts")).toBe(true);
    expect(matchGlob("src/*.ts", "src/a/b.ts")).toBe(false);
    expect(matchGlob("src/*.ts", "src/a.ts")).toBe(true);
  });
});

describe("gh-317: PR file ingestion", () => {
  it("populates task_files for new PRs and never re-fetches ingested ones", async () => {
    store.createTask({ id: "gh-1", title: "Issue one" });
    const calls: string[] = [];
    const runner = (cmd: string) => {
      calls.push(cmd);
      if (cmd.startsWith("pr list")) return [pr(10, "gh-1", "feat/gh-1-work")];
      if (cmd === "pr view 10 --repo org/repo --json files") {
        return { files: [{ path: "src/a.ts" }, { path: "src/b.ts" }] };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const r1 = await syncPRs(store, "org/repo", "test-agent", { runner });
    expect(r1.files_ingested).toBe(1);
    expect(store.taskFiles("gh-1").sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(store.prFilesIngested("org/repo", 10)).toBe(true);
    expect(store.prFilesIngested("org/repo", 99)).toBe(false);

    calls.length = 0;
    const r2 = await syncPRs(store, "org/repo", "test-agent", { runner });
    expect(r2.files_ingested).toBe(0);
    expect(calls.some(c => c.includes("--json files"))).toBe(false);
  });

  it("marks file-less PRs ingested too (no re-fetch loop)", async () => {
    store.createTask({ id: "gh-2", title: "Issue two" });
    const calls: string[] = [];
    const runner = (cmd: string) => {
      calls.push(cmd);
      if (cmd.startsWith("pr list")) return [pr(11, "gh-2", "feat/gh-2-docs")];
      if (cmd === "pr view 11 --repo org/repo --json files") return { files: [] };
      throw new Error(`Unexpected command: ${cmd}`);
    };

    await syncPRs(store, "org/repo", "test-agent", { runner });
    expect(store.taskFiles("gh-2")).toEqual([]);
    calls.length = 0;
    await syncPRs(store, "org/repo", "test-agent", { runner });
    expect(calls.some(c => c.includes("--json files"))).toBe(false);
  });
});

describe("gh-317: observed overlap detection", () => {
  it("two open PRs touching a shared file surface both in-flight tasks", async () => {
    store.createTask({ id: "gh-1", title: "Issue one" });
    store.createTask({ id: "gh-2", title: "Issue two" });
    const runner = (cmd: string) => {
      if (cmd.startsWith("pr list")) return [pr(10, "gh-1", "feat/gh-1-a"), pr(11, "gh-2", "feat/gh-2-b")];
      if (cmd === "pr view 10 --repo org/repo --json files") {
        return { files: [{ path: "src/shared.ts" }, { path: "src/a.ts" }] };
      }
      if (cmd === "pr view 11 --repo org/repo --json files") {
        return { files: [{ path: "src/shared.ts" }, { path: "src/c.ts" }] };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };
    await syncPRs(store, "org/repo", "test-agent", { runner });

    // Not in-flight yet — no overlap reported.
    expect(store.fileOverlaps()).toEqual([]);

    store.claimTask("gh-1", "agent-A");
    store.claimTask("gh-2", "agent-B");

    expect(store.fileOverlaps()).toEqual([
      { path: "src/shared.ts", task_ids: ["gh-1", "gh-2"] },
    ]);
  });
});

describe("gh-317: claim-time convergence warning", () => {
  it("warns in the claim response and posts an artifact when files overlap", async () => {
    store.createTask({ id: "task-a", title: "A" });
    store.createTask({ id: "task-b", title: "B" });
    store.recordTaskFiles({ task_id: "task-a", pr_number: 10, repo: "org/repo", paths: ["src/shared.ts", "src/only-a.ts"] });
    store.recordTaskFiles({ task_id: "task-b", pr_number: 11, repo: "org/repo", paths: ["src/shared.ts", "src/only-b.ts"] });

    store.claimTask("task-a", "agent-A");
    const c = store.claimTask("task-b", "agent-B") as any;

    // Advisory only: the claim succeeds.
    expect(c).not.toHaveProperty("error");
    expect(c.task_id).toBe("task-b");
    expect(c.overlap_warning).toContain("src/shared.ts");
    expect(c.overlaps).toEqual([{ path: "src/shared.ts", other_task: "task-a", via: "pr_files" }]);

    const arts = store.listArtifacts("task-b") as any[];
    const warning = arts.find(a => a.title === "file-overlap warning");
    expect(warning).toBeDefined();
    expect(warning.kind).toBe("note");
    expect(warning.content).toContain("src/shared.ts");
    expect(warning.content).toContain("task-a");
  });

  it("warns when the task's ownership glob overlaps observed in-flight files", async () => {
    store.createTask({ id: "task-a", title: "A" });
    store.createTask({ id: "task-c", title: "C", ownership: { paths: ["src/owned/**"] } });
    store.recordTaskFiles({ task_id: "task-a", pr_number: 10, repo: "org/repo", paths: ["src/owned/x.ts"] });

    store.claimTask("task-a", "agent-A");
    const c = store.claimTask("task-c", "agent-C") as any;
    expect(c).not.toHaveProperty("error");
    expect(c.overlaps).toEqual([{ path: "src/owned/x.ts", other_task: "task-a", via: "ownership" }]);
  });

  it("no warning when nothing overlaps", async () => {
    store.createTask({ id: "task-a", title: "A" });
    store.createTask({ id: "task-c", title: "C" });
    store.recordTaskFiles({ task_id: "task-a", pr_number: 10, repo: "org/repo", paths: ["src/only-a.ts"] });
    store.recordTaskFiles({ task_id: "task-c", pr_number: 11, repo: "org/repo", paths: ["src/only-c.ts"] });

    store.claimTask("task-a", "agent-A");
    const c = store.claimTask("task-c", "agent-C") as any;
    expect(c).not.toHaveProperty("error");
    expect(c).not.toHaveProperty("overlap_warning");
    expect(c).not.toHaveProperty("overlaps");
    expect((store.listArtifacts("task-c") as any[]).some(a => a.title === "file-overlap warning")).toBe(false);
  });

  it("does not warn against done tasks (no longer in-flight)", async () => {
    store.createTask({ id: "task-a", title: "A" });
    store.createTask({ id: "task-b", title: "B" });
    store.recordTaskFiles({ task_id: "task-a", pr_number: 10, repo: "org/repo", paths: ["src/shared.ts"] });
    store.recordTaskFiles({ task_id: "task-b", pr_number: 11, repo: "org/repo", paths: ["src/shared.ts"] });

    store.claimTask("task-a", "agent-A");
    store.setTaskStatus("task-a", "done", "test-agent");

    const c = store.claimTask("task-b", "agent-B") as any;
    expect(c).not.toHaveProperty("error");
    expect(c).not.toHaveProperty("overlap_warning");
    expect(store.fileOverlaps()).toEqual([]);
  });
});
