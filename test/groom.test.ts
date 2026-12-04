// gh-84: groom phase — lifecycle metadata, DoR exit gate, cadence producer, escalation.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { connectFreshPg } from "./helpers/pg-fresh.js";
import type { Policy } from "../src/policy.js";
import { createScheduler } from "../src/scheduler.js";
import {
  DEFAULT_GROOM_DOR, GROOM_DUTIES, groomCandidates, groomDuties, groomEscalation, groomExitGate, groomSettings,
  groomTaskSpec, needsGroom, parseAcChecklist,
} from "../src/groom.js";

const pol = (extra: Record<string, unknown> = {}): Policy => ({ dod: {}, enforcement: "observe", ...extra } as Policy);

describe("groom phase metadata (groom-phase)", () => {
  it("defaults the groom stage on for feature-ish types and off for meta types", () => {
    const p = pol();
    for (const t of ["feature", "bug", "tdd", "architecture", "docs", undefined, "custom-type"]) expect(needsGroom(t, p)).toBe(true);
    for (const t of ["review", "groom", "triage", "retro"]) expect(needsGroom(t, p)).toBe(false);
  });

  it("lets policy override per type, via default, and switch the lifecycle off", () => {
    const p = pol({ lifecycle: { pipelines: { docs: { groom: false }, review: { groom: true }, default: { groom: false } } } });
    expect(needsGroom("docs", p)).toBe(false);
    expect(needsGroom("review", p)).toBe(true);
    expect(needsGroom("custom-type", p)).toBe(false); // unknown types follow pipelines.default
    expect(needsGroom("feature", p)).toBe(true);      // known types keep their default
    expect(needsGroom("feature", pol({ lifecycle: { enabled: false } }))).toBe(false);
  });

  it("reads settings from lifecycle.groom, falling back to sdlc.grooming / watch.unblock / defaults", () => {
    expect(groomSettings(pol())).toEqual({
      enabled: true, stale_days: 14, blocked_reeval_hours: 24, max_per_run: 10, escalate_to: "human", dor: DEFAULT_GROOM_DOR,
    });
    const legacy = groomSettings(pol({ sdlc: { grooming: { stale_open_days: 7 } }, watch: { unblock: { stale_hours: 6, escalate_to: "ops" } } }));
    expect(legacy).toMatchObject({ stale_days: 7, blocked_reeval_hours: 6, escalate_to: "ops" });
    const dor = { require_type: true };
    const explicit = groomSettings(pol({ dor, lifecycle: { groom: { stale_days: 3, blocked_reeval_hours: 2, max_per_run: 4, escalate_to: "lead" } } }));
    expect(explicit).toEqual({ enabled: true, stale_days: 3, blocked_reeval_hours: 2, max_per_run: 4, escalate_to: "lead", dor });
  });

  it("gates groom completion on the subject's DoR (exit gate), only for groom tasks", () => {
    const groom = { id: "g", type: "groom" };
    const raw = { id: "s", status: "open", type: "feature", estimate: "", ac_ids: [] };
    const ready = { id: "s", status: "open", type: "feature", estimate: "S", ac_ids: ["a"] };
    expect(groomExitGate(groom, [raw], pol())).toMatch(/groom exit gate \(DoR\): subject not ready: s \(.*acceptance criteria.*estimate/);
    // Legacy triage tasks are used as plain blockers — no exit gate for them.
    expect(groomExitGate({ id: "t", type: "triage" }, [raw], pol())).toBeNull();
    expect(groomExitGate(groom, [ready], pol())).toBeNull();
    expect(groomExitGate(groom, [{ ...raw, status: "done" }], pol())).toBeNull();
    expect(groomExitGate({ id: "f", type: "feature" }, [raw], pol())).toBeNull();
    expect(groomExitGate(groom, [raw], pol({ lifecycle: { enabled: false } }))).toBeNull();
    // Policy dor overrides the best-practice rule.
    expect(groomExitGate(groom, [raw], pol({ dor: { require_type: true } }))).toBeNull();
  });
});

describe("groom runbook (groom-duties)", () => {
  it("covers triage, dedupe, stale, blocked re-eval, split proposals and a decision record", () => {
    expect(GROOM_DUTIES.map(d => d.id)).toEqual(["triage", "dedupe", "stale", "blocked", "split", "decision"]);
    expect(groomDuties("untriaged").map(d => d.id)).toEqual(["triage", "dedupe", "split", "decision"]);
    expect(groomDuties("stale").map(d => d.id)).toEqual(["triage", "dedupe", "stale", "split", "decision"]);
    expect(groomDuties("blocked-reeval").map(d => d.id)).toEqual(["triage", "dedupe", "blocked", "split", "decision"]);
  });

  it("parses AC checklists from issue bodies", () => {
    const body = [
      "## Summary", "- not an ac",
      "## AC",
      "- `groom-phase`: pipeline stage", "- `tests`, `review`", "- [ ] Docs updated", "- dedupe: flag duplicates",
      "## Related", "- #64",
    ].join("\n");
    expect(parseAcChecklist(body)).toEqual(["groom-phase", "tests", "review", "docs-updated", "dedupe"]);
    expect(parseAcChecklist("## Acceptance criteria\n- [x] `a1` works")).toEqual(["a1"]);
    expect(parseAcChecklist("no headings")).toEqual([]);
    expect(parseAcChecklist(undefined)).toEqual([]);
  });

  it("builds an S-sized groom task whose ac_ids are the applicable duties", () => {
    const spec = groomTaskSpec({ id: "gh-9", title: "thing", description: "## AC\n- `x`: y", priority: 1, spec_ref: "https://github.com/o/r/issues/9" }, "stale", "groom-gh-9-abc");
    expect(spec).toMatchObject({ id: "groom-gh-9-abc", type: "groom", estimate: "S", priority: 1, spec_ref: "https://github.com/o/r/issues/9", created_by: "scheduler" });
    expect(spec.ac_ids).toEqual(["triage", "dedupe", "stale", "split", "decision"]);
    expect(spec.description).toMatch(/Reason: \*\*stale\*\*/);
    expect(spec.description).toMatch(/Suggested ac_ids parsed .*: x\./);
    expect(spec.description).toMatch(/Stale reclamation/);
    expect(spec.description).toMatch(/\(A\).*\(B\).*\(C\).*\(D\)/s);
  });
});

describe("groom candidates and escalation", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const row = (o: Record<string, unknown>) => ({
    id: "x", title: "t", status: "open", estimate: "S", ac_ids: '["a"]', spec_ref: null,
    updated_at: "2026-12-01 11:00:00", claimed_by: null, lease_expires: null, evidence_count: 0, ...o,
  }) as any;

  it("selects untriaged, blocked-past-re-eval, and stale tasks once each, skipping claimed and groom tasks", () => {
    const rows = [
      row({ id: "untriaged", estimate: "" }),
      row({ id: "untriaged-stale", ac_ids: "[]", updated_at: "2026-10-01 00:00:00" }),
      row({ id: "stale", updated_at: "2026-11-01 00:00:00" }),
      row({ id: "fresh" }),
      row({ id: "blocked-old", status: "blocked", updated_at: "2026-11-29T00:00:00Z" }),
      row({ id: "blocked-new", status: "blocked", updated_at: "2026-12-01T10:00:00Z" }),
      row({ id: "claimed", estimate: "", claimed_by: "a" }),
      row({ id: "groom-x-1", estimate: "" }),
      row({ id: "done", status: "done", estimate: "" }),
    ];
    const c = groomCandidates(rows, groomSettings(pol()), now);
    expect(c.map(x => [x.id, x.reason])).toEqual([
      ["untriaged", "untriaged"], ["untriaged-stale", "untriaged"], ["blocked-old", "blocked-reeval"], ["stale", "stale"],
    ]);
  });

  it("formats escalations with lettered options", () => {
    const body = groomEscalation({ groomTask: { id: "groom-1" }, subjects: [{ id: "gh-1", title: "Vague" }], reason: "two readings of scope" });
    expect(body).toMatch(/^Groom escalation: gh-1 "Vague" could not be groomed automatically \(groom task groom-1\)/);
    for (const l of ["A)", "B)", "C)", "D)"]) expect(body).toContain(l);
    expect(body).toMatch(/two readings of scope/);
    expect(body).toMatch(/stays unclaimable \(blocked by groom-1\)/);
  });
});

for (const backend of ["sqlite", "postgres"]) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} groom exit gate (groom-phase, subject-update)`, () => {
    let store: any;
    let dir: string;
    let oldPolicy: string | undefined;
    const u = () => randomUUID().slice(0, 8);
    const setPolicy = (p: unknown) => writeFileSync(process.env.UNDERWRIGHT_POLICY!, JSON.stringify(p));
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-groom-"));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
      setPolicy({ enforcement: "warn", lifecycle: { enabled: true }, dor: { require_ac_ids: true, require_estimate: true } });
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await connectFreshPg(process.env.DATABASE_URL!);
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    it("keeps the subject unclaimable until the groom task exits through the DoR gate", async () => {
      const groom = `groom-${u()}`, subject = `subj-${u()}`, agent = `claude@t-${u()}`;
      await store.createTask({ id: groom, title: "groom", type: "groom", estimate: "S", ac_ids: ["triage"] });
      await store.createTask({ id: subject, title: "raw", blocked_by: [groom] });
      expect(await store.claimTask(subject, "impl@x")).toMatchObject({ error: expect.stringMatching(/blocked by unfinished tasks/) });

      expect(await store.claimTask(groom, agent)).toMatchObject({ task_id: groom });
      await store.reportEvidence({ task_id: groom, agent_id: agent, kind: "review", output: "triaged", ac_ids: ["triage"] });
      const refused = await store.completeTask(groom, agent);
      expect(refused.error).toMatch(/groom exit gate \(DoR\).*acceptance criteria.*estimate/);
      expect((await store.getTask(groom)).status).toBe("claimed");

      await store.updateTask(subject, { estimate: "M", ac_ids: ["a1"] }, agent);
      expect(await store.completeTask(groom, agent)).toMatchObject({ completed: groom });
      expect(await store.claimTask(subject, "impl@x")).toMatchObject({ task_id: subject });
    });

    it("lifecycle.enabled false switches the exit gate off", async () => {
      setPolicy({ enforcement: "warn", lifecycle: { enabled: false } });
      const groom = `groom-${u()}`, subject = `subj-${u()}`, agent = `claude@t-${u()}`;
      await store.createTask({ id: groom, title: "groom", type: "groom", estimate: "S", ac_ids: ["triage"] });
      await store.createTask({ id: subject, title: "raw", blocked_by: [groom] });
      await store.claimTask(groom, agent);
      await store.reportEvidence({ task_id: groom, agent_id: agent, kind: "review", output: "ok", ac_ids: ["triage"] });
      expect(await store.completeTask(groom, agent)).toMatchObject({ completed: groom });
    });
  });
}

describe("groom cadence producer (cadence-producer, escalation)", () => {
  let dir: string;
  let oldPolicy: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "uw-groomp-"));
    oldPolicy = process.env.UNDERWRIGHT_POLICY;
    process.env.UNDERWRIGHT_POLICY = join(dir, "none.json");
  });
  afterEach(() => {
    if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
    else process.env.UNDERWRIGHT_POLICY = oldPolicy;
    rmSync(dir, { recursive: true, force: true });
  });

  const schedule = (action: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    pol({ schedule: [{ name: "groom", interval: "1h", action: { type: "groom", ...action } }], ...extra });
  const age = (store: SqliteStore, id: string, iso: string) =>
    (store as any).db.prepare("UPDATE tasks SET updated_at=? WHERE id=?").run(iso, id);

  it("enqueues groom tasks for untriaged, stale and blocked items, links them as blockers, and does not duplicate", async () => {
    const store = new SqliteStore(":memory:");
    store.createTask({ id: "gh-1", title: "raw idea", description: "## AC\n- `a1`: works" });
    store.createTask({ id: "gh-2", title: "old", estimate: "M", ac_ids: ["x"] });
    store.createTask({ id: "gh-3", title: "stuck", estimate: "S", ac_ids: ["x"] });
    store.setTaskStatus("gh-3", "blocked", "agent");
    store.createTask({ id: "gh-4", title: "docs raw", type: "docs" });
    store.createTask({ id: "gh-5", title: "fresh", estimate: "S", ac_ids: ["x"] });
    store.createTask({ id: "gh-6", title: "claimed raw", type: "feature" });
    (store as any).db.prepare("INSERT INTO claims (task_id, agent_id, lease_expires) VALUES ('gh-6','a@x','2999-01-01T00:00:00Z')").run();
    age(store, "gh-2", "2026-10-01 00:00:00");
    age(store, "gh-3", "2026-11-28 00:00:00");

    const now = Date.parse("2026-12-01T09:00:00Z");
    const sched = createScheduler(store, {
      policy: schedule({}, { lifecycle: { pipelines: { docs: { groom: false } } } }),
      now: () => now, onError: e => { throw e; },
    });
    await sched.tick(now);

    const outcome = JSON.parse(store.lastScheduleFiring("groom")!.detail!);
    expect(outcome.created).toHaveLength(3);
    expect(outcome).toMatchObject({ escalated: [], sent_to: "triage" });
    const groomOf = (id: string) => (store.getTask(id).blocked_by as string[]).find(b => b.startsWith("groom-"));
    for (const [id, reason, acs] of [
      ["gh-1", "untriaged", ["triage", "dedupe", "split", "decision"]],
      ["gh-2", "stale", ["triage", "dedupe", "stale", "split", "decision"]],
      ["gh-3", "blocked-reeval", ["triage", "dedupe", "blocked", "split", "decision"]],
    ] as const) {
      const gid = groomOf(id);
      expect(gid, id).toBeTruthy();
      const g = store.getTask(gid!);
      expect(g).toMatchObject({ type: "groom", estimate: "S", created_by: "scheduler", blocks: [id] });
      expect(g.ac_ids).toEqual(acs);
      expect(g.description).toContain(`Reason: **${reason}**`);
      expect(store.claimTask(id, "impl@x")).toMatchObject({ error: expect.stringMatching(/blocked by unfinished tasks/) });
    }
    expect(store.getTask("gh-1").description).toContain("a1");
    expect(store.getTask(groomOf("gh-1")!).description).toMatch(/Suggested ac_ids .*a1/);
    // Pipeline off, claimed, and fresh/triaged tasks are left alone.
    expect(groomOf("gh-4")).toBeUndefined();
    expect(groomOf("gh-5")).toBeUndefined();
    expect(groomOf("gh-6")).toBeUndefined();
    // The groom task itself is claimable (DoR-complete, light tier S).
    expect(store.claimTask(groomOf("gh-1")!, "claude@groomer")).toMatchObject({ task_id: groomOf("gh-1") });

    const audit = (store.auditLog(500) as any[]).filter(e => e.action === "groom_enqueued");
    expect(audit.map(e => e.entity_id).sort()).toEqual(["gh-1", "gh-2", "gh-3"]);
    expect(audit.every(e => e.actor === "scheduler")).toBe(true);
    const triage = store.inbox("triage") as any[];
    expect(triage).toHaveLength(1);
    expect(triage[0].body).toMatch(/enqueued 3 groom task\(s\)/);
    expect(triage[0].body).toMatch(/gh-1 raw idea \(missing: estimate, ac_ids\) → groom-gh-1-/);

    // Next window: candidates already have a pending groom task — no duplicates.
    await sched.tick(now + 3_600_000);
    expect(JSON.parse(store.lastScheduleFiring("groom")!.detail!).created).toEqual([]);
    expect((store.listTasks() as any[]).filter(t => t.id.startsWith("groom-"))).toHaveLength(3);
    store.close();
  });

  it("caps creation per firing and keeps report mode read-only", async () => {
    const store = new SqliteStore(":memory:");
    for (let i = 0; i < 4; i++) store.createTask({ id: `r-${i}`, title: `raw ${i}` });
    const now = Date.parse("2026-12-01T09:00:00Z");
    await createScheduler(store, { policy: schedule({ max_per_run: 2 }), now: () => now, onError: e => { throw e; } }).tick(now);
    expect(JSON.parse(store.lastScheduleFiring("groom")!.detail!)).toMatchObject({ candidates: 4, skipped: 2 });
    expect((store.listTasks() as any[]).filter(t => t.id.startsWith("groom-"))).toHaveLength(2);

    const ro = new SqliteStore(":memory:");
    ro.createTask({ id: "r", title: "raw" });
    await createScheduler(ro, { policy: schedule({ mode: "report" }), now: () => now, onError: e => { throw e; } }).tick(now);
    expect((ro.listTasks() as any[]).map(t => t.id)).toEqual(["r"]);
    expect((ro.inbox("triage") as any[])[0].body).toMatch(/1 task\(s\) need grooming\n- r raw \(missing: estimate, ac_ids\)/);
    store.close(); ro.close();
  });

  it("escalates an undecidable groom item to the human mailbox once, with lettered options; subject stays unclaimable", async () => {
    const store = new SqliteStore(":memory:");
    store.createTask({ id: "gh-7", title: "ambiguous" });
    let now = Date.parse("2026-12-01T09:00:00Z");
    const sched = createScheduler(store, { policy: schedule({}, { lifecycle: { groom: { escalate_to: "lead" } } }), now: () => now, onError: e => { throw e; } });
    await sched.tick(now);
    const gid = (store.getTask("gh-7").blocked_by as string[])[0];

    // Groomer cannot decide: blocked artifact + release, per the runbook.
    store.claimTask(gid, "claude@groomer");
    store.postArtifact({ task_id: gid, agent_id: "claude@groomer", kind: "blocked", title: "undecidable", content: "Two incompatible readings of scope" });
    store.releaseTask(gid, "claude@groomer");

    now += 3_600_000;
    await sched.tick(now);
    const out = JSON.parse(store.lastScheduleFiring("groom")!.detail!);
    expect(out.escalated).toEqual([gid]);
    const lead = (store.inbox("lead", false) as any[]).filter(m => m.from_agent === "scheduler");
    expect(lead).toHaveLength(1);
    expect(lead[0].body).toMatch(/^Groom escalation: gh-7 "ambiguous"/);
    expect(lead[0].body).toMatch(/Two incompatible readings of scope/);
    for (const l of ["A)", "B)", "C)", "D)"]) expect(lead[0].body).toContain(l);
    expect(store.listArtifacts(gid).some((a: any) => a.title === "Groom escalation")).toBe(true);
    expect(store.claimTask("gh-7", "impl@x")).toMatchObject({ error: expect.stringMatching(/blocked by unfinished tasks/) });

    // Not re-escalated on the next firing.
    now += 3_600_000;
    await sched.tick(now);
    expect(JSON.parse(store.lastScheduleFiring("groom")!.detail!).escalated).toEqual([]);
    expect((store.inbox("lead", false) as any[]).filter(m => m.from_agent === "scheduler")).toHaveLength(1);
    store.close();
  });
});
