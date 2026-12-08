import { describe, expect, it } from "vitest";
import { citesBlocker, escalationOpen, eventData, isDecisionBlocker, sweepSlice } from "../src/unblock.js";

describe("gh-125 unblock decisions", () => {
  it("matches blocker ids as whole tokens only", () => {
    expect(citesBlocker("waiting on gh-1 to land", ["gh-1"])).toBe(true);
    expect(citesBlocker("gh-1", ["gh-1"])).toBe(true);
    expect(citesBlocker("waiting on gh-12", ["gh-1"])).toBe(false);
    expect(citesBlocker("see task-ab.c", ["task-ab"])).toBe(true);
    expect(citesBlocker(null, ["gh-1"])).toBe(false);
    expect(citesBlocker("anything", [])).toBe(false);
  });

  it("treats groom/triage tasks as decision blockers", () => {
    expect(isDecisionBlocker({ id: "groom-gh-5" })).toBe(true);
    expect(isDecisionBlocker({ id: "t1", type: "triage" })).toBe(true);
    expect(isDecisionBlocker({ id: "t1", type: "bug" })).toBe(false);
  });

  it("keeps an escalation open until a resolving event or a decision blocker completes", () => {
    const base = { taskId: "t", artifactContent: "needs a human", blockers: [{ id: "dep", type: "bug" }, { id: "g", type: "groom" }] };
    expect(escalationOpen({ ...base, laterEvents: [] })).toBe(true);
    expect(escalationOpen({ ...base, laterEvents: [{ entity_id: "t", action: "released" }, { entity_id: "dep", action: "completed" }] })).toBe(true);
    expect(escalationOpen({ ...base, laterEvents: [{ entity_id: "g", action: "completed" }] })).toBe(false);
    expect(escalationOpen({ ...base, laterEvents: [{ entity_id: "t", action: "claimed" }] })).toBe(false);
    expect(escalationOpen({ ...base, laterEvents: [{ entity_id: "t", action: "escalation_resolved" }] })).toBe(false);
    expect(escalationOpen({ ...base, artifactContent: "waiting on dep", laterEvents: [] })).toBe(false);
  });

  it("parses event data from text or objects and slices the sweep", () => {
    expect(eventData('{"artifact_id":"a"}')).toEqual({ artifact_id: "a" });
    expect(eventData({ artifact_id: "a" })).toEqual({ artifact_id: "a" });
    expect(eventData("not json")).toEqual({});
    const rows = Array.from({ length: 80 }, (_, i) => i);
    const slice = sweepSlice(rows);
    expect(slice).toHaveLength(50);
    expect(new Set(slice).size).toBe(50);
    expect(rows).toHaveLength(80);
  });
});
