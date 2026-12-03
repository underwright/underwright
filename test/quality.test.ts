// gh-316: defect lineage + quality-over-time — reopen detection produces a
// ledger event and quality debit, link_defect drives the injection metric,
// inferred links are visible but excluded until confirmed, and the quality
// section renders for the sprint deck.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import {
  buildQualityReport, defectRefsIn, inferDefectOrigins, renderQualitySection,
  type QualityReport,
} from "../src/quality.js";
import type { IStore } from "../src/istore.js";

const NO_POLICY = "/tmp/uw-quality-no-policy.json";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// tasks.created_at is second-precision (sqlite datetime('now')) while event
// timestamps are ms — a defect must be filed >1s after close to count as
// escaped / temporally-after in the inference window.
const nextSecond = () => sleep(1100);

type Backend = { name: string; open: () => Promise<IStore> };
const backends: Backend[] = [{
  name: "sqlite",
  open: async () => {
    const db = `/tmp/uw-quality-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    return new SqliteStore(db);
  },
}];
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (PG_URL) backends.push({
  name: "postgres",
  open: async () => {
    const s = await PgStore.connect(PG_URL);
    // Shared test DB: lineage tables are truncated; sprint-scoped assertions
    // use unique cluster names so foreign tasks cannot contaminate them.
    await (s as any).sql`TRUNCATE task_links, quality_marks, outbox_events, outbox_deliveries`;
    return s;
  },
});

async function doneTask(store: IStore, opts: { id?: string; cluster?: string; created_by?: string; actor?: string; agent?: string } = {}) {
  const t = await store.createTask({
    title: `task ${opts.id ?? "x"}`,
    ...(opts.id ? { id: opts.id } : {}),
    ...(opts.cluster ? { cluster: opts.cluster } : {}),
    ...(opts.created_by ? { created_by: opts.created_by } : {}),
  } as any);
  if (opts.agent) await store.claimTask(t.id, opts.agent);
  await store.setTaskStatus(t.id, "done", opts.actor ?? "github-sync");
  return t;
}

describe.each(backends)("gh-316 quality lineage ($name)", (backend) => {
  let store: IStore;
  beforeEach(async () => { process.env.UNDERWRIGHT_POLICY = NO_POLICY; store = await backend.open(); });
  afterEach(async () => { await store.close(); });

  it("ac-reopen: reopening a synced closed issue writes a reopened event + quality debit", async () => {
    const t = await doneTask(store, { cluster: `q-reopen-${backend.name}`, created_by: "alan", agent: "agent-A", actor: "github-sync" });
    // Sync observed the close → a later open is a real reopen, not a first close.
    expect(await store.issueSyncState(t.id)).toBe("closed");

    const mark = await store.recordReopen({ task_id: t.id, actor: "github-sync", source: "github-sync", detail: "issue reopened" });
    expect(mark.kind).toBe("reopen");
    expect(mark.classification).toBe("quality_debit");
    expect(mark.sprint).toBe(`q-reopen-${backend.name}`);
    expect(mark.curator).toBe("alan");
    expect(mark.agent_id).toBe("agent-A");

    // Ledger event: audit 'reopened' lands as canonical task.reopened outbox.
    const outbox = (await store.listOutboxEvents({ after: 0, limit: 500 })).events.filter((e: any) => e.task_id === t.id);
    expect(outbox.map((e: any) => e.type)).toContain("task.reopened");
    const task = await store.getTask(t.id);
    const reopenMarks = task.quality_marks.filter((m: any) => m.kind === "reopen");
    expect(reopenMarks).toHaveLength(1);
    expect(reopenMarks[0].escaped).toBe(1); // reopens are always post-close discoveries

    // Dedupe: the marker now reads 'reopened' so a repeated sync pass does
    // not double-debit.
    expect(await store.issueSyncState(t.id)).toBe("reopened");
  });

  it("ac-reopen: webhook reopen path is idempotent through the mark", async () => {
    const t = await doneTask(store, { actor: "github-sync" });
    const m1 = await store.recordReopen({ task_id: t.id, actor: "github-webhook", source: "github-webhook" });
    expect(m1.kind).toBe("reopen");
    // A second webhook for the same reopen is a caller decision — the store
    // records what it is told; issueSyncState reports 'reopened' so callers
    // skip re-recording.
    expect(await store.issueSyncState(t.id)).toBe("reopened");
  });

  it("ac-link_defect: attested defect link debits the origin sprint's injection rate", async () => {
    const sprint = `q-link-${backend.name}`;
    const origin = await doneTask(store, { cluster: sprint, created_by: "alan", agent: "agent-A" });
    await nextSecond(); // defect filed strictly after close → escaped
    const defect = await store.createTask({ title: "defect", created_by: "alan" });

    const link = await store.linkDefect({ task_id: defect.id, target_id: origin.id, actor: "alan" });
    expect(link.status).toBe("confirmed");
    expect(link.mark_id).toBeTruthy();

    const report: QualityReport = await store.qualityReport();
    const row = report.by_sprint.find((s) => s.sprint === sprint);
    expect(row).toBeTruthy();
    expect(row!.items_closed).toBe(1);
    expect(row!.defects_injected).toBe(1);
    expect(row!.injection_rate).toBeCloseTo(1);
    // Defect surfaced after the origin closed → escape, with time-to-discovery.
    expect(report.escapes.escaped).toBeGreaterThanOrEqual(1);
    expect(report.time_to_discovery_days.count).toBeGreaterThanOrEqual(1);

    // Idempotent: re-linking the same pair never double-debits.
    await store.linkDefect({ task_id: defect.id, target_id: origin.id, actor: "alan" });
    expect((await store.listQualityMarks(origin.id)).filter((m: any) => m.kind === "defect")).toHaveLength(1);
  });

  it("ac-link_defect: rejecting a confirmed link pulls its mark back out", async () => {
    const origin = await doneTask(store, { cluster: `q-rej-${backend.name}` });
    const defect = await store.createTask({ title: "defect" });
    await store.linkDefect({ task_id: defect.id, target_id: origin.id, actor: "alan" });
    expect((await store.listQualityMarks(origin.id))).toHaveLength(1);
    const r = await store.rejectTaskLink(defect.id, origin.id, "alan");
    expect(r.status).toBe("rejected");
    expect((await store.listQualityMarks(origin.id)).filter((m: any) => m.kind === "defect")).toHaveLength(0);
    const report = await store.qualityReport();
    expect(report.totals.defects).toBe(0);
  });

  it("ac-inferred: inferred links are visible but excluded from metrics until confirmed", async () => {
    const sprint = `q-inf-${backend.name}`;
    const origin = await doneTask(store, { cluster: sprint });
    await nextSecond();
    const defect = await store.createTask({ title: "bug", cluster: sprint, type: "bug" } as any);

    const link = await store.linkDefect({ task_id: defect.id, target_id: origin.id, provenance: "inferred", actor: "inference" });
    expect(link.status).toBe("suggested");
    expect(link.mark_id).toBeUndefined();
    expect((await store.listQualityMarks(origin.id))).toHaveLength(0);

    let report: QualityReport = await store.qualityReport();
    expect(report.totals.defects).toBe(0);
    const sugg = report.suggested_links.filter((l) => l.task_id === defect.id && l.target_id === origin.id);
    expect(sugg).toHaveLength(1);
    expect(sugg[0].provenance).toBe("inferred");
    // Visibly excluded: the rendered section lists it under unconfirmed.
    const section = renderQualitySection(report, { sprint });
    expect(section).toContain("Unconfirmed inferences");
    expect(section).toContain(`${defect.id} caused_by ${origin.id}`);

    const confirmed = await store.confirmTaskLink(defect.id, origin.id, "alan");
    expect(confirmed.status).toBe("confirmed");
    report = await store.qualityReport();
    expect(report.suggested_links.filter((l) => l.task_id === defect.id)).toHaveLength(0);
    expect(report.totals.defects).toBe(1);
  });

  it("ac-inferred: suggestDefectOrigins only writes suggestions, never marks", async () => {
    const sprint = `q-sugg-${backend.name}`;
    const origin = await doneTask(store, { cluster: sprint });
    await nextSecond();
    const defect = await store.createTask({ title: "bug", cluster: sprint } as any);
    const r = await store.suggestDefectOrigins(defect.id, "inference");
    expect(r.suggested).toContain(origin.id);
    const links = (await store.listTaskLinks(defect.id)).filter((l: any) => l.target_id === origin.id);
    expect(links).toHaveLength(1);
    expect(links[0].status).toBe("suggested");
    expect((await store.listQualityMarks())).toHaveLength(0);
  });

  it("ac-quality-section: renderQualitySection emits a sprint-deck section", async () => {
    const sprint = `q-deck-${backend.name}`;
    const origin = await doneTask(store, { cluster: sprint, created_by: "alan", agent: "agent-A" });
    await store.recordReopen({ task_id: origin.id, actor: "github-sync", source: "github-sync" });
    await nextSecond();
    const defect = await store.createTask({ title: "defect" });
    await store.linkDefect({ task_id: defect.id, target_id: origin.id, actor: "alan" });

    const report = await store.qualityReport();
    const section = renderQualitySection(report, { sprint });
    expect(section).toContain("## Quality");
    expect(section).toContain("| sprint | items closed | defects injected | injection rate | reopens | reopen rate |");
    expect(section).toContain(sprint);
    expect(section).toContain("injection rate");
    expect(section).toContain("reopen rate");
    expect(section).toContain("Time-to-discovery");
    expect(section).toContain("Escapes:");
    expect(section).toContain("by agent/harness");
    expect(section).toContain("by curator");
    expect(section).toContain("agent-A");
    expect(section).toContain("Top escaped defects:");
    expect(section).toContain(defect.id);
  });

  it("reclassify_mark removes a debit from metrics as scope expansion", async () => {
    const sprint = `q-scope-${backend.name}`;
    const origin = await doneTask(store, { cluster: sprint });
    const mark = await store.recordReopen({ task_id: origin.id, actor: "alan", source: "manual" });
    const r = await store.reclassifyMark(mark.id, "scope_expansion", "alan");
    expect(r.classification).toBe("scope_expansion");
    const report = await store.qualityReport();
    expect(report.totals.reopens).toBe(0);
    expect(report.excluded_marks.scope_expansion).toBe(1);
    expect(renderQualitySection(report)).toContain("scope expansion");
  });

  it("issue_sync markers: first close observed → next open is a reopen", async () => {
    // Agent completes; sync has never observed a close → 'unknown' (first
    // close wins the race, not a reopen).
    const t = await store.createTask({ title: "raced" });
    await store.claimTask(t.id, "agent-A");
    await store.setTaskStatus(t.id, "done", "agent-A");
    expect(await store.issueSyncState(t.id)).toBe("unknown");
    // Sync's own close (status:done by github-sync on a still-open task, or
    // an issue_closed marker) is observed → the next open is a reopen.
    const t2 = await store.createTask({ title: "closed-by-sync" });
    await store.setTaskStatus(t2.id, "done", "github-sync");
    expect(await store.issueSyncState(t2.id)).toBe("closed");
  });
});

// Pure-function coverage: parsing, inference candidates, report shaping.
describe("gh-316 quality helpers", () => {
  it("defectRefsIn parses origin attestations from issue bodies", () => {
    expect(defectRefsIn("Introduced by #123 in the refactor")).toEqual([{ targetId: "gh-123", match: "Introduced by #123" }]);
    expect(defectRefsIn("regression from #7")).toEqual([{ targetId: "gh-7", match: "regression from #7" }]);
    expect(defectRefsIn("fixed by #9; see also #10")).toEqual([]); // no attestation phrase
    expect(defectRefsIn(null)).toEqual([]);
  });

  it("inferDefectOrigins requires temporal adjacency + shared context", () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const closedAt = new Map<string, number>();
    const defect = { id: "d", status: "open", cluster: "s1", created_at: new Date(now).toISOString() };
    const near = { id: "near", status: "done", cluster: "s1" };
    const far = { id: "far", status: "done", cluster: "s1" };
    const noCtx = { id: "noctx", status: "done", cluster: "s2" };
    const open = { id: "still-open", status: "open", cluster: "s1" };
    closedAt.set("near", now - 2 * day);
    closedAt.set("far", now - 30 * day);
    closedAt.set("noctx", now - 1 * day);
    closedAt.set("still-open", now - 1 * day);
    expect(inferDefectOrigins(defect, [near, far, noCtx, open], closedAt)).toEqual(["near"]);
    // Ownership-path overlap is an alternative context signal.
    const owner = { id: "owner", status: "done", cluster: "s9", ownership: { paths: ["src/api/**"] } };
    closedAt.set("owner", now - day);
    const defectWithPaths = { ...defect, cluster: "other", ownership: { paths: ["src/api/users.ts"] } };
    expect(inferDefectOrigins(defectWithPaths, [owner, noCtx], closedAt)).toEqual(["owner"]);
  });

  it("buildQualityReport aggregates sprint, curator and agent axes separately", () => {
    const report = buildQualityReport({
      tasks: [
        { id: "a", status: "done", cluster: "s1", created_by: "curator1" },
        { id: "b", status: "done", cluster: "s1", created_by: "curator1" },
        { id: "c", status: "done", cluster: "s2", created_by: "curator2" },
        { id: "def", status: "open", cluster: null, created_by: "curator1" },
      ],
      events: [
        { entity_id: "a", action: "claimed", actor: "agent-A", created_at: "2026-01-01T00:00:00Z" },
        { entity_id: "a", action: "completed", actor: "agent-A", created_at: "2026-01-02T00:00:00Z" },
        { entity_id: "b", action: "completed", actor: "agent-B", created_at: "2026-01-02T00:00:00Z" },
        { entity_id: "c", action: "completed", actor: "agent-A", created_at: "2026-01-03T00:00:00Z" },
      ],
      marks: [
        { id: "m1", task_id: "a", kind: "reopen", classification: "quality_debit", sprint: "s1", curator: "curator1", agent_id: "agent-A", source_task_id: null, closed_at: "2026-01-02T00:00:00Z", escaped: 1, detail: "", created_by: "github-sync", created_at: "2026-01-05T00:00:00Z" },
        { id: "m2", task_id: "a", kind: "defect", classification: "quality_debit", sprint: "s1", curator: "curator1", agent_id: "agent-A", source_task_id: "def", closed_at: "2026-01-02T00:00:00Z", escaped: 1, detail: "", created_by: "alan", created_at: "2026-01-06T00:00:00Z" },
        { id: "m3", task_id: "c", kind: "reopen", classification: "scope_expansion", sprint: "s2", curator: "curator2", agent_id: "agent-A", source_task_id: null, closed_at: null, escaped: 0, detail: "", created_by: "alan", created_at: "2026-01-04T00:00:00Z" },
      ],
      links: [
        { task_id: "def", target_id: "a", type: "caused_by", provenance: "human-attested", status: "confirmed", confirmed_by: "alan", confirmed_at: "2026-01-06T00:00:00Z", detail: "", created_by: "alan", created_at: "2026-01-06T00:00:00Z" },
        { task_id: "x", target_id: "a", type: "caused_by", provenance: "inferred", status: "suggested", confirmed_by: null, confirmed_at: null, detail: "", created_by: "inference", created_at: "2026-01-07T00:00:00Z" },
      ],
      now: Date.parse("2026-01-10T00:00:00Z"),
    });
    const s1 = report.by_sprint.find((s) => s.sprint === "s1")!;
    expect(s1.items_closed).toBe(2);
    expect(s1.defects_injected).toBe(1);
    expect(s1.reopens).toBe(1);
    expect(s1.injection_rate).toBeCloseTo(0.5);
    expect(s1.reopen_rate).toBeCloseTo(0.5);
    // scope_expansion is not counted as a debit.
    expect(report.totals.reopens).toBe(1);
    expect(report.excluded_marks.scope_expansion).toBe(1);
    // Separate axes: curator1 has a reopen over 2 closed items.
    expect(report.reopen_rate.by_curator.curator1).toBeCloseTo(0.5);
    expect(report.reopen_rate.by_agent["agent-A"]).toBeCloseTo(1 / 2);
    expect(report.suggested_links).toHaveLength(1);
    expect(report.suggested_links[0].provenance).toBe("inferred");
    // ttd: m1 3d, m2 4d after close (nearest-rank p50 of two samples).
    expect(report.time_to_discovery_days.count).toBe(2);
    expect(report.time_to_discovery_days.mean).toBeCloseTo(3.5);
    expect(report.time_to_discovery_days.p50).toBeCloseTo(4);
    expect(report.escapes.escaped).toBe(2);
    expect(report.escapes.top[0].mark_id).toBe("m2"); // longest ttd first
  });
});
