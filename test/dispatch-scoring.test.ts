import { expect, it } from "vitest";
import { rankDispatchCandidates, type DispatchTask } from "../src/node-dispatch.js";
import { DEFAULT_DISPATCH_SCORING, dispatchScoring, getDispatchPolicy } from "../src/policy.js";

// gh-175: dispatch ordering by dependency fan-out + review boost.

const NOW = Date.parse("2026-12-01T00:00:00Z");
const t = (id: string, over: Partial<DispatchTask> = {}): DispatchTask => ({
  id, title: id, type: "feature", estimate: "M", ac_ids: '["ac-1"]', spec_ref: null,
  priority: 2, updated_at: "2026-12-01 00:00:00", ...over,
});
const ids = (xs: { id: string }[]) => xs.map(x => x.id);

it("a same-priority task blocking others ranks before an older leaf", () => {
  const leaf = t("leaf", { updated_at: "2026-11-30 23:00:00" });   // older → FIFO would pick it
  const hub = t("hub");
  const edges = [1, 2, 3].map(n => ({ task_id: `d${n}`, blocker_id: "hub" }));
  const r = rankDispatchCandidates([leaf, hub], edges, DEFAULT_DISPATCH_SCORING, NOW);
  expect(ids(r)).toEqual(["hub", "leaf"]);
  expect(r[0].direct_dependents).toBe(3);
});

it("equal scores keep priority then FIFO on updated_at", () => {
  const w = { ...DEFAULT_DISPATCH_SCORING, age_per_day: 0 };
  const r = rankDispatchCandidates(
    [t("new", { updated_at: "2026-11-30 12:00:00" }), t("old", { updated_at: "2026-11-29 12:00:00" }), t("urgent", { priority: 1 })],
    [], w, NOW);
  expect(ids(r)).toEqual(["urgent", "old", "new"]);
});

it("age boost keeps leaves from starving behind fan-out", () => {
  const leaf = t("leaf", { updated_at: "2026-11-21 00:00:00" });   // 10 days old
  const hub = t("hub");
  const edges = [{ task_id: "x", blocker_id: "hub" }];
  expect(ids(rankDispatchCandidates([hub, leaf], edges, DEFAULT_DISPATCH_SCORING, NOW))).toEqual(["leaf", "hub"]);
});

it("review tasks get the configurable review boost", () => {
  const feat = t("feat", { updated_at: "2026-11-30 00:00:00" });
  const review = t("review", { type: "review" });
  expect(ids(rankDispatchCandidates([feat, review], [], DEFAULT_DISPATCH_SCORING, NOW))).toEqual(["review", "feat"]);
  const off = { ...DEFAULT_DISPATCH_SCORING, review_boost: 0 };
  expect(ids(rankDispatchCandidates([feat, review], [], off, NOW))).toEqual(["feat", "review"]);
});

it("transitive dependents count only when weighted", () => {
  // chain: a ← b ← c ← d  (a blocks b, b blocks c, ...); e blocks two leaves
  const edges = [
    { task_id: "b", blocker_id: "a" }, { task_id: "c", blocker_id: "b" }, { task_id: "d", blocker_id: "c" },
    { task_id: "x", blocker_id: "e" }, { task_id: "y", blocker_id: "e" },
  ];
  const tasks = [t("a"), t("e")];
  const w = { ...DEFAULT_DISPATCH_SCORING, age_per_day: 0 };
  expect(ids(rankDispatchCandidates(tasks, edges, w, NOW))).toEqual(["e", "a"]);
  const r = rankDispatchCandidates(tasks, edges, { ...w, transitive_dependents: 1 }, NOW);
  expect(ids(r)).toEqual(["a", "e"]);
  expect(r[0].transitive_dependents).toBe(3);
});

it("weights come from policy dispatch.scoring with defaults for missing keys", () => {
  const p = getDispatchPolicy({ dispatch: { enabled: true, scoring: { direct_dependents: 5, review_boost: "x" } } } as any);
  expect(p.scoring).toEqual({ ...DEFAULT_DISPATCH_SCORING, direct_dependents: 5 });
  expect(getDispatchPolicy({} as any).scoring).toEqual(DEFAULT_DISPATCH_SCORING);
  expect(dispatchScoring({ age_per_day: 0, priority_weight: 3 })).toMatchObject({ age_per_day: 0, priority_weight: 3 });
});
