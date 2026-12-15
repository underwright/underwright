import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { syncPRs, DUPLICATE_PR_TITLE } from "../src/github.js";

// gh-545: N open PRs racing one task get flagged, not silently accumulated.
const DB = "/tmp/uw-test-duplicate-pr.db";
let store: SqliteStore;

beforeEach(() => {
  for (const s of ["", "-wal", "-shm"]) rmSync(`${DB}${s}`, { force: true });
  process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
  store = new SqliteStore(DB);
});
afterEach(() => store.close());

const pr = (number: number, headRefName: string, state = "OPEN", body = "") => ({
  number, title: `attempt ${number}`, body, url: `https://github.com/org/repo/pull/${number}`,
  state, labels: [], headRefName,
});
const runnerFor = (prs: any[]) => (cmd: string) => {
  if (cmd.startsWith("pr list")) return prs;
  throw new Error(`Unexpected command: ${cmd}`);
};
const dupNotes = (taskId: string) =>
  (store.listArtifacts(taskId) as any[]).filter((a) => a.title === DUPLICATE_PR_TITLE);

describe("gh-545 duplicate-flagged: open PRs mapping to one task", () => {
  it("second open PR on a task emits a duplicate_pr artifact naming both PRs", async () => {
    store.createTask({ id: "gh-518", title: "evidence validation" });
    const res = await syncPRs(store, "org/repo", "sync", {
      runner: runnerFor([pr(529, "uw/gh-518"), pr(531, "feat/gh-518-retry", "OPEN")]),
    });
    expect(res.duplicates).toEqual([{ taskId: "gh-518", prs: [529, 531], flagged: true }]);
    const notes = dupNotes("gh-518");
    expect(notes).toHaveLength(1);
    expect(notes[0].kind).toBe("note");
    expect(notes[0].content).toContain("#529");
    expect(notes[0].content).toContain("#531");
    expect(notes[0].content).toContain("https://github.com/org/repo/pull/531");
  });

  it("body uw: marker and branch marker are grouped together", async () => {
    store.createTask({ id: "task-0d2cd3e5", title: "churny" });
    await syncPRs(store, "org/repo", "sync", {
      runner: runnerFor([pr(534, "uw/task-0d2cd3e5"), pr(535, "patch-1", "OPEN", "uw:task-0d2cd3e5")]),
    });
    expect(dupNotes("task-0d2cd3e5")).toHaveLength(1);
  });

  it("a single open PR on a task emits nothing", async () => {
    store.createTask({ id: "gh-600", title: "solo" });
    const res = await syncPRs(store, "org/repo", "sync", { runner: runnerFor([pr(600, "uw/gh-600")]) });
    expect(res.duplicates).toEqual([]);
    expect(dupNotes("gh-600")).toHaveLength(0);
  });

  it("closed/merged siblings do not count as duplicates", async () => {
    store.createTask({ id: "gh-601", title: "retried" });
    await syncPRs(store, "org/repo", "sync", {
      runner: runnerFor([pr(610, "uw/gh-601", "CLOSED"), pr(611, "uw/gh-601")]),
    });
    expect(dupNotes("gh-601")).toHaveLength(0);
  });

  it("is idempotent across sync cycles and re-flags when the set changes", async () => {
    store.createTask({ id: "gh-602", title: "racing" });
    const two = [pr(620, "uw/gh-602"), pr(621, "feat/gh-602-b")];
    await syncPRs(store, "org/repo", "sync", { runner: runnerFor(two) });
    const again = await syncPRs(store, "org/repo", "sync", { runner: runnerFor(two) });
    expect(again.duplicates).toEqual([{ taskId: "gh-602", prs: [620, 621], flagged: false }]);
    expect(dupNotes("gh-602")).toHaveLength(1);
    await syncPRs(store, "org/repo", "sync", { runner: runnerFor([...two, pr(622, "uw/gh-602")]) });
    const notes = dupNotes("gh-602");
    expect(notes).toHaveLength(2);
    expect(notes[1].content).toContain("open-prs: #620,#621,#622");
  });
});
