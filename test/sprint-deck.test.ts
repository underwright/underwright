import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { computeSprintMetrics, type SprintMetricsInput, type SprintMetricsResult } from "../src/sprint-metrics.js";
import { evaluateRag, formatValue, renderSprintDeck, resolvePath, buildCloseout, type SprintCloseout, type GoalVerdict } from "../src/sprint-deck.js";
import { DEFAULT_SPRINT_DECK_POLICY, getSprintDeckPolicy, type SprintDeckPolicy } from "../src/policy.js";

// Fixture sprint 2026-11-02 → 2026-11-12 (UTC), 10 committed items c0..c9
// plus one mid-sprint addition (a0, scope creep). `closed` controls how many
// committed items finish; each closure gets a passing test_run unless listed
// in `noEvidence`.
const START = "2026-11-02T00:00:00.000Z";
const END = "2026-11-12T00:00:00.000Z";
const at = (d: string) => `2026-11-${d}`;

interface Scenario {
  closed: number;
  noEvidence?: number[];
  deployFail?: "resolved" | "unresolved";
  longBlock?: "resolved" | "unresolved";
}

function fixtureInput(sc: Scenario, group_by: "actor" | "actor_day" = "actor", long_blocked_hours = 48): SprintMetricsInput {
  const committed = Array.from({ length: 10 }, (_, i) => `c${i}`);
  const membership = [
    ...committed.map(task_id => ({ task_id, added_at: START })),
    { task_id: "a0", added_at: at("06T00:00:00.000Z") },
  ];
  const tasks = [...committed, "a0"].map(id => ({ id, estimate: "M", created_by: "fixture" }));
  const events: SprintMetricsInput["events"] = [];
  const evidence: SprintMetricsInput["evidence"] = [];
  const jobs: SprintMetricsInput["jobs"] = [];
  for (const [i, id] of committed.entries()) {
    const actor = i % 2 ? "bob@h2" : "alice@h1";
    events.push({ entity_type: "task", entity_id: id, action: "created", actor: "fixture", created_at: at("02T01:00:00.000Z") });
    events.push({ entity_type: "task", entity_id: id, action: "claimed", actor, created_at: at("03T01:00:00.000Z") });
    if (i < sc.closed) {
      const day = String(4 + (i % 6)).padStart(2, "0");
      if (!sc.noEvidence?.includes(i)) {
        evidence.push({ task_id: id, agent_id: actor, kind: "test_run", exit_code: 0, created_at: at(`${day}T09:00:00.000Z`) });
      }
      events.push({ entity_type: "task", entity_id: id, action: "completed", actor, created_at: at(`${day}T10:00:00.000Z`) });
    }
  }
  events.push({ entity_type: "task", entity_id: "a0", action: "created", actor: "fixture", created_at: at("06T00:00:00.000Z") });
  if (sc.deployFail) {
    jobs.push({ task_id: "c0", agent_id: "alice@h1", type: "deploy", status: "failed", finished_at: at("05T12:00:00.000Z") });
    if (sc.deployFail === "resolved") {
      jobs.push({ task_id: "c0", agent_id: "alice@h1", type: "deploy", status: "done", finished_at: at("05T14:00:00.000Z") });
    }
  }
  if (sc.longBlock) {
    events.push({ entity_type: "task", entity_id: "c9", action: "blocked", actor: "bob@h2", created_at: at("04T00:00:00.000Z") });
    if (sc.longBlock === "resolved") {
      events.push({ entity_type: "task", entity_id: "c9", action: "unblocked", actor: "watch", created_at: at("07T00:00:00.000Z") });
    }
  }
  return {
    sprint: { id: "sp-fix", name: "Sprint 21", goal: "Ship the deck", status: "closed", starts_at: START, ends_at: END },
    membership, tasks, events, evidence, jobs,
    estimate_weights: { S: 1, M: 3, L: 8 }, identities: { "alice@h1": "alice-gh" },
    group_by, as_of: END, long_blocked_hours,
  };
}

const metricsFor = (sc: Scenario, g: "actor" | "actor_day" = "actor") =>
  computeSprintMetrics(fixtureInput(sc, g)) as SprintMetricsResult;

function closeoutFor(sc: Scenario, verdict: GoalVerdict | null = "met", policy: SprintDeckPolicy = DEFAULT_SPRINT_DECK_POLICY): SprintCloseout {
  return buildCloseout({
    sprint_id: "sp-fix", version: 1, actor: "closer@h", now: "2026-11-12T01:00:00.000Z",
    verdict: { verdict, note: verdict ? "Deck shipped; see PR #315" : "", by: verdict ? "closer@h" : null, at: verdict ? "2026-11-12T01:00:00.000Z" : null },
    by_actor: metricsFor(sc, "actor"), by_actor_day: metricsFor(sc, "actor_day"), policy,
  }).closeout;
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Asserts the traceability contract: every data-src element shows exactly its
 *  resolved snapshot value, and no digit appears in slide text outside one. */
function assertTraceable(html: string, closeout: SprintCloseout) {
  const re = /<(span|text)[^>]*data-src="([^"]+)" data-fmt="([^"]+)">([^<]*)<\/\1>/g;
  let n = 0;
  for (const m of html.matchAll(re)) {
    n++;
    const [, , path, fmt, shown] = m;
    const value = resolvePath(closeout, unescape(path));
    expect(value, `path ${path} resolves`).not.toBeUndefined();
    expect(unescape(shown), `value for ${path}`).toBe(formatValue(value, fmt as any));
  }
  const body = html.slice(html.indexOf("<body>"))
    .replace(/<script>[\s\S]*?<\/script>/g, "")
    .replace(re, "")
    .replace(/<[^>]+>/g, " ");
  expect(body.match(/\d/g), `untraced digits in: ${body.replace(/\s+/g, " ")}`).toBeNull();
  return n;
}

describe("sprint metrics deck summary (engine)", () => {
  it("computes commitment, scope creep, carry-over, gaps and burndown", () => {
    const s = metricsFor({ closed: 7, noEvidence: [3] }).summary;
    expect(s.committed.count).toBe(10);
    expect(s.added).toEqual({ count: 1, task_ids: ["a0"] });
    expect(s.committed_closed.count).toBe(7);
    expect(s.committed_closed_ratio).toBe(0.7);
    expect(s.carried.count).toBe(4);           // c7,c8,c9 + a0
    expect(s.closed_without_validation.task_ids).toEqual(["c3"]);
    expect(s.validation_pass_rate).toBe(1);
    expect(s.duration_days).toBe(10);
    expect(s.burndown[0]).toMatchObject({ day: "2026-11-02", committed_remaining: 10, remaining: 10, scope: 10, added_cumulative: 0, ideal_remaining: 10 });
    const d6 = s.burndown.find(p => p.day === "2026-11-06")!;
    expect(d6).toMatchObject({ scope: 11, added_cumulative: 1 });
    expect(s.burndown.at(-1)).toMatchObject({ day: "2026-11-12", committed_remaining: 3, remaining: 4, ideal_remaining: 0 });
  });

  it("detects deploy failures and long-blocked items with resolution", () => {
    const unresolved = metricsFor({ closed: 10, deployFail: "unresolved", longBlock: "unresolved" }).summary;
    expect(unresolved.deploy_failures).toMatchObject({ count: 1, unresolved_count: 1 });
    expect(unresolved.long_blocked).toMatchObject({ count: 1, unresolved_count: 0 }); // c9 closed → leaves blocked
    const open = metricsFor({ closed: 9, longBlock: "unresolved" }).summary;
    expect(open.long_blocked).toMatchObject({ count: 1, unresolved_count: 1, threshold_hours: 48 });
    expect(open.long_blocked.items[0]).toMatchObject({ task_id: "c9", resolved: false, hours: 192 });
    const resolved = metricsFor({ closed: 9, deployFail: "resolved", longBlock: "resolved" }).summary;
    expect(resolved.deploy_failures).toMatchObject({ count: 1, unresolved_count: 0 });
    expect(resolved.long_blocked.items[0]).toMatchObject({ resolved: true, hours: 72 });
    expect(resolved.unresolved_incidents).toBe(0);
    // Threshold is configurable: a 100h threshold drops the 72h episode.
    const strict = computeSprintMetrics(fixtureInput({ closed: 9, longBlock: "resolved" }, "actor", 100)) as SprintMetricsResult;
    expect(strict.summary.long_blocked.count).toBe(0);
  });
});

describe("RAG status per configurable thresholds", () => {
  const rag = (sc: Scenario, verdict: GoalVerdict | null = "met", policy = DEFAULT_SPRINT_DECK_POLICY) =>
    evaluateRag(metricsFor(sc).summary, verdict, policy).status;

  it("green at ≥90% committed closed with complete evidence and no incidents", () => {
    expect(rag({ closed: 9 })).toBe("green");
    expect(rag({ closed: 10 })).toBe("green");
  });
  it("yellow at 70–90% or with evidence gaps or unresolved incidents", () => {
    expect(rag({ closed: 8 })).toBe("yellow");
    expect(rag({ closed: 7 })).toBe("yellow");
    expect(rag({ closed: 10, noEvidence: [2] })).toBe("yellow");
    expect(rag({ closed: 10, deployFail: "unresolved" })).toBe("yellow");
    expect(rag({ closed: 10, deployFail: "resolved" })).toBe("green");
    expect(rag({ closed: 10 }, "partially_met")).toBe("yellow");
  });
  it("red below 70% or when the goal is recorded as missed", () => {
    expect(rag({ closed: 6 })).toBe("red");
    expect(rag({ closed: 10 }, "missed")).toBe("red");
  });
  it("thresholds come from policy, not constants", () => {
    const p = getSprintDeckPolicy({ sprint_deck: { rag: { green_min_closed_ratio: 0.8, yellow_min_closed_ratio: 0.5, green_requires_complete_evidence: false } } } as any);
    expect(rag({ closed: 8 }, "met", p)).toBe("green");
    expect(rag({ closed: 6 }, "met", p)).toBe("yellow");
    expect(rag({ closed: 4 }, "met", p)).toBe("red");
    expect(rag({ closed: 10, noEvidence: [1] }, "met", p)).toBe("green");
    // Defaults + sanitising.
    expect(getSprintDeckPolicy({} as any)).toEqual(DEFAULT_SPRINT_DECK_POLICY);
    expect(getSprintDeckPolicy({ sprint_deck: { rag: { green_min_closed_ratio: 7 }, long_blocked_hours: -1 } } as any))
      .toEqual(DEFAULT_SPRINT_DECK_POLICY);
  });
  it("no verdict recorded leaves the numbers in charge but says so", () => {
    const r = evaluateRag(metricsFor({ closed: 9 }).summary, null, DEFAULT_SPRINT_DECK_POLICY);
    expect(r.status).toBe("green");
    expect(r.reasons.map(x => x.code)).toContain("verdict_not_recorded");
  });
});

describe("deck rendering (fixture sprint)", () => {
  for (const [label, sc, verdict, want] of [
    ["green", { closed: 9 }, "met", "green"],
    ["yellow", { closed: 8, noEvidence: [0], deployFail: "unresolved", longBlock: "unresolved" }, "partially_met", "yellow"],
    ["red", { closed: 5 }, "missed", "red"],
    ["no verdict", { closed: 9 }, null, "green"],
  ] as [string, Scenario, GoalVerdict | null, string][]) {
    it(`renders the ${label} fixture with RAG ${want} and every number traceable`, () => {
      const c = closeoutFor(sc, verdict);
      const html = renderSprintDeck(c);
      expect(c.rag.status).toBe(want);
      expect(html).toContain(`data-rag="${want}"`);
      expect(html).toContain(`class="slide title rag-${want}"`);
      expect(html.match(/<section class="slide/g)).toHaveLength(8);
      for (const h of ["Goal attainment", "Headline stats", "Per-developer / per-agent", "Daily activity", "Burndown", "Carry-over", "Incidents"]) {
        expect(html).toContain(h);
      }
      expect(html).toContain("<polyline class=\"scope\"");
      const traced = assertTraceable(html, c);
      expect(traced).toBeGreaterThan(40);
    });
  }

  it("traceability check rejects a hand-typed number or a mismatched figure (negative)", () => {
    const c = closeoutFor({ closed: 9 });
    const html = renderSprintDeck(c);
    expect(() => assertTraceable(html.replace("<h2>Headline stats</h2>", "<h2>Headline stats: 12 wins</h2>"), c)).toThrow(/untraced digits/);
    expect(() => assertTraceable(html.replace(/(data-src="by_actor\.totals\.issues_closed" data-fmt="int">)\d+/, "$1999"), c)).toThrow();
  });

  it("escapes ledger-sourced text", () => {
    const c = closeoutFor({ closed: 9 });
    c.by_actor.sprint.name = "<script>alert(1)</script>";
    const html = renderSprintDeck(c);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("template performs no independent aggregation: changing a snapshot number changes only that figure", () => {
    const c = closeoutFor({ closed: 9 });
    c.by_actor.totals.issues_closed = 4242;   // engine says so → deck shows it, unrecomputed
    const html = renderSprintDeck(c);
    expect(html).toContain('data-src="by_actor.totals.issues_closed" data-fmt="int">4242<');
    assertTraceable(html, c);
  });
});

// ---- Store integration: close_sprint → artifacts, immutability, versions ----
for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} close_sprint deck artifacts`, () => {
    let store: IStore;
    let dir: string;
    let oldPolicy: string | undefined;
    let sp = "sp-1";
    let tid = (l: string) => l;

    const exec = async (sqlite: string, args: unknown[]) => {
      if (backend === "sqlite") return (store as any).db.prepare(sqlite).run(...args);
      let i = 0;
      return (store as any).sql.unsafe(sqlite.replace(/\?/g, () => `$${++i}`), args);
    };

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-deck-"));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      writeFileSync(join(dir, "policy.json"), JSON.stringify({ dod: {}, enforcement: "observe", sprint_deck: { rag: { green_min_closed_ratio: 0.5 } } }));
      process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
      const u = randomUUID().slice(0, 8);
      sp = `sp-${u}`;
      tid = (l: string) => `${u}-${l}`;
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(process.env.DATABASE_URL!);
      await store.createSprint({ id: sp, name: "Sprint 9", goal: "Deck", starts_at: START, ends_at: END, created_by: "fixture" });
      await store.activateSprint(sp, "fixture");
      for (const l of ["t1", "t2", "t3"]) {
        await store.createTask({ id: tid(l), title: l, estimate: "S", created_by: "fixture" });
        await store.sprintAddTask(sp, tid(l), "fixture", START);
      }
      for (const l of ["t1", "t2"]) {
        await exec("INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES ('task',?,?,?,?,?)",
          [tid(l), "created", "fixture", "{}", at("02T01:00:00.000Z")]);
        await exec("INSERT INTO evidence (id, task_id, agent_id, kind, command, exit_code, output, ac_ids, created_at) VALUES (?,?,?,?,?,?,?,'[]',?)",
          [`ev-${tid(l)}`, tid(l), "alice@h1", "test_run", "", 0, "", at("03T09:00:00.000Z")]);
        await exec("INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES ('task',?,?,?,?,?)",
          [tid(l), "completed", "alice@h1", "{}", at("03T10:00:00.000Z")]);
      }
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    it("close_sprint produces the closeout + deck pair (v1) with the recorded verdict", async () => {
      const r = await store.closeSprint(sp, "closer@h", { goal_verdict: "met", verdict_note: "2 of 3 shipped" });
      expect(r.status).toBe("closed");
      expect(r.closeout).toMatchObject({ version: 1, rag: "green", goal_verdict: "met" }); // 2/3 ≥ policy green 0.5
      const list = await store.listSprintArtifacts(sp);
      expect(list.map(a => `${a.kind}@${a.version}`)).toEqual(["closeout@1", "deck@1"]);
      const deck = await store.getSprintArtifact(sp, "deck");
      const closeout = JSON.parse((await store.getSprintArtifact(sp, "closeout")).content) as SprintCloseout;
      expect(deck.content_type).toBe("text/html");
      expect(closeout.verdict).toMatchObject({ verdict: "met", note: "2 of 3 shipped", by: "closer@h" });
      expect(closeout.by_actor.summary.committed_closed.count).toBe(2);
      // Deck is exactly the rendering of the stored snapshot, and traceable to it.
      expect(deck.content).toBe(renderSprintDeck(closeout));
      assertTraceable(deck.content, closeout);
      // Re-closing is a no-op: no new version.
      await store.closeSprint(sp, "closer@h");
      expect(await store.listSprintArtifacts(sp)).toHaveLength(2);
    });

    it("rejects an invalid verdict without closing", async () => {
      const r = await store.closeSprint(sp, "closer@h", { goal_verdict: "great" as any });
      expect(r.error).toMatch(/goal_verdict/);
      expect((await store.getSprint(sp)).status).toBe("active");
      expect(await store.listSprintArtifacts(sp)).toHaveLength(0);
    });

    it("artifacts are immutable; corrections are new versions", async () => {
      await store.closeSprint(sp, "closer@h", { goal_verdict: "met" });
      const v1 = await store.getSprintArtifact(sp, "deck", 1);
      await expect(Promise.resolve().then(() =>
        exec("UPDATE sprint_artifacts SET content='tampered' WHERE sprint_id=?", [sp]))).rejects.toThrow(/immutable/);
      await expect(Promise.resolve().then(() =>
        exec("DELETE FROM sprint_artifacts WHERE sprint_id=?", [sp]))).rejects.toThrow(/immutable/);

      // Correction: verdict revised to missed → v2, RED; v1 untouched.
      const r2 = await store.regenerateSprintCloseout(sp, "lead@h", { goal_verdict: "missed", verdict_note: "goal was the deck, not tasks" });
      expect(r2).toMatchObject({ version: 2, rag: "red", goal_verdict: "missed" });
      // Omitted verdict carries the latest one forward.
      const r3 = await store.regenerateSprintCloseout(sp, "lead@h");
      expect(r3).toMatchObject({ version: 3, goal_verdict: "missed" });
      expect((await store.getSprintArtifact(sp, "deck", 1)).content).toBe(v1.content);
      expect((await store.getSprintArtifact(sp, "deck", 1)).sha256).toBe(v1.sha256);
      expect((await store.getSprintArtifact(sp, "deck")).version).toBe(3);
      expect((await store.listSprintArtifacts(sp)).map(a => `${a.kind}@${a.version}`))
        .toEqual(["closeout@1", "deck@1", "closeout@2", "deck@2", "closeout@3", "deck@3"]);
      const audit = (await store.auditLog(50)).filter((e: any) => e.entity_id === sp && e.action === "sprint_closeout_generated");
      expect(audit).toHaveLength(3);
    });

    it("regenerate refuses open sprints", async () => {
      expect((await store.regenerateSprintCloseout(sp, "lead@h")).error).toMatch(/not closed/);
    });
  });
}
