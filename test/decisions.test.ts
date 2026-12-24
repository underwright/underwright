import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-decisions-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  return store;
}

function mkTask(store: SqliteStore, id: string, title = id) {
  return store.createTask({ id, title, description: "d", spec_ref: `https://github.com/underwright/underwright/issues/${id.replace(/\D/g, "") || "1"}`, ac_ids: ["ac1"], created_by: "tester" } as any);
}

describe("decisions (ADR-0017)", () => {
  it("ask_decision creates pending record; list_pending_decisions returns across tasks; record_decision resolves with audit + mirror payload", async () => {
    const store = fixture();
    mkTask(store, "gh-1", "one");
    mkTask(store, "gh-2", "two");

    const asked = await store.askDecision({
      task_id: "gh-1",
      question: "Merge order?",
      options: [
        { id: "a", label: "PR A first" },
        { id: "b", label: "PR B first", recommended: true },
      ],
      recommended: "b",
      gate: "decision_gate",
      created_by: "agent-a",
    } as any);
    expect(asked.error).toBeUndefined();
    expect(asked.status).toBe("pending");
    expect(asked.task_id).toBe("gh-1");
    expect(asked.options.map((o: any) => o.id)).toEqual(["a", "b"]);

    const asked2 = await store.askDecision({
      task_id: "gh-2",
      question: "Scope?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      created_by: "agent-a",
    } as any);
    expect(asked2.status).toBe("pending");

    const pendingAll = await store.listPendingDecisions();
    expect(pendingAll.map((d: any) => d.id).sort()).toEqual([asked.id, asked2.id].sort());

    const pendingOne = await store.listPendingDecisions("gh-1");
    expect(pendingOne).toHaveLength(1);
    expect(pendingOne[0].id).toBe(asked.id);

    const recorded = await store.recordDecision({
      decision_id: asked.id,
      chosen_option: "b",
      decider: "alan",
      recorded_by: "human",
    } as any);
    expect(recorded.error).toBeUndefined();
    expect(recorded.status).toBe("decided");
    expect(recorded.chosen_option).toBe("b");
    expect(recorded.decider).toBe("alan");
    expect(recorded.mirror.decision_id).toBe(asked.id);
    expect(recorded.mirror.chosen_option).toBe("b");
    expect(recorded.mirror.decider).toBe("alan");

    const pendingAfter = await store.listPendingDecisions("gh-1");
    expect(pendingAfter).toHaveLength(0);

    const audit = await store.auditLog(50);
    const actions = audit.filter((e: any) => e.entity_type === "decision" && e.entity_id === asked.id).map((e: any) => e.action);
    expect(actions).toContain("asked");
    expect(actions).toContain("decided");
  });

  it("refuses unknown option and expired non-default choice; record is unchanged", async () => {
    const store = fixture();
    mkTask(store, "gh-10", "t");

    const expired = await store.askDecision({
      task_id: "gh-10",
      question: "Pick",
      options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }],
      default_option: "x",
      expires_at: "2000-01-01T00:00:00.000Z",
      created_by: "agent-a",
    } as any);

    const badOption = await store.recordDecision({ decision_id: expired.id, chosen_option: "nope", decider: "alan", recorded_by: "human" } as any);
    expect(badOption.error).toMatch(/unknown option/i);
    expect((await store.getDecision(expired.id) as any).status).toBe("pending");

    const badExpired = await store.recordDecision({ decision_id: expired.id, chosen_option: "y", decider: "alan", recorded_by: "human" } as any);
    expect(badExpired.error).toMatch(/expired/i);
    expect(badExpired.error).toMatch(/default/i);
    expect((await store.getDecision(expired.id) as any).status).toBe("pending");
    expect((await store.getDecision(expired.id) as any).chosen_option).toBeNull();
  });

  it("gates a lifecycle transition until decided; expired default applies on expiry (never silent proceed)", async () => {
    const store = fixture();
    mkTask(store, "gh-20", "gated");
    await store.askDecision({
      task_id: "gh-20",
      question: "Allow?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      gate: "decision_gate",
      created_by: "agent-a",
    } as any);

    const blocked = await store.setTaskStatus("gh-20", "blocked", "agent-a") as any;
    expect(blocked.error).toMatch(/decision gate blocks/i);

    // record decision, then transition succeeds
    const pending = (await store.listPendingDecisions("gh-20"))[0] as any;
    const rec = await store.recordDecision({ decision_id: pending.id, chosen_option: "yes", decider: "alan", recorded_by: "human" } as any);
    expect(rec.error).toBeUndefined();
    const ok = await store.setTaskStatus("gh-20", "blocked", "agent-a") as any;
    expect(ok.error).toBeUndefined();
    expect(ok.status).toBe("blocked");

    // expired default is applied by the gate (not silent proceed)
    mkTask(store, "gh-21", "gated-expired");
    const exp = await store.askDecision({
      task_id: "gh-21",
      question: "Proceed?",
      options: [{ id: "proceed", label: "Proceed" }, { id: "stop", label: "Stop" }],
      default_option: "proceed",
      expires_at: "2000-01-01T00:00:00.000Z",
      gate: "decision_gate",
      created_by: "agent-a",
    } as any);
    const ok2 = await store.setTaskStatus("gh-21", "blocked", "agent-a") as any;
    expect(ok2.error).toBeUndefined();
    expect(ok2.status).toBe("blocked");
    const resolved = await store.getDecision(exp.id) as any;
    expect(resolved.status).toBe("decided");
    expect(resolved.chosen_option).toBe("proceed");
    expect(resolved.recorded_by).toBe("agent");
    expect(resolved.recorded_source).toContain("default");
  });

  it("distinguishes agent-recorded decisions and links supersession (append-only)", async () => {
    const store = fixture();
    mkTask(store, "gh-30", "t");
    const first = await store.askDecision({
      task_id: "gh-30",
      question: "Direction?",
      options: [{ id: "A", label: "A" }, { id: "B", label: "B" }],
      created_by: "agent-a",
    } as any);
    const rec = await store.recordDecision({
      decision_id: first.id,
      chosen_option: "A",
      decider: "alan",
      recorded_by: "agent",
      source: "chat, 2026-12-23",
    } as any);
    expect(rec.error).toBeUndefined();
    expect(rec.recorded_by).toBe("agent");
    expect(rec.recorded_source).toBe("chat, 2026-12-23");

    const second = await store.askDecision({
      task_id: "gh-30",
      question: "Direction (revised)?",
      options: [{ id: "A", label: "A" }, { id: "B", label: "B" }],
      supersedes: first.id,
      created_by: "agent-a",
    } as any);
    expect(second.error).toBeUndefined();
    expect(second.supersedes).toBe(first.id);

    const all = await store.listDecisions("gh-30") as any[];
    expect(all).toHaveLength(2);
    // history is append-only: first record still exists, unchanged decision
    const firstAfter = all.find((d: any) => d.id === first.id);
    expect(firstAfter.status).toBe("decided");
    expect(firstAfter.chosen_option).toBe("A");
  });

  it("requires explicit provenance and enforces an expected decider", async () => {
    const store = fixture();
    mkTask(store, "gh-40", "provenance");
    const asked = await store.askDecision({
      task_id: "gh-40",
      question: "Who may decide?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      decider: "alan",
      created_by: "agent-a",
    } as any);
    expect(asked.expected_decider).toBe("alan");

    const missing = await store.recordDecision({ decision_id: asked.id, chosen_option: "yes", decider: "alan" } as any);
    expect(missing.error).toMatch(/recorded_by is required/i);

    const wrong = await store.recordDecision({ decision_id: asked.id, chosen_option: "yes", decider: "agent-a", recorded_by: "agent", source: "test" } as any);
    expect(wrong.error).toMatch(/assigned to decider alan/i);

    const agentNoSource = await store.recordDecision({ decision_id: asked.id, chosen_option: "yes", decider: "alan", recorded_by: "agent" } as any);
    expect(agentNoSource.error).toMatch(/source is required/i);

    const right = await store.recordDecision({ decision_id: asked.id, chosen_option: "yes", decider: "alan", recorded_by: "human" } as any);
    expect(right.error).toBeUndefined();
    expect(right.status).toBe("decided");

    const second = await store.recordDecision({ decision_id: asked.id, chosen_option: "yes", decider: "alan", recorded_by: "human" } as any);
    expect(second.error).toMatch(/already decided/i);
  });

  it("expired no-default gates stay blocked and require supersession to revise", async () => {
    const store = fixture();
    mkTask(store, "gh-50", "expired-no-default");
    const original = await store.askDecision({
      task_id: "gh-50",
      question: "Expired without default?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      expires_at: "2000-01-01T00:00:00.000Z",
      gate: "decision_gate",
      created_by: "agent-a",
    } as any);

    const blocked = await store.setTaskStatus("gh-50", "blocked", "agent-a") as any;
    expect(blocked.error).toMatch(/expired without default/i);
    expect((await store.getDecision(original.id) as any).status).toBe("expired");

    const blockedAgain = await store.setTaskStatus("gh-50", "blocked", "agent-a") as any;
    expect(blockedAgain.error).toMatch(/expired without default/i);

    const revised = await store.askDecision({
      task_id: "gh-50",
      question: "Expired without default — revised?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      supersedes: original.id,
      gate: "decision_gate",
      created_by: "agent-a",
    } as any);
    const rec = await store.recordDecision({ decision_id: revised.id, chosen_option: "yes", decider: "alan", recorded_by: "human" } as any);
    expect(rec.error).toBeUndefined();
    const transitioned = await store.setTaskStatus("gh-50", "blocked", "agent-a") as any;
    expect(transitioned.error).toBeUndefined();
    expect(transitioned.status).toBe("blocked");
  });

  it("supersession cannot weaken named-decider or expiry-default protections", async () => {
    const store = fixture();
    mkTask(store, "gh-80", "protected-supersession");
    const original = await store.askDecision({
      task_id: "gh-80",
      question: "Protected direction?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      gate: "decision_gate",
      decider: "alan",
      created_by: "agent-a",
    } as any);
    expect(original.error).toBeUndefined();

    const wrongDecider = await store.askDecision({
      task_id: "gh-80",
      question: "Replacement with a different decider?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      supersedes: original.id,
      decider: "agent-a",
      created_by: "agent-a",
    } as any);
    expect(wrongDecider.error).toMatch(/must retain expected decider alan/i);

    const withDefault = await store.askDecision({
      task_id: "gh-80",
      question: "Auto-answering replacement?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      supersedes: original.id,
      default_option: "yes",
      created_by: "agent-a",
    } as any);
    expect(withDefault.error).toMatch(/cannot carry a default option/i);

    const alreadyExpired = await store.askDecision({
      task_id: "gh-80",
      question: "Already-expired replacement?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      supersedes: original.id,
      expires_at: "2000-01-01T00:00:00.000Z",
      created_by: "agent-a",
    } as any);
    expect(alreadyExpired.error).toMatch(/must expire in the future/i);

    const successor = await store.askDecision({
      task_id: "gh-80",
      question: "Compliant replacement?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      supersedes: original.id,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      created_by: "agent-a",
    } as any);
    expect(successor.error).toBeUndefined();
    expect(successor.expected_decider).toBe("alan");

    const agentRecord = await store.recordDecision({ decision_id: successor.id, chosen_option: "yes", decider: "agent-a", recorded_by: "agent", source: "test" } as any);
    expect(agentRecord.error).toMatch(/assigned to decider alan/i);
    const humanRecord = await store.recordDecision({ decision_id: successor.id, chosen_option: "yes", decider: "alan", recorded_by: "human" } as any);
    expect(humanRecord.error).toBeUndefined();
  });

  it("backfills deterministic historical records idempotently and rejects invalid seeds", async () => {
    const store = fixture();
    mkTask(store, "gh-60", "backfill");
    const seed = {
      id: "dec-backfill-test",
      task_id: "gh-60",
      question: "Historical direction?",
      options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      chosen_option: "a",
      decider: "Alan Dennis",
      decided_at: "2026-12-23T18:18:28.000Z",
      recorded_source: "chat, 2026-12-23; corroborating link https://github.com/underwright/underwright/issues/60",
      github_target: "underwright/underwright#60",
      created_by: "validator",
    };
    const first = await store.backfillDecision(seed as any);
    expect(first.error).toBeUndefined();
    expect(first.seeded).toBe(seed.id);
    expect(first.decision.recorded_by).toBe("agent");
    expect(first.decision.recorded_by_agent).toBe(true);
    expect(first.decision.decided_at).toBe(seed.decided_at);
    expect(first.decision.github_target).toBe(seed.github_target);

    const again = await store.backfillDecision(seed as any);
    expect(again.skipped).toBe(true);
    expect((await store.listDecisions("gh-60"))).toHaveLength(1);

    const bad = await store.backfillDecision({ ...seed, id: "dec-backfill-bad", chosen_option: "missing" } as any);
    expect(bad.error).toMatch(/unknown option/i);
  });

  it("keeps supersession on the same task and preserves the decision gate", async () => {
    const store = fixture();
    mkTask(store, "gh-70", "supersession-scope");
    mkTask(store, "gh-71", "other-task");
    const original = await store.askDecision({
      task_id: "gh-70",
      question: "Gated direction?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      gate: "decision_gate",
      created_by: "agent-a",
    } as any);

    const crossTask = await store.askDecision({
      task_id: "gh-71",
      question: "Cross-task replacement?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      supersedes: original.id,
      created_by: "agent-a",
    } as any);
    expect(crossTask.error).toMatch(/belongs to task gh-70/i);

    const wrongGate = await store.askDecision({
      task_id: "gh-70",
      question: "Gate-weakening replacement?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      supersedes: original.id,
      gate: "other_gate",
      created_by: "agent-a",
    } as any);
    expect(wrongGate.error).toMatch(/must retain gate decision_gate/i);

    const successor = await store.askDecision({
      task_id: "gh-70",
      question: "Replacement?",
      options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      supersedes: original.id,
      created_by: "agent-a",
    } as any);
    expect(successor.error).toBeUndefined();
    expect(successor.gate).toBe("decision_gate");

    const blocked = await store.setTaskStatus("gh-70", "blocked", "agent-a") as any;
    expect(blocked.error).toMatch(new RegExp(`pending decision ${successor.id}`));
    const rec = await store.recordDecision({ decision_id: successor.id, chosen_option: "yes", decider: "alan", recorded_by: "human" } as any);
    expect(rec.error).toBeUndefined();
    const transitioned = await store.setTaskStatus("gh-70", "blocked", "agent-a") as any;
    expect(transitioned.error).toBeUndefined();
  });

});
