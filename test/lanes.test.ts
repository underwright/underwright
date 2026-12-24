import { describe, expect, it } from "vitest";
import { inflightMap, laneAtCap, lanePolicyFrom, laneRollup } from "../src/lanes.js";
import { getDispatchPolicy } from "../src/policy.js";

describe("gh-669 lanes helpers", () => {
  it("lanePolicyFrom keeps positive integer caps and drops junk", () => {
    expect(lanePolicyFrom({ a: { max_inflight: 1 }, b: { max_inflight: 2.7 }, c: { max_inflight: 0 }, d: {}, e: "x" }))
      .toEqual({ a: { max_inflight: 1 }, b: { max_inflight: 2 } });
    expect(lanePolicyFrom(undefined)).toEqual({});
    expect(lanePolicyFrom([1])).toEqual({});
  });

  it("getDispatchPolicy exposes normalized lanes (default {})", () => {
    expect(getDispatchPolicy({ dispatch: { enabled: true } } as any).lanes).toEqual({});
    expect(getDispatchPolicy({} as any).lanes).toEqual({});
    expect(getDispatchPolicy({ dispatch: { lanes: { x: { max_inflight: 1 } } } } as any).lanes).toEqual({ x: { max_inflight: 1 } });
  });

  it("laneAtCap only gates capped clusters at/over the cap", () => {
    const lanes = { x: { max_inflight: 1 } };
    const live = inflightMap([{ cluster: "x", n: "1" }, { cluster: "y", n: 5 }]);
    expect(laneAtCap("x", lanes, live)).toBe(true);
    expect(laneAtCap("y", lanes, live)).toBe(false);  // uncapped
    expect(laneAtCap("", lanes, live)).toBe(false);   // unclustered
    expect(laneAtCap(undefined, lanes, live)).toBe(false);
    expect(laneAtCap("x", lanes, new Map())).toBe(false);
  });

  it("laneRollup counts statuses + in-flight per cluster, omitting unclustered", () => {
    const rows = [
      { id: "a", status: "done", cluster: "x" },
      { id: "b", status: "claimed", cluster: "x" },
      { id: "c", status: "open", cluster: "x" },
      { id: "d", status: "blocked", cluster: "x" },
      { id: "e", status: "in_review", cluster: "w" },
      { id: "f", status: "open", cluster: "" },
    ];
    expect(laneRollup(rows, ["b", "f"], { x: { max_inflight: 1 } })).toEqual([
      { cluster: "w", total: 1, done: 0, open: 0, claimed: 0, in_review: 1, blocked: 0, in_flight: 0, max_inflight: null },
      { cluster: "x", total: 4, done: 1, open: 1, claimed: 1, in_review: 0, blocked: 1, in_flight: 1, max_inflight: 1 },
    ]);
  });
});
