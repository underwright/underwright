import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { deliveryGap, hasDeliveryProof, requiresDelivery } from "../src/delivery.js";

// gh-167: done closes the GitHub issue, so it requires proof of delivery.
const DB = "/tmp/uw-test-delivery-gate.db";
const ISSUE = "https://github.com/underwright/underwright/issues/164";
let store: SqliteStore;

beforeEach(() => {
  for (const s of ["", "-wal", "-shm"]) rmSync(`${DB}${s}`, { force: true });
  process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
  store = new SqliteStore(DB);
});
afterEach(() => store.close());

const issueTask = (over: Record<string, unknown> = {}) =>
  store.createTask({ id: "gh-164", title: "issue work", type: "bug", ac_ids: ["ac1"], spec_ref: ISSUE, ...over } as any) as any;
const evidence = (id: string, output: string, command = "npm test") =>
  store.reportEvidence({ task_id: id, agent_id: "claude@yoga", kind: "test_run", ac_ids: ["ac1"], command, output, exit_code: 0 } as any);

describe("delivery predicates", () => {
  it("accepts PR URLs and git push output, rejects pr=none and local-only output", () => {
    expect(hasDeliveryProof([{ output: "UW-RESULT branch=uw/gh-1 head=abc pr=https://github.com/o/r/pull/12 tests=ok" }])).toBe(true);
    expect(hasDeliveryProof([{ output: " * [new branch]      uw/gh-164 -> uw/gh-164" }])).toBe(true);
    expect(hasDeliveryProof([{ output: "   2a33d63..8e30e0c  uw/gh-164 -> uw/gh-164" }])).toBe(true);
    expect(hasDeliveryProof([{ output: "UW-RESULT branch=uw/gh-164 head=8e30e0c pr=none tests=666 passed" }])).toBe(false);
    expect(hasDeliveryProof([{ output: "fatal: could not read Username for 'https://github.com'" }])).toBe(false);
    expect(hasDeliveryProof([{ output: "see https://github.com/o/r/issues/12" }])).toBe(false);
  });

  it("scopes to issue-backed code tasks; policy can narrow or disable", () => {
    expect(requiresDelivery({ type: "bug", spec_ref: ISSUE })).toBe(true);
    expect(requiresDelivery({ type: null, spec_ref: ISSUE })).toBe(true);
    expect(requiresDelivery({ type: "review", spec_ref: ISSUE })).toBe(false);
    expect(requiresDelivery({ type: "bug", spec_ref: "https://github.com/o/r/pull/4" })).toBe(false);
    expect(requiresDelivery({ type: "bug", spec_ref: null })).toBe(false);
    expect(requiresDelivery({ type: "bug", spec_ref: ISSUE }, { enabled: false })).toBe(false);
    expect(requiresDelivery({ type: "bug", spec_ref: ISSUE }, { types: ["feature"] })).toBe(false);
    expect(deliveryGap({ id: "x", type: "bug", spec_ref: ISSUE }, [])).toMatch(/kind=blocked/);
  });
});

describe("completeTask delivery gate (gh-167)", () => {
  it("refuses done for unpushed work even under warn enforcement, and audits the refusal", () => {
    const t = issueTask();
    store.claimTask(t.id, "claude@yoga");
    evidence(t.id, "Tests 666 passed\nremote: Permission denied\nUW-RESULT branch=uw/gh-164 head=8e30e0c pr=none");
    const res = store.completeTask(t.id, "claude@yoga") as any;
    expect(res.error).toMatch(/^undelivered: task gh-164/);
    expect((store.getTask(t.id) as any).status).toBe("claimed");
    const ev = store.db.prepare("SELECT action FROM events WHERE entity_id=? AND action='completion_refused'").all(t.id);
    expect(ev.length).toBe(1);
  });

  it("allows done once evidence carries the PR URL", () => {
    const t = issueTask();
    store.claimTask(t.id, "claude@yoga");
    evidence(t.id, "Tests 666 passed");
    expect((store.completeTask(t.id, "claude@yoga") as any).error).toMatch(/undelivered/);
    evidence(t.id, "https://github.com/underwright/underwright/pull/170", "gh pr create");
    expect(store.completeTask(t.id, "claude@yoga")).toMatchObject({ completed: t.id });
    expect((store.getTask(t.id) as any).status).toBe("done");
  });

  it("does not gate non-issue tasks or exempt types", () => {
    const local = store.createTask({ title: "board bookkeeping", type: "bug", ac_ids: ["ac1"] } as any) as any;
    evidence(local.id, "ok");
    expect(store.completeTask(local.id, "claude@yoga")).toMatchObject({ completed: local.id });
    const review = issueTask({ id: "gh-165", type: "review" });
    evidence(review.id, "ok");
    expect(store.completeTask(review.id, "claude@yoga")).toMatchObject({ completed: review.id });
  });

  it("policy delivery.enabled=false turns the gate off", () => {
    writeFileSync("/tmp/uw-delivery-off.json", JSON.stringify({ dod: {}, delivery: { enabled: false } }));
    process.env.UNDERWRIGHT_POLICY = "/tmp/uw-delivery-off.json";
    const t = issueTask();
    evidence(t.id, "Tests passed");
    expect(store.completeTask(t.id, "claude@yoga")).toMatchObject({ completed: t.id });
  });
});
