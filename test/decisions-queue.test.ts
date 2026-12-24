import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { handleDashboardRequest, renderDecisionQueue, renderDecisionHistory, type DecisionsContext } from "../src/dashboard.js";
import { answerGate, classifyDecision, decisionsPolicy, fetchPeerQueue, supersededIds } from "../src/decisions-queue.js";
import { recordDecisionWithMirror } from "../src/server.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-decisions-queue-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return new SqliteStore(join(dir, "store.db"));
}

function mkTask(store: SqliteStore, id: string) {
  return store.createTask({ id, title: id, description: "d", spec_ref: `https://github.com/underwright/underwright/issues/${id.replace(/\D/g, "") || "1"}`, ac_ids: ["ac1"], created_by: "tester" } as any);
}

const answerCtx = (via: DecisionsContext["via"], extra: Partial<DecisionsContext> = {}): DecisionsContext => ({
  via,
  answer: (s, a) => recordDecisionWithMirror(s, a, undefined),
  env: {},
  ...extra,
});

describe("answerGate (fail closed)", () => {
  it("refuses open mode and missing credentials as unauthenticated", () => {
    expect(answerGate("open", undefined, [], "human")).toMatchObject({ ok: false, reason: "unauthenticated" });
    expect(answerGate(undefined, undefined, [], "human")).toMatchObject({ ok: false, reason: "unauthenticated" });
  });
  it("lets an authenticated token session answer as the operator when no allowlist is set", () => {
    expect(answerGate("bearer", undefined, [], "human")).toEqual({ ok: true, decider: "human" });
    expect(answerGate("cookie", undefined, undefined, "human").ok).toBe(true);
  });
  it("refuses a session whose decider is not on the configured allowlist", () => {
    expect(answerGate("bearer", undefined, ["alan"], "human")).toMatchObject({ ok: false, reason: "not a decider" });
    expect(answerGate("bearer", undefined, ["human"], "human").ok).toBe(true);
    expect(answerGate("bearer", "mallory@example", ["alan"], "human")).toMatchObject({ ok: false, reason: "not a decider" });
    expect(answerGate("bearer", "alan", ["alan"], "human")).toEqual({ ok: true, decider: "alan" });
  });
});

describe("queue helpers", () => {
  it("classifies answered, expired-default, expired and superseded distinctly", () => {
    const rows = [
      { id: "d1", status: "decided", decider: "alan" },
      { id: "d2", status: "decided", decider: "system:expiry" },
      { id: "d3", status: "expired", decider: null },
      { id: "d4", status: "decided", decider: "alan" },
      { id: "d5", status: "pending", decider: null },
    ];
    const sup = supersededIds([{ supersedes: "d4" }] as any);
    expect(classifyDecision(rows[0] as any, sup)).toBe("answered");
    expect(classifyDecision(rows[1] as any, sup)).toBe("expired-default");
    expect(classifyDecision(rows[2] as any, sup)).toBe("expired");
    expect(classifyDecision(rows[3] as any, sup)).toBe("superseded");
    expect(classifyDecision(rows[4] as any, sup)).toBe("pending");
  });

  it("parses the decisions policy block with safe defaults", () => {
    expect(decisionsPolicy({})).toEqual({ board: "local", deciders: [], peers: [] });
    const p = decisionsPolicy({ decisions: { board: "main", deciders: ["alan"], peer_boards: [{ board: "aura", url: "http://127.0.0.1:8742/", token_env: "UW_AURA_TOKEN" }, { nope: 1 }] } });
    expect(p.board).toBe("main");
    expect(p.deciders).toEqual(["alan"]);
    expect(p.peers).toEqual([{ board: "aura", url: "http://127.0.0.1:8742", token_env: "UW_AURA_TOKEN" }]);
  });

  it("an unreachable peer is reported as an error entry, never a throw", async () => {
    const boom = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    const q = await fetchPeerQueue({ board: "aura", url: "http://127.0.0.1:1" }, {}, boom);
    expect(q.error).toMatch(/ECONNREFUSED/);
    expect(q.pending).toEqual([]);
  });

  it("sends the peer's token as a bearer header", async () => {
    let seen: any;
    const ok = (async (u: any, init: any) => { seen = { u, auth: init.headers.authorization }; return new Response(JSON.stringify({ pending: [{ id: "x" }], history: [] }), { status: 200 }); }) as unknown as typeof fetch;
    const q = await fetchPeerQueue({ board: "aura", url: "http://peer", token_env: "UW_AURA_TOKEN" }, { UW_AURA_TOKEN: "t0k" }, ok);
    expect(seen).toEqual({ u: "http://peer/decisions.json", auth: "Bearer t0k" });
    expect(q.pending).toHaveLength(1);
  });
});

describe("dashboard decision routes", () => {
  it("a decision raised via ask_decision is visible in the queue and answering it unblocks the gated task", async () => {
    const store = fixture();
    mkTask(store, "gh-30");
    const asked: any = await store.askDecision({
      task_id: "gh-30", question: "Ship it?",
      options: [{ id: "yes", label: "Yes", recommended: true }, { id: "no", label: "No" }],
      gate: "decision_gate", created_by: "agent-a",
    } as any);
    expect((await store.setTaskStatus("gh-30", "blocked", "agent-a") as any).error).toMatch(/decision gate blocks/i);

    const page = renderDecisionQueue([{ board: "main", pending: await store.listPendingDecisions(), history: [] }], { canAnswer: true });
    expect(page).toContain("Ship it?");
    expect(page).toContain(`/decisions/${asked.id}/answer`);

    const res = await handleDashboardRequest(store, "POST", new URL(`http://x/decisions/${asked.id}/answer`), new URLSearchParams({ chosen_option: "yes" }), "tok", undefined, {}, answerCtx("bearer"));
    expect(res.redirect).toMatch(/^\/decisions/);
    const rec: any = (await store.getDecision(asked.id));
    expect(rec.status).toBe("decided");
    expect(rec.decider).toBe("human");
    expect(rec.recorded_by).toBe("human");
    expect((await store.setTaskStatus("gh-30", "blocked", "agent-a") as any).error).toBeUndefined();
  });

  it("negative: an unauthenticated answer is refused and audited; the record is unchanged", async () => {
    const store = fixture();
    mkTask(store, "gh-31");
    const asked: any = await store.askDecision({ task_id: "gh-31", question: "Q?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], gate: "decision_gate", created_by: "agent-a" } as any);
    const res = await handleDashboardRequest(store, "POST", new URL(`http://x/decisions/${asked.id}/answer`), new URLSearchParams({ chosen_option: "a" }), undefined, undefined, {}, answerCtx("open"));
    expect(res.status).toBe(403);
    const after: any = await store.getDecision(asked.id);
    expect(after.status).toBe("pending");
    const audit: any[] = await store.auditLog(50);
    expect(audit.some(e => e.entity_type === "decision" && e.entity_id === asked.id && e.action === "answer_refused")).toBe(true);
  });

  it("a non-decider principal is refused even with a valid session", async () => {
    const store = fixture();
    mkTask(store, "gh-32");
    const asked: any = await store.askDecision({ task_id: "gh-32", question: "Q?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], gate: "decision_gate", created_by: "agent-a" } as any);
    const res = await handleDashboardRequest(store, "POST", new URL(`http://x/decisions/${asked.id}/answer`), new URLSearchParams({ chosen_option: "a" }), "tok", "mallory", {}, answerCtx("bearer"));
    expect(res.status).toBe(403);
    expect(((await store.getDecision(asked.id)) as any).status).toBe("pending");
  });

  it("an unknown option is rejected by the core tool, not written", async () => {
    const store = fixture();
    mkTask(store, "gh-33");
    const asked: any = await store.askDecision({ task_id: "gh-33", question: "Q?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], gate: "decision_gate", created_by: "agent-a" } as any);
    const res = await handleDashboardRequest(store, "POST", new URL(`http://x/decisions/${asked.id}/answer`), new URLSearchParams({ chosen_option: "zzz" }), "tok", undefined, {}, answerCtx("bearer"));
    expect(res.status).toBe(409);
    expect(((await store.getDecision(asked.id)) as any).status).toBe("pending");
  });

  it("queue spans boards: decisions from two boards appear in one list with attribution", async () => {
    const main = fixture();
    const aura = fixture();
    mkTask(main, "gh-40");
    mkTask(aura, "aura-1");
    await main.askDecision({ task_id: "gh-40", question: "Main question?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], created_by: "x" } as any);
    await aura.askDecision({ task_id: "aura-1", question: "Aura question?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], created_by: "x" } as any);
    const peerRes = await handleDashboardRequest(aura, "GET", new URL("http://peer/decisions.json"), new URLSearchParams(), "aura-token", undefined, {}, { via: "bearer" });
    const peerFetch = (async () => new Response(JSON.stringify(peerRes.json), { status: 200 })) as unknown as typeof fetch;
    const peer = await fetchPeerQueue({ board: "aura", url: "http://127.0.0.1:8742" }, {}, peerFetch);
    const localPending: any[] = await main.listPendingDecisions();
    const page = renderDecisionQueue([{ board: "main", pending: localPending, history: [] }, peer], { canAnswer: false });
    expect(page).toContain("Main question?");
    expect(page).toContain("Aura question?");
    expect(page).toMatch(/board <strong>main<\/strong>/);
    expect(page).toMatch(/board <strong>aura<\/strong>/);
  });

  it("empty queue shows the explicit nothing-waiting state", () => {
    const html = renderDecisionQueue([{ board: "main", pending: [], history: [] }], { canAnswer: true });
    expect(html).toContain("Nothing is waiting on a human.");
  });

  it("history distinguishes superseded and expired-default from human-answered", async () => {
    const store = fixture();
    mkTask(store, "gh-50");
    const first: any = await store.askDecision({ task_id: "gh-50", question: "First?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], created_by: "x" } as any);
    await store.askDecision({ task_id: "gh-50", question: "Second?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], supersedes: first.id, created_by: "x" } as any);
    await store.recordDecision({ decision_id: first.id, chosen_option: "a", decider: "alan" } as any);
    const all: any[] = await store.listDecisions();
    const sup = supersededIds(all);
    const html = renderDecisionHistory([{ board: "main", pending: [], history: all.map(d => ({ ...d, classification: classifyDecision(d, sup) })) }], {});
    expect(html).toContain("superseded");
    expect(html).toContain("answered");
  });

  it("GET /decisions.json returns pending and history for peer boards", async () => {
    const store = fixture();
    mkTask(store, "gh-60");
    await store.askDecision({ task_id: "gh-60", question: "Json?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], created_by: "x" } as any);
    const res = await handleDashboardRequest(store, "GET", new URL("http://x/decisions.json"), new URLSearchParams(), "tok", undefined, {}, { via: "bearer" });
    expect((res.json as any).pending).toHaveLength(1);
    expect(Array.isArray((res.json as any).history)).toBe(true);
  });
});
