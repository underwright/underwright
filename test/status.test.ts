// gh-601: `underwright status` — pure fault rules (buildStatus) and the
// IStore.opsReadout contract on both backends (postgres when
// UNDERWRIGHT_TEST_DATABASE_URL is set).
import { describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import type { IStore } from "../src/istore.js";
import { buildStatus, collectStatus, dorComplete, formatStatus, gatedStatus, STATUS_SECTIONS, type StatusInputs } from "../src/status.js";
import { parseSchedule } from "../src/schedule-policy.js";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const iso = (minsAgo: number) => new Date(NOW - minsAgo * 60_000).toISOString();

function inputs(over: Partial<StatusInputs> = {}): StatusInputs {
  return {
    now: NOW,
    nodes: [{ id: "n1", name: "yoga", state: "approved", liveness: "online", poll_liveness: "polling", last_seen_at: iso(1), last_poll_at: iso(1), last_heartbeat_age_ms: 60_000 }],
    jobs: [],
    tasks: [{ id: "t1", status: "open", unfinished_blockers: [] }],
    intake: [{ id: "t1", status: "open", estimate: "S", ac_ids: '["a"]' } as any],
    seats: [],
    schedule: { entries: [], last: {} },
    ha: { mode: "none" },
    ...over,
  };
}

describe("buildStatus fault rules", () => {
  it("healthy inputs → ok, six sections", () => {
    const r = buildStatus(inputs());
    expect(r.ok).toBe(true);
    expect(Object.keys(r.sections)).toEqual([...STATUS_SECTIONS]);
    expect(formatStatus(r)).toMatch(/status: ok$/);
  });

  it("silent node (stale last_seen_at) is a nodes fault", () => {
    const r = buildStatus(inputs({ nodes: [{ id: "n1", name: "yoga", state: "approved", liveness: "offline", poll_liveness: "offline", last_seen_at: iso(45), last_heartbeat_age_ms: 45 * 60_000 }] }));
    expect(r.ok).toBe(false);
    expect(r.faults).toEqual(["nodes: node yoga silent 45m > 10m"]);
  });

  it("heartbeating but poll-silent node is a wedge fault; revoked nodes are ignored", () => {
    const r = buildStatus(inputs({ nodes: [
      { id: "n1", name: "a", state: "approved", liveness: "online", poll_liveness: "silent", last_seen_at: iso(1), last_poll_at: iso(20) },
      { id: "n2", name: "b", state: "revoked", liveness: "revoked", poll_liveness: "unknown", last_seen_at: iso(9999) },
    ] }));
    expect(r.faults).toEqual([expect.stringMatching(/^nodes: node a heartbeating but poll-silent 20m/)]);
  });

  it("open work with zero dispatchable is a dispatch fault (DoR gate + deps)", () => {
    const r = buildStatus(inputs({
      tasks: [{ id: "a", status: "open" }, { id: "b", status: "open", unfinished_blockers: ["x"] }],
      intake: [{ id: "a", status: "open", estimate: "", ac_ids: "[]" } as any, { id: "b", status: "open", estimate: "M", ac_ids: ["k"] } as any],
    }));
    expect(r.faults).toEqual(["dispatch: 0 dispatchable of 2 open (untriaged=1, dep_blocked=1)"]);
    expect(r.sections.dispatch).toMatchObject({ dor_complete: 1, untriaged: 1, dep_blocked: 1, dispatchable: 0 });
  });

  it("dorComplete mirrors estimate<>'' AND ac_ids<>'[]'", () => {
    expect(dorComplete({ estimate: "S", ac_ids: '["a"]' } as any)).toBe(true);
    expect(dorComplete({ estimate: "S", ac_ids: "[]" } as any)).toBe(false);
    expect(dorComplete({ estimate: "", ac_ids: ["a"] } as any)).toBe(false);
  });

  it("schedule entry with no firing in 2× interval is a fault; never-fired too", () => {
    const entries = parseSchedule([
      { name: "groom", interval: "1h", action: { type: "node_health" } },
      { name: "health", interval: "10m", action: { type: "node_health" } },
      { name: "fresh", interval: "1h", action: { type: "node_health" } },
    ]);
    const r = buildStatus(inputs({ schedule: { entries, last: {
      groom: { slot: "s", fired_at: iso(150), status: "done" },
      health: null,
      fresh: { slot: "s", fired_at: iso(30), status: "done" },
    } } }));
    expect(r.faults).toEqual([
      "schedule: groom last fired 150m ago (> 2× 60m interval)",
      "schedule: health has never fired",
    ]);
    expect((r.sections.schedule as any).entries.find((e: any) => e.name === "fresh").freshness).toBe("fresh");
  });

  it("fenced HA member is an ha fault naming the member", () => {
    const r = buildStatus(inputs({ ha: { mode: "ha", ready: false, instance_id: "b", holder_id: "a", generation: 4, epoch: 3, lease_expires_at: iso(-1), reason: "epoch 3 != generation 4", source: "db" } }));
    expect(r.faults).toEqual(["ha: writes fenced on b (epoch 3 != generation 4)"]);
    expect(r.sections.ha.writes_fenced).toBe(true);
  });

  it("gatedStatus marks other sections unknown and still faults on the fence", () => {
    const r = gatedStatus({ mode: "ha", ready: false, instance_id: "b", holder_id: "a", generation: 2, lease_expires_at: iso(-1), source: "gate" }, {}, NOW);
    expect(r.ok).toBe(false);
    expect(r.sections.nodes.status).toBe("unknown");
    expect(formatStatus(r)).toMatch(/\[FAULT\] ha .*FENCED/);
  });

  it("jobs rollup counts outcome_reason over the window only", () => {
    const job = (id: string, status: string, finMins: number, reason: string | null) => ({ id, task_id: null, agent_id: "x", type: "node", status, target_node_id: null, outcome_reason: reason, created_at: iso(finMins + 1), started_at: iso(finMins + 1), finished_at: iso(finMins) });
    const r = buildStatus(inputs({ jobs: [
      job("1", "failed", 10, "quota_exhausted"), job("2", "failed", 20, "quota_exhausted"), job("3", "failed", 30, "lease_lost"),
      job("4", "done", 5, null), job("5", "failed", 60 * 30, "exit_nonzero"),
      { ...job("6", "running", 0, null), finished_at: null },
    ] }));
    expect(r.sections.jobs).toMatchObject({ running: 1, done: 1, failed: 3, outcome_reasons: { quota_exhausted: 2, lease_lost: 1 } });
  });
});

type Backend = { name: string; open: () => Promise<IStore> };
const backends: Backend[] = [{
  name: "sqlite",
  open: async () => {
    const db = `/tmp/uw-status-${process.pid}-${Math.random().toString(36).slice(2)}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    return new SqliteStore(db) as any;
  },
}];
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (PG_URL) backends.push({
  name: "postgres",
  open: async () => {
    const s = await PgStore.connect(PG_URL);
    await (s as any).sql`TRUNCATE seat_states, jobs, events CASCADE`;
    return s as any;
  },
});

describe.each(backends)("opsReadout + collectStatus ($name)", ({ open }) => {
  it("returns active + finished jobs and seat rows through the IStore contract", async () => {
    const store = await open();
    try {
      await store.submitJob({ agent_id: "w", type: "test", command: "true" });
      await store.submitJob({ agent_id: "w", type: "test", command: "true" });
      const leased: any = await (store as any).nextJob("w");
      await (store as any).finishJob(leased.id, "failed", "", "w", leased.lease_token);
      await (store as any).recordSeatState({ provider: "anthropic", account: "a", seat: "s1", node: "n", state: "available", actor: "t" });

      const r = await store.opsReadout();
      expect(r.jobs.map(j => j.status).sort()).toEqual(["failed", "queued"]);
      expect(r.seats).toEqual([expect.objectContaining({ provider: "anthropic", account_key: "a", seat: "s1", node: "n", state: "available" })]);

      const report = buildStatus(await collectStatus(store as any));
      expect(report.sections.jobs).toMatchObject({ queued: 1, failed: 1, outcome_reasons: { unspecified: 1 } });
      expect(report.sections.seats).toMatchObject({ total: 1, fresh: 1 });
    } finally {
      await store.close();
    }
  });
});
