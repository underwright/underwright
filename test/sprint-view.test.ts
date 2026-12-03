// gh-312: dashboard sprint view — a read-only projection of sprint_rollup().
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { handleDashboardRequest, renderSprintPage } from "../src/dashboard.js";
import { pickSprint, type SprintRollupResult } from "../src/sprint-rollup.js";

// Fixture sprint 2026-11-02 → 2026-11-08, viewed as of 11-07 12:00Z.
//   A: completed 11-03            B: removed 11-05 (claimed, never done)
//   C: claim lease expired 11-03  D: added mid-sprint 11-04, completed 11-06
//   E: blocked escalation 11-05 (idle ≥ 48h by as_of)
const START = "2026-11-02T00:00:00.000Z";
const END = "2026-11-08T00:00:00.000Z";
const AS_OF = "2026-11-07T12:00:00.000Z";
const at = (d: string) => `2026-11-${d}`;

const EVENTS: { id: string; action: string; actor: string; at: string; data?: object }[] = [
  { id: "A", action: "created", actor: "fixture", at: at("01T10:00:00.000Z") },
  { id: "A", action: "claimed", actor: "alice@h1", at: at("02T09:00:00.000Z") },
  { id: "A", action: "completed", actor: "alice@h1", at: at("03T10:00:00.000Z") },
  { id: "B", action: "created", actor: "fixture", at: at("01T10:00:00.000Z") },
  { id: "B", action: "claimed", actor: "bob@h2", at: at("02T09:00:00.000Z") },
  { id: "C", action: "created", actor: "fixture", at: at("01T10:00:00.000Z") },
  { id: "C", action: "claimed", actor: "carol@h3", at: at("07T08:00:00.000Z") },
  { id: "D", action: "created", actor: "fixture", at: at("04T05:00:00.000Z") },
  { id: "D", action: "claimed", actor: "dave@h4", at: at("04T07:00:00.000Z") },
  { id: "D", action: "completed", actor: "dave@h4", at: at("06T15:00:00.000Z") },
  { id: "E", action: "created", actor: "fixture", at: at("01T10:00:00.000Z") },
  { id: "E", action: "blocked", actor: "erin@h5", at: at("05T10:00:00.000Z"), data: { artifact_id: "art-x" } },
];

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} sprint rollup + view`, () => {
    let store: IStore;
    let dir: string;
    let sp = "sp-1";
    let tid = (l: string) => l;
    const exec = async (sqlite: string, params: unknown[]) => {
      if (backend === "sqlite") (store as any).db.prepare(sqlite).run(...params);
      else {
        let i = 0;
        await (store as any).sql.unsafe(sqlite.replace(/\?/g, () => `$${++i}`), params as any[]);
      }
    };

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-spv-"));
      process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
      const u = randomUUID().slice(0, 8);
      sp = `sp-${u}`;
      tid = (l: string) => `${u}-${l}`;
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(process.env.DATABASE_URL!);
      await store.createSprint({ id: sp, name: "Sprint 9", goal: "ship the sprint view", starts_at: START, ends_at: END, created_by: "fixture" });
      await exec("UPDATE sprints SET status='active' WHERE id=?", [sp]);
      for (const l of ["A", "B", "C", "D", "E"]) {
        await store.createTask({ id: tid(l), title: `task ${l}`, ac_ids: l === "A" ? ["a1", "a2"] : [], created_by: "fixture" });
      }
      for (const l of ["A", "B", "C", "E"]) await store.sprintAddTask(sp, tid(l), "fixture", START);
      await store.sprintAddTask(sp, tid("D"), "fixture", at("04T06:00:00.000Z"));
      await store.sprintRemoveTask(sp, tid("B"), "fixture", at("05T00:00:00.000Z"));
      // Tasks were created "now" by createTask; the fixture journal is backdated.
      await exec(`DELETE FROM events WHERE entity_type='task' AND entity_id IN (${["A", "B", "C", "D", "E"].map(() => "?").join(",")})`,
        ["A", "B", "C", "D", "E"].map(tid));
      for (const e of EVENTS) {
        await exec("INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES ('task',?,?,?,?,?)",
          [tid(e.id), e.action, e.actor, JSON.stringify(e.data ?? {}), e.at]);
      }
      await exec("INSERT INTO evidence (id, task_id, agent_id, kind, command, exit_code, output, ac_ids, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        [`ev-${sp}`, tid("A"), "alice@h1", "test_run", "npm test", 0, "ok", JSON.stringify(["a1"]), at("03T09:00:00.000Z")]);
      await exec("INSERT INTO claims (task_id, agent_id, lease_expires, created_at) VALUES (?,?,?,?)",
        [tid("C"), "carol@h3", at("07T09:00:00.000Z"), at("07T08:00:00.000Z")]);
      await exec("INSERT INTO artifacts (id, task_id, agent_id, kind, title, content, created_at) VALUES (?,?,?,?,?,?,?)",
        [`art-${sp}`, tid("A"), "fixture", "note", "Sprint 9 planning", "plan", at("02T00:00:00.000Z")]);
    });
    afterEach(async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const rollup = async () => await store.sprintRollup(sp, { as_of: AS_OF }) as SprintRollupResult;

    // ---- AC: dashboard-renders-burndown-correctly-for-a-fixture-sprint ----
    it("reconstructs burndown across add / remove / complete events", async () => {
      const r = await rollup();
      const pts = r.burndown.map(({ day, scope, done, remaining, added, removed, completed }) =>
        ({ day, scope, done, remaining, added, removed, completed }));
      expect(pts).toEqual([
        { day: "2026-11-02", scope: 4, done: 0, remaining: 4, added: 4, removed: 0, completed: 0 },
        { day: "2026-11-03", scope: 4, done: 1, remaining: 3, added: 0, removed: 0, completed: 1 }, // A done
        { day: "2026-11-04", scope: 5, done: 1, remaining: 4, added: 1, removed: 0, completed: 0 }, // D added
        { day: "2026-11-05", scope: 4, done: 1, remaining: 3, added: 0, removed: 1, completed: 0 }, // B removed
        { day: "2026-11-06", scope: 4, done: 2, remaining: 2, added: 0, removed: 0, completed: 1 }, // D done
        { day: "2026-11-07", scope: 4, done: 2, remaining: 2, added: 0, removed: 0, completed: 0 }, // clamped to as_of
      ]);
      expect(r.burndown[r.burndown.length - 1].cutoff).toBe(AS_OF);
      expect(r.burndown[0].ideal).toBeCloseTo(3.3, 1);
      expect(r.summary).toMatchObject({ scope: 4, done: 2, remaining: 2, completion_pct: 50, days_total: 6, days_elapsed: 5, days_remaining: 1, evidence_pct: 50 });
      expect(r.scope_creep).toEqual({ added_after_activation: 1, removed: 1, task_ids: [tid("D")] });
    });

    it("dashboard /sprint renders the burndown points from the rollup", async () => {
      const res = await handleDashboardRequest(store, "GET", new URL(`http://x/sprint/${sp}?as_of=${AS_OF}`), new URLSearchParams());
      expect(res.html).toBeDefined();
      const html = res.html!;
      expect(html).toContain('aria-label="Sprint burndown"');
      const dots = [...html.matchAll(/<circle class="bd-remaining"[^>]*data-day="([^"]+)" data-src="burndown\[(\d+)\]\.remaining" data-value="(\d+)"/g)]
        .map(m => [m[1], Number(m[3])]);
      expect(dots).toEqual([["2026-11-02", 4], ["2026-11-03", 3], ["2026-11-04", 4], ["2026-11-05", 3], ["2026-11-06", 2], ["2026-11-07", 2]]);
      expect(html).toContain("Sprint 9");
      expect(html).toContain("ship the sprint view");
      expect(html).toContain("Sprint 9 planning"); // planning artifact link
      const json = await handleDashboardRequest(store, "GET", new URL(`http://x/sprint/${sp}.json?as_of=${AS_OF}`), new URLSearchParams());
      expect((json.json as SprintRollupResult).burndown).toHaveLength(6);
    });

    // ---- AC: stale-claims-and-blocked-items-visually-distinct --------------
    it("flags stale claims and blocked items with distinct row classes and badges", async () => {
      const r = await rollup();
      const by = (l: string) => r.items.find(i => i.task_id === tid(l))!;
      expect(by("C")).toMatchObject({ claim_holder: "carol@h3", claim_stale: true, stale: true, blocked: false });
      expect(by("E")).toMatchObject({ blocked: true, claim_holder: null });
      expect(by("B")).toMatchObject({ member: false });
      expect(by("A")).toMatchObject({ status: "done", stale: false, blocked: false, ac_total: 2, ac_covered: 1, evidence_pct: 50 });
      expect(by("D")).toMatchObject({ added_after_activation: true, status: "done" });
      expect(r.summary).toMatchObject({ blocked: 1, claim_stale: 1 });

      const html = renderSprintPage(r, [], {});
      const row = (l: string) => html.match(new RegExp(`<tr class="([^"]*)" data-task="${tid(l)}">(.*?)</tr>`, "s"))!;
      expect(row("E")[1]).toBe("sprint-blocked");
      expect(row("E")[2]).toContain("badge-blocked");
      expect(row("C")[1]).toBe("sprint-stale");
      expect(row("C")[2]).toContain('badge-stale">stale claim');
      expect(row("C")[2]).not.toContain("badge-blocked");
      expect(row("A")[1]).toBe("sprint-done");
      expect(row("B")[1]).toBe("sprint-removed");
      expect(row("D")[2]).toContain("added mid-sprint");
      // The two warning states use different CSS treatments.
      expect(html).toMatch(/tr\.sprint-blocked\{background:#3a1d1d\}/);
      expect(html).toMatch(/tr\.sprint-stale\{background:#2e2a14\}/);
      expect(html).toMatch(/\.badge-stale\{[^}]*border-style:dashed/);
      // Blocked items sort first, stale next.
      expect(r.items.slice(0, 2).map(i => i.task_id)).toEqual([tid("E"), tid("C")]);
    });

    // ---- AC: every-number-on-the-page-traceable-to-a-rollup-query ---------
    it("every rendered number carries data-src resolving to the rollup value", async () => {
      const r = await rollup();
      const html = renderSprintPage(r, [], {});
      const get = (path: string) => path.split(/\.|\[|\]/).filter(Boolean)
        .reduce<any>((o, k) => o?.[k], r);
      const tagged = [...html.matchAll(/data-src="([^"]+)">([^<]*)</g)];
      expect(tagged.length).toBeGreaterThan(20);
      for (const [, path, shown] of tagged) expect([path, shown]).toEqual([path, String(get(path) ?? "—")]);
      const dots = [...html.matchAll(/data-src="(burndown\[\d+\]\.remaining)" data-value="(\d+)"/g)];
      for (const [, path, v] of dots) expect(Number(v)).toBe(get(path));
      // Visible text with every tagged span / svg / timestamp / id removed has no stray digits.
      const stripped = html
        .replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<svg[\s\S]*?<\/svg>/g, "")
        .replace(/<(b|span) data-src="[^"]+">[^<]*<\/\1>/g, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "").replace(/[0-9a-f]{8}-[A-E]/g, "").replace(/sp-[0-9a-f]{8}/g, "")
        .replace(/Sprint 9|task [A-E]|\w+@h\d/g, "");
      expect(stripped.match(/.{0,30}\d+.{0,10}/g) ?? []).toEqual([]); // context shown on failure
    });
  });
}

describe("sprint view degrades gracefully", () => {
  let store: SqliteStore; let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "uw-spv0-")); store = new SqliteStore(join(dir, "s.db")); });
  afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  it("no sprints → empty-state page, not an error", async () => {
    const res = await handleDashboardRequest(store, "GET", new URL("http://x/sprint"), new URLSearchParams());
    expect(res.html).toContain("No sprints yet");
  });

  it("no active sprint → shows the planned sprint, else the last closed one", async () => {
    expect(pickSprint([{ id: "c", status: "closed", starts_at: "2026-01-01" }, { id: "p", status: "planned", created_at: "2026-02-01" }])?.id).toBe("p");
    expect(pickSprint([{ id: "c1", status: "closed", starts_at: "2026-01-01" }, { id: "c2", status: "closed", starts_at: "2026-03-01" }])?.id).toBe("c2");
    store.createSprint({ id: "sp-old", name: "Old", starts_at: "2026-10-01T00:00:00.000Z", ends_at: "2026-10-14T00:00:00.000Z", created_by: "t" });
    store.activateSprint("sp-old", "t");
    store.closeSprint("sp-old", "t");
    const res = await handleDashboardRequest(store, "GET", new URL("http://x/sprint"), new URLSearchParams());
    expect(res.html).toContain("showing the last closed sprint");
    expect(res.html).toContain("Old");
    store.createSprint({ id: "sp-next", name: "Next", created_by: "t" });
    const res2 = await handleDashboardRequest(store, "GET", new URL("http://x/sprint"), new URLSearchParams());
    expect(res2.html).toContain("showing the planned sprint");
    expect(res2.html).toContain("no burndown yet");
  });

  it("unknown sprint id → 404", async () => {
    const res = await handleDashboardRequest(store, "GET", new URL("http://x/sprint/nope"), new URLSearchParams());
    expect(res.status).toBe(404);
  });

  it("renderer does no independent aggregation (static check)", () => {
    const srcText = readFileSync(new URL("../src/dashboard.ts", import.meta.url), "utf8");
    const section = srcText.slice(srcText.indexOf("// ---------- Sprint view (gh-312)"), srcText.indexOf("export function renderInboxPage("));
    expect(section.length).toBeGreaterThan(1000);
    expect(section).not.toMatch(/\.reduce\(|\.filter\(|\+\+|\+= /);
  });
});
