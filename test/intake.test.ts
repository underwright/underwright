import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { SqliteStore } from "../src/store.js";
import type { IntakeTaskRow } from "../src/istore.js";
import {
  buildIntakeDigest,
  fossilizedLane,
  intakeDigest,
  unsyncedLane,
  untriagedLane,
} from "../src/intake.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

const row = (over: Partial<IntakeTaskRow> & { id: string }): IntakeTaskRow => ({
  title: over.id,
  status: "open",
  estimate: "M",
  ac_ids: '["a"]',
  spec_ref: null,
  updated_at: hoursAgo(1),
  claimed_by: null,
  lease_expires: null,
  evidence_count: 0,
  ...over,
});

describe("untriaged lane", () => {
  it("flags open tasks missing estimate and/or ac_ids, ignores triaged and non-open tasks", () => {
    const lane = untriagedLane([
      row({ id: "ok" }),
      row({ id: "no-est", estimate: "" }),
      row({ id: "no-ac", ac_ids: "[]" }),
      row({ id: "neither", estimate: "", ac_ids: "[]" }),
      row({ id: "array-ac", ac_ids: ["x"] }),
      row({ id: "bad-json", ac_ids: "not json" }),
      row({ id: "claimed-untriaged", status: "claimed", estimate: "" }),
      row({ id: "done-untriaged", status: "done", ac_ids: "[]" }),
    ]);
    expect(lane).toEqual([
      { id: "no-est", title: "no-est", missing: ["estimate"] },
      { id: "no-ac", title: "no-ac", missing: ["ac_ids"] },
      { id: "neither", title: "neither", missing: ["estimate", "ac_ids"] },
      { id: "bad-json", title: "bad-json", missing: ["ac_ids"] },
    ]);
  });
});

describe("fossilized lane", () => {
  const tasks = [
    row({ id: "fossil-review", status: "in_review", updated_at: hoursAgo(48) }),
    row({ id: "fossil-blocked", status: "blocked", updated_at: "2026-11-28 10:00:00" }), // SQLite format, 26h
    row({ id: "fossil-expired-claim", status: "claimed", updated_at: hoursAgo(30), claimed_by: "a@x", lease_expires: hoursAgo(29) }),
    row({ id: "fossil-pg-date", status: "in_review", updated_at: new Date(NOW - 72 * 3_600_000) }),
    row({ id: "live-claim", status: "claimed", updated_at: hoursAgo(30), claimed_by: "a@x", lease_expires: hoursAgo(-1) }),
    row({ id: "has-evidence", status: "in_review", updated_at: hoursAgo(48), evidence_count: 2 }),
    row({ id: "recent", status: "in_review", updated_at: hoursAgo(3) }),
    row({ id: "open-old", status: "open", updated_at: hoursAgo(100) }),
    row({ id: "done-old", status: "done", updated_at: hoursAgo(100) }),
  ];

  it("requires non-open/non-done status + no evidence + no live claim + idle > N hours", () => {
    const lane = fossilizedLane(tasks, 24, NOW);
    expect(lane.map((t) => t.id)).toEqual(["fossil-pg-date", "fossil-review", "fossil-expired-claim", "fossil-blocked"]);
    expect(lane[0]).toMatchObject({ status: "in_review", idle_hours: 72 });
    expect(lane.find((t) => t.id === "fossil-blocked")).toMatchObject({ updated_at: "2026-11-28T10:00:00.000Z", idle_hours: 26 });
  });

  it("honours the stale_hours threshold", () => {
    expect(fossilizedLane(tasks, 2, NOW).map((t) => t.id)).toContain("recent");
    expect(fossilizedLane(tasks, 50, NOW).map((t) => t.id)).toEqual(["fossil-pg-date"]);
  });
});

describe("unsynced lane", () => {
  it("reports open issues with no task by gh-<n> id, spec_ref url, or uw: marker", () => {
    const tasks = [
      row({ id: "gh-1" }),
      row({ id: "task-abc", spec_ref: "https://github.com/o/r/issues/2" }),
      row({ id: "task-def" }),
    ];
    const issues = [
      { number: 1, title: "synced by id", url: "https://github.com/o/r/issues/1" },
      { number: 2, title: "synced by spec_ref", url: "https://github.com/o/r/issues/2" },
      { number: 3, title: "synced by marker", url: "https://github.com/o/r/issues/3", body: "tracks uw:task-def" },
      { number: 5, title: "dangling marker", url: "https://github.com/o/r/issues/5", body: "uw:task-gone" },
      { number: 4, title: "never synced", url: "https://github.com/o/r/issues/4", body: "" },
    ];
    expect(unsyncedLane(tasks, issues)).toEqual([
      { number: 4, title: "never synced", url: "https://github.com/o/r/issues/4" },
      { number: 5, title: "dangling marker", url: "https://github.com/o/r/issues/5" },
    ]);
  });
});

describe("buildIntakeDigest", () => {
  it("reports all three lanes with counts and ids in one result", () => {
    const d = buildIntakeDigest({
      tasks: [row({ id: "u1", estimate: "" }), row({ id: "f1", status: "in_review", updated_at: hoursAgo(40) })],
      issues: [{ number: 9, title: "new", url: "https://github.com/o/r/issues/9" }],
      repo: "o/r",
      nowMs: NOW,
    });
    expect(d.counts).toEqual({ unsynced: 1, untriaged: 1, fossilized: 1 });
    expect(d.stale_hours).toBe(24);
    expect(d.summary).toContain("Unsynced issues in o/r (1): #9");
    expect(d.summary).toContain("Untriaged tasks (1): u1 [no estimate]");
    expect(d.summary).toContain("Fossilized tasks >24h (1): f1 [in_review 40h]");
  });

  it("marks the unsynced lane unchecked when no repo/issues were supplied", () => {
    const d = buildIntakeDigest({ tasks: [], nowMs: NOW });
    expect(d.unsynced.checked).toBe(false);
    expect(d.counts.unsynced).toBeNull();
    expect(d.summary).toContain("not checked");
  });
});

describe("intake digest against SqliteStore", () => {
  let dir: string;
  let dbPath: string;
  let oldPolicy: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "uw-intake-"));
    dbPath = join(dir, "store.db");
    oldPolicy = process.env.UNDERWRIGHT_POLICY;
    process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");
  });
  afterEach(() => {
    if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
    else process.env.UNDERWRIGHT_POLICY = oldPolicy;
    rmSync(dir, { recursive: true, force: true });
  });

  function seed() {
    const store = new SqliteStore(dbPath);
    const triaged = store.createTask({ id: "gh-10", title: "triaged", ac_ids: ["a"], estimate: "S", spec_ref: "https://github.com/o/r/issues/10" });
    const untriaged = store.createTask({ id: "gh-11", title: "untriaged", spec_ref: "https://github.com/o/r/issues/11" });
    const fossil = store.createTask({ title: "fossil", ac_ids: ["a"], estimate: "S" });
    const evidenced = store.createTask({ title: "evidenced", ac_ids: ["a"], estimate: "S" });
    const live = store.createTask({ title: "live", ac_ids: ["a"], estimate: "S" });
    // Fossils are legacy rows from before the delivery gate; create that state directly.
    store.db.prepare("UPDATE tasks SET status='in_review' WHERE id=?").run(fossil.id);
    store.reportEvidence({ task_id: evidenced.id, agent_id: "t", kind: "test_run", exit_code: 0, output: "ok", ac_ids: ["a"] });
    store.setTaskStatus(evidenced.id, "in_review", "t");
    store.claimTask(live.id, "agent@x", 3600);
    store.close();
    // Backdate every task so only the live claim / evidence keeps rows out of the fossil lane.
    const raw = new Database(dbPath);
    raw.prepare("UPDATE tasks SET updated_at=datetime('now','-3 days')").run();
    raw.close();
    return { triaged, untriaged, fossil, evidenced, live };
  }

  it("intakeTasks + intakeDigest classify real store rows", async () => {
    const ids = seed();
    const store = new SqliteStore(dbPath);
    try {
      const d = await intakeDigest(store, {
        repo: "o/r",
        listIssues: () => [
          { number: 10, title: "triaged", url: "https://github.com/o/r/issues/10" },
          { number: 12, title: "fresh", url: "https://github.com/o/r/issues/12" },
        ],
      });
      expect(d.unsynced.issues.map((i) => i.number)).toEqual([12]);
      // gh-10 is form-complete but its repo is not in dispatch.workspaces (DEFAULT_POLICY).
      expect(d.untriaged.map((t) => t.id)).toEqual([ids.triaged.id, ids.untriaged.id]);
      expect(d.untriaged[0].missing).toEqual(["workspace_unmapped"]);
      expect(d.untriaged[1].missing).toEqual(["estimate", "ac_ids", "workspace_unmapped"]);
      expect(d.summary).toContain("workspace_unmapped");
      expect(d.fossilized.map((t) => t.id)).toEqual([ids.fossil.id]);
    } finally {
      store.close();
    }
  });

  it("CLI `underwright digest --intake` prints the report as JSON and text", () => {
    const ids = seed();
    const env = { ...process.env, DATABASE_URL: "", UNDERWRIGHT_DB: dbPath, UNDERWRIGHT_POLICY: join(dir, "no-policy.json") };
    const json = JSON.parse(execFileSync(process.execPath, [join(root, "dist/cli.js"), "digest", "--intake", "--stale-hours", "48"], { cwd: root, env, encoding: "utf8" }));
    expect(json.stale_hours).toBe(48);
    expect(json.counts).toEqual({ unsynced: null, untriaged: 2, fossilized: 1 });
    expect(json.fossilized[0].id).toBe(ids.fossil.id);
    const text = execFileSync(process.execPath, [join(root, "dist/cli.js"), "digest", "--intake", "--text"], { cwd: root, env, encoding: "utf8" });
    expect(text).toContain("Intake digest");
    expect(text).toContain(ids.untriaged.id);
    expect(text).toContain(ids.fossil.id);
  });
});
