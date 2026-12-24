import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteStore } from "../src/store.js";
import { syncIssues, githubTaskId, githubPrimaryRepo, repoSlugOf } from "../src/github.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// gh-321: bare `gh-N` task ids collide when two repos sync into one board —
// the second repo's issue list reconciles (and force-closes) the first repo's
// same-numbered tasks. Non-primary repos get `gh-<repo-slug>-N` ids instead.

const cleanup: (() => void)[] = [];
let store: any;
let policyFile: string;
const savedPolicy = process.env.UNDERWRIGHT_POLICY;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-gh321-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  store = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  policyFile = join(dir, "policy.json");
  process.env.UNDERWRIGHT_POLICY = policyFile;
});
afterEach(() => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach(f => f());
});

function writePolicy(repos: string[], primary?: string) {
  writeFileSync(policyFile, JSON.stringify({ github_sync: { enabled: true, repos, ...(primary ? { primary_repo: primary } : {}) } }));
}

const A = "underwright/underwright";
const B = "alandennis1024/kraftina";
const issue = (repo: string, n: number, state = "OPEN", body = "") => ({
  number: n, title: `issue ${n}`, body, state,
  url: `https://github.com/${repo}/issues/${n}`, labels: [],
});
/** runner serving per-repo issue lists; `closed` lists close-out reconciliation. */
const runnerFor = (open: Record<string, any[]>, closed: Record<string, any[]> = {}) => (cmd: string) => {
  const repo = cmd.match(/--repo (\S+)/)![1];
  const list = cmd.includes("--state open") ? open : closed;
  return list[repo] ?? [];
};

it("namespaced ids keep two repos disjoint and repeatable syncs idempotent", async () => {
  writePolicy([A, B], A);
  const runner = runnerFor({ [A]: [issue(A, 7)], [B]: [issue(B, 7), issue(B, 9)] });
  const r1 = await syncIssues(store, A, "sync", { runner });
  const r2 = await syncIssues(store, B, "sync", { runner });
  expect(r1.imported).toBe(1);
  expect(r2.imported).toBe(2);
  expect(store.getTask("gh-7").spec_ref).toContain(`/${A}/`);
  expect(store.getTask("gh-kraftina-7").spec_ref).toContain(`/${B}/`);
  expect(store.getTask("gh-kraftina-9").spec_ref).toContain(`/${B}/`);
  // second pass imports nothing
  const again = await syncIssues(store, B, "sync", { runner });
  expect(again.imported).toBe(0);
});

it("closing issue N in repo A does not touch repo B's same-numbered task", async () => {
  writePolicy([A, B], A);
  let runner = runnerFor({ [A]: [issue(A, 4)], [B]: [issue(B, 4)] });
  await syncIssues(store, A, "sync", { runner });
  await syncIssues(store, B, "sync", { runner });
  // A closes issue 4; B's stays open
  runner = runnerFor({ [B]: [issue(B, 4)] }, { [A]: [issue(A, 4, "CLOSED")] });
  await syncIssues(store, A, "sync", { runner });
  expect(store.getTask("gh-4").status).toBe("done");
  expect(store.getTask("gh-kraftina-4").status).toBe("open");
});

it("a foreign-owned bare gh-N migrates to the namespaced id with history intact", async () => {
  writePolicy([A, B], A);
  // the corruption shape: gh-5 carries repo B's issue 5 (spec_ref is B's URL)
  await store.createTask({ id: "gh-5", title: "foreign task", spec_ref: `https://github.com/${B}/issues/5`, created_by: "test" });
  await store.postArtifact({ task_id: "gh-5", agent_id: "agent-1", kind: "handoff", title: "note", content: "old note" });
  const runner = runnerFor({ [B]: [issue(B, 5)] });
  const res = await syncIssues(store, B, "sync", { runner });
  expect(res.migrated).toEqual(["gh-kraftina-5"]);
  expect(store.getTask("gh-5")).toBeNull();
  const moved = store.getTask("gh-kraftina-5");
  expect(moved.title).toBe("foreign task");
  expect((moved.artifacts ?? []).length).toBeGreaterThan(0);
  // primary's next sync re-imports its own issue 5 under the freed id
  const rerun = await syncIssues(store, A, "sync", { runner: runnerFor({ [A]: [issue(A, 5)] }) });
  expect(rerun.imported).toBe(1);
  expect(store.getTask("gh-5").spec_ref).toContain(`/${A}/`);
});

it("same-numbered foreign occupant under a primary id re-keys to its own repo", async () => {
  writePolicy([A, B], A);
  // kraftina corruption shape (2026-12-17): B synced while misconfigured as
  // primary wrote B's issue 4 onto bare gh-4. A's sync must re-key the
  // occupant and import its own issue — never merge the two rows.
  await store.createTask({ id: "gh-4", title: "[#4] kraftina thing", spec_ref: `https://github.com/${B}/issues/4`, created_by: "test" });
  const res = await syncIssues(store, A, "sync", { runner: runnerFor({ [A]: [issue(A, 4)] }) });
  expect(res.migrated).toEqual(["gh-kraftina-4"]);
  expect(store.getTask("gh-kraftina-4").title).toBe("[#4] kraftina thing");
  expect(store.getTask("gh-kraftina-4").spec_ref).toContain(`/${B}/`);
  const fresh = store.getTask("gh-4");
  expect(fresh.spec_ref).toBe(`https://github.com/${A}/issues/4`);
  expect(res.imported).toBe(1);
});

it("occupied namespaced target records an error instead of clobbering either row", async () => {
  writePolicy([A, B], A);
  await store.createTask({ id: "gh-6", title: "foreign", spec_ref: `https://github.com/${B}/issues/6`, created_by: "t" });
  await store.createTask({ id: "gh-kraftina-6", title: "real kraftina 6", spec_ref: `https://github.com/${B}/issues/6`, created_by: "t" });
  const res = await syncIssues(store, A, "sync", { runner: runnerFor({ [A]: [issue(A, 6)] }) });
  expect(res.errors.length).toBeGreaterThan(0);
  expect(store.getTask("gh-kraftina-6").title).toBe("real kraftina 6");
  expect(store.getTask("gh-6").spec_ref).toContain(`/${B}/`);
});

it("non-github spec_ref occupant relinks to the issue URL", async () => {
  writePolicy([A], A);
  await store.createTask({ id: "gh-9", title: "foreign", spec_ref: "https://example.com/spec/9", created_by: "t" });
  await syncIssues(store, A, "sync", { runner: runnerFor({ [A]: [issue(A, 9)] }) });
  expect(store.getTask("gh-9").spec_ref).toBe(`https://github.com/${A}/issues/9`);
});

it("primary resolution: explicit policy > repos[0] > existing gh-* spec_refs > synced repo", async () => {
  writePolicy([B], B);
  const runner = runnerFor({ [A]: [issue(A, 3)] });
  // A is not the configured repo — it namespaces even though it's "first synced"
  await syncIssues(store, A, "sync", { runner });
  expect(store.getTask("gh-underwright-3")).toBeTruthy();
  expect(store.getTask("gh-3")).toBeNull();
  // with no policy at all, the synced repo claims bare ids (empty board)
  rmSync(policyFile, { force: true });
  const { store: _drop } = { store: null };
  await syncIssues(store, B, "sync", { runner: runnerFor({ [B]: [issue(B, 3)] }) });
  // B's ids are bare only if the board has no other-repo gh-* — inference saw
  // gh-underwright-3 (namespaced, ignored) and gh-3 is still free
  expect(store.getTask("gh-3").spec_ref).toContain(`/${B}/`);
});

it("renameTask reparents ledger, deps, evidence and rejects collisions", async () => {
  writePolicy([A], A);
  await store.createTask({ id: "gh-8", title: "blocker", created_by: "t" });
  await store.createTask({ id: "task-dep", title: "dependent", blocked_by: ["gh-8"], created_by: "t" });
  await store.reportEvidence({ task_id: "gh-8", agent_id: "t", kind: "test_run", command: "true", output: "ok" });
  const res = await store.renameTask("gh-8", "gh-other-8", "test");
  expect(res).toMatchObject({ id: "gh-other-8", from: "gh-8" });
  expect(store.getTask("gh-8")).toBeNull();
  expect(store.getTask("gh-other-8").title).toBe("blocker");
  const dep = store.getTask("task-dep");
  expect(dep.blocked_by ?? []).toContain("gh-other-8");
  expect((await store.renameTask("gh-other-8", "task-dep", "t")).error).toBeTruthy();
  expect((await store.renameTask("gh-999", "gh-998", "t")).error).toBeTruthy();
});

it("githubTaskId/repoSlugOf helpers", () => {
  expect(repoSlugOf("underwright/underwright")).toBe("underwright");
  expect(githubTaskId("a/b", 5, "a/b")).toBe("gh-5");
  expect(githubTaskId("a/b", 5, "x/y")).toBe("gh-b-5");
});
