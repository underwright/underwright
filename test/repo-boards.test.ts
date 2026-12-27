// underwright-pro#9: per-repo rollup read. Store scenarios run on SQLite and,
// when UNDERWRIGHT_TEST_DATABASE_URL is set, on Postgres.
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { buildRepoBoards, loadRepoBoards, parseTaskQuery, renderDashboard, repoBoardData, type RepoBoardTask } from "../src/boards.js";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const at = (min: number) => new Date(NOW + min * 60_000).toISOString();
const row = (id: string, repo: string | null, status = "open", o: Partial<RepoBoardTask> = {}): RepoBoardTask => ({
  id, title: `title ${id}`, type: "feature", priority: 2, status, updated_at: at(-60), claimed_by: null, lease_expires: null,
  blocked_artifacts: 0, spec_ref: repo ? `https://github.com/${repo}/issues/1` : null, ...o,
});
const inputs = (tasks: RepoBoardTask[], syncs: any[] = []) => ({ tasks, syncs, jobs: [], locks: [] });

describe("buildRepoBoards", () => {
  it("counts per repo without leaking tasks between repos", () => {
    const b = buildRepoBoards(inputs([
      row("a1", "acme/a"), row("a2", "acme/a", "done", { updated_at: at(-1) }), row("a3", "acme/a", "blocked"),
      row("b1", "acme/b", "in_review"), row("n1", null),
    ]), { repos: ["acme/b", "acme/a"], now: NOW });
    expect(b.repos.map(r => r.repo)).toEqual(["acme/b", "acme/a"]);
    expect(b.repos[1]).toMatchObject({ total: 3, counts: { open: 1, claimed: 0, in_review: 0, blocked: 1, done: 1 }, last_activity: at(-1) });
    expect(b.repos[0]).toMatchObject({ total: 1, counts: { in_review: 1, open: 0 } });
    expect(b.unassigned).toMatchObject({ repo: null, total: 1 });
  });

  it("lists a configured repo with zero tasks, and repos known only from tasks or syncs", () => {
    const b = buildRepoBoards(inputs([row("z", "acme/z")], [{ repo: "acme/s", action: "sync_completed", at: at(-5) }]), { repos: ["acme/empty"], now: NOW });
    expect(b.repos.map(r => [r.repo, r.configured, r.total])).toEqual([["acme/empty", true, 0], ["acme/s", false, 0], ["acme/z", false, 1]]);
    expect(b.repos[0]).toMatchObject({ last_activity: null, last_sync: null, active_claims: [] });
  });

  it("splits live and expired claims; done tasks count as neither", () => {
    const claim = (min: number) => ({ claimed_by: "claude@x", lease_expires: at(min) });
    const [r] = buildRepoBoards(inputs([
      row("live", "acme/a", "claimed", claim(5)), row("stale", "acme/a", "claimed", claim(-5)),
      row("old", "acme/a", "done", claim(-5)), row("free", "acme/a"),
    ]), { now: NOW }).repos;
    expect(r.active_claims).toEqual([{ task_id: "live", agent_id: "claude@x", lease_expires: at(5) }]);
    expect(r).toMatchObject({ stale_claims: 1, unclaimed_open: 1 });
  });

  it("matches repo names case-insensitively and reports the newest sync tick", () => {
    const b = buildRepoBoards(inputs([row("a", "Acme/A")], [
      { repo: "acme/a", action: "sync_completed", at: at(-30) }, { repo: "acme/a", action: "sync_failed", at: at(-2) },
    ]), { repos: ["acme/a"], now: NOW });
    expect(b.repos).toHaveLength(1);
    expect(b.repos[0]).toMatchObject({ repo: "acme/a", total: 1, last_sync: { at: at(-2), ok: false } });
  });
});

describe("scoped renderDashboard", () => {
  const scope = { title: "Board: acme/a", path: "/boards", params: { repo: "acme/a" }, back: { href: "/boards", label: "all boards" } };
  const render = (tasks: any[]) => renderDashboard(repoBoardData(inputs(tasks), "acme/a", NOW), { tasks: { query: parseTaskQuery(new URL("http://x/boards")) }, scope });

  it("shows only the repo's tasks and keeps the repo through the filter form", () => {
    const html = render([row("gh-a-1", "acme/a"), row("gh-b-1", "acme/b")]);
    expect(html).toContain('<a href="/task/gh-a-1">');
    expect(html).not.toContain("gh-b-1");
    expect(html).toContain('action="/boards"');
    expect(html).toContain('<input type="hidden" name="repo" value="acme/a">');
    expect(html).toContain('href="/boards?repo=acme%2Fa">clear');
    expect(html).not.toMatch(/<h2>(Nodes|Providers|Recent events)/);
  });

  it("escapes scope values, and leaves the unscoped board unchanged", () => {
    expect(renderDashboard({}, { scope: { title: "<script>x", path: "/boards" } })).not.toContain("<script>x");
    const html = renderDashboard({}, { tasks: { query: parseTaskQuery(new URL("http://x/board")) } });
    expect(html).toContain('action="/board"');
    expect(html).toMatch(/<h2>Nodes/);
  });
});

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });
const pgUrl = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
const backends: [string, () => Promise<any>][] = [["sqlite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-pro9-"));
  const store = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  return store;
}]];
if (pgUrl) backends.push(["postgres", async () => { const s = await PgStore.connect(pgUrl); cleanup.push(() => s.close()); return s; }]);

describe.each(backends)("%s repoBoardInputs", (_name, open) => {
  it("rolls up live claims, dependency-blocked tasks, jobs, locks and sync ticks like board()", async () => {
    const store = await open();
    const id = randomUUID().slice(0, 8); // the Postgres database is shared
    const repo = `acme/r-${id}`;
    const mk = (n: string, blocked_by?: string[]) => store.createTask({
      id: `${n}-${id}`, title: n, ac_ids: ["ac"], estimate: "S", created_by: "t", spec_ref: `https://github.com/${repo}/issues/1`, ...(blocked_by ? { blocked_by } : {}),
    });
    await mk("head"); await mk("tail", [`head-${id}`]); await mk("free");
    const claim = await store.claimTask(`head-${id}`, "claude@x");
    expect(claim.error).toBeUndefined();
    await store.log("github_sync", repo, "sync_completed", "github-sync", {});
    const { inputs: got, boards } = await loadRepoBoards(store, { policy: { dod: {}, github_sync: { enabled: true, repos: [repo] } } as any });
    const r = boards.repos.find(x => x.repo === repo)!;
    expect(r).toMatchObject({ configured: true, total: 3, counts: { open: 1, claimed: 1, blocked: 1 }, unclaimed_open: 1, stale_claims: 0, last_sync: { ok: true } });
    expect(r.active_claims).toMatchObject([{ task_id: `head-${id}`, agent_id: "claude@x" }]);
    expect(Date.now() - Date.parse(r.last_activity!)).toBeLessThan(120_000);
    const board = new Map((await store.board()).tasks.map((t: any) => [t.id, t.status]));
    for (const t of repoBoardData(got, repo).tasks) expect(t.status).toBe(board.get(t.id));
  });
});
