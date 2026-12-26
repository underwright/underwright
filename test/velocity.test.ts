import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { computeVelocity, weekKey, percentile, formatVelocityReport } from "../src/velocity.js";
import { renderVelocityPanel, parseVelocityWeeks } from "../src/dashboard.js";

const DAY = 86400000;
const NOW = Date.parse("2026-12-24T12:00:00Z"); // Thursday
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

describe("computeVelocity (gh-754)", () => {
  const tasks = [
    { id: "a", estimate: "S", status: "done", created_at: at(10) },
    { id: "b", estimate: "", status: "done", created_at: at(4) },
    { id: "c", estimate: "L", status: "done", created_at: at(3) },
    { id: "d", estimate: "M", status: "open", created_at: at(1) },
  ];
  const transitions = [
    { id: "a", action: "status:done", actor: "claude@x", created_at: at(8) },
    { id: "b", action: "status:done", actor: "claude@x", created_at: at(2) },
    { id: "c", action: "status:done", actor: "github-sync", created_at: at(1) },
    { id: "c", action: "status:claimed", actor: "claude@x", created_at: at(2) },
    { id: "a", action: "status:done", actor: "claude@x", created_at: at(200) }, // outside window
  ];

  it("splits lanes, counts unestimated, and computes cycle percentiles", () => {
    const r = computeVelocity({ transitions, tasks }, { weeks: 12, now: NOW });
    expect(r.totals).toMatchObject({ done: 3, points: 11, agentDone: 2, agentPoints: 3, systemDone: 1, systemPoints: 8, unestimated: 1, estimatedPoints: 10 });
    expect(r.weeks.map(w => w.week)).toEqual(["2026-12-14", "2026-12-21"]);
    expect(r.cycle).toMatchObject({ n: 3, p50: 2, p90: 2 }); // samples [2,2,2]
    expect(r.rolling.weeks).toBe(2);
    expect(r.rolling.points).toBeCloseTo(5.5);
    expect(r.board).toMatchObject({ tasks: 4, estimated: 3, coveragePct: 75, unfinished: 1 });
  });

  it("returns explicit zeros on no data", () => {
    const r = computeVelocity({ transitions: [], tasks: [] }, { now: NOW });
    expect(r.weeks).toEqual([]);
    expect(r.totals.done).toBe(0);
    expect(r.cycle).toMatchObject({ n: 0, p50: 0, p90: 0 });
    expect(formatVelocityReport(r)).toContain("(0 active weeks)");
  });

  it("normalizes legacy sqlite timestamps", () => {
    const r = computeVelocity({ transitions: [{ id: "a", action: "status:done", actor: "x", created_at: "2026-12-22 10:00:00" }], tasks: [{ id: "a", estimate: "M", created_at: "2026-12-21 10:00:00" }] }, { now: NOW });
    expect(r.totals.points).toBe(5);
    expect(r.cycle.p50).toBe(1);
  });

  it("weekKey is ISO Monday UTC and percentile is nearest-rank", () => {
    expect(weekKey("2026-12-27T23:00:00Z")).toBe("2026-12-21");
    expect(weekKey("2026-12-21T00:00:00Z")).toBe("2026-12-21");
    expect(percentile([1, 2, 4, 6, 10], 0.5)).toBe(4);
    expect(percentile([1, 2, 4, 6, 10], 0.9)).toBe(10);
  });
});

describe("velocity panel rendering", () => {
  it("renders explicit empty and unavailable states", () => {
    const empty = renderVelocityPanel(computeVelocity({ transitions: [], tasks: [] }, { now: NOW }));
    expect(empty).toContain('data-velocity-state="empty"');
    expect(empty).toContain("no completions in the last 12 weeks");
    expect(renderVelocityPanel({ error: "x<y" })).toContain("velocity unavailable: x&lt;y");
  });

  it("clamps the velocity_weeks query param", () => {
    expect(parseVelocityWeeks(new URL("http://x/board"))).toBe(12);
    expect(parseVelocityWeeks(new URL("http://x/board?velocity_weeks=4"))).toBe(4);
    expect(parseVelocityWeeks(new URL("http://x/board?velocity_weeks=999"))).toBe(104);
    expect(parseVelocityWeeks(new URL("http://x/board?velocity_weeks=abc"))).toBe(12);
  });
});

describe("velocityInputs on both backends", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "uw-vel-")); process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json"; });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("SqliteStore returns task status transitions and task metadata", () => {
    const store = new SqliteStore(join(dir, "s.db"));
    const t = store.createTask({ title: "v", type: "feature", created_by: "test" });
    store.setTaskStatus(t.id, "done", "claude@x");
    const inputs = store.velocityInputs(new Date(Date.now() - 7 * DAY).toISOString());
    expect(inputs.transitions.some(e => e.id === t.id && e.action === "status:done" && e.actor === "claude@x")).toBe(true);
    expect(inputs.transitions.every(e => e.action.startsWith("status:"))).toBe(true);
    expect(inputs.tasks.find(x => x.id === t.id)).toMatchObject({ status: "done" });
    const r = computeVelocity(inputs);
    expect(r.totals.done).toBeGreaterThanOrEqual(1);
  });

  it("PgStore queries events/tasks with the window bound", async () => {
    const texts: string[] = [];
    const vals: unknown[][] = [];
    const sql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      texts.push(text); vals.push(values);
      if (text.includes("FROM events")) return Promise.resolve([{ id: "a", action: "status:done", actor: "x", created_at: new Date(NOW - DAY) }]);
      if (text.includes("FROM tasks")) return Promise.resolve([{ id: "a", estimate: "S", status: "done", created_at: new Date(NOW - 2 * DAY) }]);
      return Promise.resolve([]);
    };
    sql.unsafe = () => Promise.resolve([]);
    sql.json = (v: unknown) => v;
    const store = new (PgStore as any)(sql);
    const since = new Date(NOW - 84 * DAY).toISOString();
    const inputs = await store.velocityInputs(since);
    expect(texts.some(t => t.includes("entity_type='task'") && t.includes("LIKE 'status:%'"))).toBe(true);
    expect(vals.flat()).toContain(since);
    const r = computeVelocity(inputs, { now: NOW });
    expect(r.totals).toMatchObject({ done: 1, points: 2 });
    expect(r.cycle.p50).toBe(1);
  });
});
