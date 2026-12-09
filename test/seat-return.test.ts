import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { reopenSeatGates } from "../src/node-dispatch.js";
import { seatGate, seatReturnEtas } from "../src/metewright-adapter.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// gh-566: Metewright return-to-rotation ETAs — a seat marked out with a
// return estimate parks dependent work in dispatch_deferrals until the ETA
// (or an early live report) instead of failing or re-skipping every poll.
// A returned seat resumes claims without manual remediation.

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
let policyFile = "";
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-seat-return-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({
    dod: {}, enforcement: "observe",
    dispatch: {
      enabled: true,
      default_workspace: "underwright",
      workspaces: { "underwright/underwright": "underwright" },
      harness_order: ["claude"],
      reset_deferral: { threshold: 80, horizon_minutes: 60, urgent_below_priority: 2 },
    },
    dispatcher: { enabled: true, idle_minutes: 60 },
    model_routing: { enabled: true, default_tier: "standard", rules: [], models: {} },
    capacity: { metewright: { enabled: true, stale_after_minutes: 30 } },
  }));
  process.env.UNDERWRIGHT_POLICY = policyFile;
});
afterEach(() => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach(f => f());
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

type Backend = { name: string; open: () => Promise<any> };
const backends: Backend[] = [{
  name: "sqlite",
  open: async () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-seat-return-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store: any = new SqliteStore(join(dir, "store.db"));
    cleanup.push(() => store.close());
    return store;
  },
}];
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (PG_URL) backends.push({
  name: "postgres",
  open: async () => {
    const s = await PgStore.connect(PG_URL);
    await (s as any).sql`TRUNCATE seat_return_estimates, dispatch_deferrals, seat_states, observation_keys, outbox_events, tasks, jobs, events, claims, node_sessions, nodes, node_enrollments CASCADE`;
    cleanup.push(() => s.close());
    return s;
  },
});

const LAUNCH_POLICY = {
  allowed_task_types: ["launch-agent"] as const,
  workspace_ids: ["underwright"],
  repository_ids: [] as string[],
};

async function enrolled(store: any, name = "node") {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, LAUNCH_POLICY, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  return { ...issued, session };
}

async function attest(store: any, node: any) {
  const r = await store.putNodeCapabilities(node.token, node.session.session_id, 1, {
    protocol_version: 1,
    max_concurrency: 4,
    supported_operation_kinds: ["launch-agent"],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  expect(r.error).toBeUndefined();
}

const task = (over: Record<string, unknown> = {}) =>
  ({ title: "deferrable work", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1", ...over });

const seatObs = (state: string, returnsAt: string | null, key: string) => ({
  node: "metewright-host",
  observations: [{
    idempotency_key: key,
    observed_at: new Date().toISOString(),
    identity: { provider: "claude", account: "acct", seat: "seat-1", observer: { node: "metewright-host" } },
    signal: { type: "seat_state", facts: { state, ...(returnsAt ? { returns_at: returnsAt, confidence: "high" } : {}) } },
  }],
});

const seatEvents = async (store: any) =>
  (await store.listOutboxEvents({ after: 0, limit: 500 })).events.filter((e: any) => e.type.startsWith("seat."));

const future = (ms: number) => new Date(Date.now() + ms).toISOString();
const past = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("seatGate return-ETA semantics", () => {
  const now = Date.now();
  it("a dead seat past its ETA is retired evidence — the gate reopens", () => {
    const seats = [{ provider: "claude", state: "exhausted", observed_at: new Date(now).toISOString(), returns_at: past(60_000) }];
    expect(seatGate(seats, [], 30 * 60_000, now).size).toBe(0);
  });
  it("a dead seat with a future ETA still gates, and seatReturnEtas exposes the earliest return", () => {
    const seats = [{ provider: "claude", state: "exhausted", observed_at: new Date(now).toISOString(), returns_at: future(30 * 60_000) }];
    expect(seatGate(seats, [], 30 * 60_000, now).get("claude")?.state).toBe("exhausted");
    const etas = seatReturnEtas(seats, [{ provider: "claude", returns_at: future(30 * 60_000) }], 30 * 60_000, now);
    expect(etas.get("claude")).toBeTruthy();
  });
  it("a live seat releases the gate regardless of a stale estimate", () => {
    const seats = [
      { provider: "claude", state: "exhausted", observed_at: new Date(now).toISOString(), returns_at: future(30 * 60_000) },
      { provider: "claude", state: "available", observed_at: new Date(now).toISOString() },
    ];
    expect(seatGate(seats, [], 30 * 60_000, now).size).toBe(0);
    expect(seatReturnEtas(seats, [{ provider: "claude", returns_at: future(30 * 60_000) }], 30 * 60_000, now).size).toBe(0);
  });
});

describe("reopenSeatGates", () => {
  it("restores attested quota for the named harnesses only", () => {
    const raw = JSON.stringify({ harnesses: [
      { id: "claude", quota: { state: "available" } },
      { id: "kimi", quota: { state: "exhausted", resets_at: future(60_000) } },
    ] });
    const overlaid = JSON.stringify({ harnesses: [
      { id: "claude", quota: { state: "exhausted", resets_at: future(30 * 60_000) } },
      { id: "kimi", quota: { state: "exhausted", resets_at: future(60_000) } },
    ] });
    const open = JSON.parse(reopenSeatGates(overlaid, raw, new Set(["claude"])));
    expect(open.harnesses[0].quota.state).toBe("available");
    expect(open.harnesses[1].quota.state).toBe("exhausted");
    expect(reopenSeatGates(overlaid, raw, new Set())).toBe(overlaid);
  });
});

describe.each(backends)("seat return ETA ($name)", (backend) => {
  it("persists the estimate and emits seat.returning on a down seat with an ETA", async () => {
    const store = await backend.open();
    const eta = future(30 * 60_000);
    await store.ingestObservations(seatObs("exhausted", eta, "k1"));
    const rows = await store.nodeQuery("SELECT * FROM seat_return_estimates", []);
    expect(rows).toHaveLength(1);
    expect(String(rows[0].returns_at)).toContain(eta.slice(0, 16));
    expect(rows[0].confidence).toBe("high");
    // Baseline sighting emits no transition event, but the ETA still fires
    // seat.returning — the estimate is the informative signal.
    const events = await seatEvents(store);
    expect(events.map((e: any) => e.type)).toEqual(["seat.returning"]);
    expect(events[0].payload.returns_at).toBe(eta);
  });

  it("a live report clears the estimate and emits seat.returned", async () => {
    const store = await backend.open();
    await store.recordSeatState({ provider: "claude", account: "acct", seat: "seat-1", node: "metewright-host", state: "exhausted" });
    await store.ingestObservations(seatObs("exhausted", future(30 * 60_000), "k-live"));
    expect((await seatEvents(store)).map((e: any) => e.type)).toEqual(["seat.returning"]);
    await store.ingestObservations(seatObs("available", null, "k-live2"));
    const types = (await seatEvents(store)).map((e: any) => e.type);
    expect(types).toEqual(["seat.returning", "seat.recovered", "seat.returned"]);
    expect(await store.nodeQuery("SELECT COUNT(*) c FROM seat_return_estimates", [])).toEqual([{ c: 0 }]);
  });

  it("a down seat with an ETA defers dependent work instead of failing it", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    const eta = future(30 * 60_000);
    await store.ingestObservations(seatObs("exhausted", eta, "k-def"));
    const t = await store.createTask(task());

    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.empty).toBe(true);
    expect(leased.match.skipped.deferred_seat_return).toBe(1);
    const parked = await store.nodeQuery("SELECT * FROM dispatch_deferrals WHERE task_id=?", [t.id]);
    expect(parked).toHaveLength(1);
    expect(parked[0].harness).toBe("claude");
    expect(String(parked[0].defer_until)).toContain(eta.slice(0, 16));
    expect(parked[0].reason).toContain("seat_return:claude");
    expect((await store.nodeQuery("SELECT 1 x FROM events WHERE action='deferred_seat_return' AND entity_id=?", [t.id]))[0].x).toBe(1);
    // And it stays parked — no busy-spin, no job formed.
    const again = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(again.empty).toBe(true);
    expect(await store.nodeQuery("SELECT COUNT(*) c FROM jobs WHERE task_id=?", [t.id])).toEqual([{ c: 0 }]);
  });

  it("a seat without an ETA leaves work un-deferred (ordinary no_harness skip)", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(seatObs("exhausted", null, "k-noeta"));
    await store.createTask(task());
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.empty).toBe(true);
    expect(leased.match.skipped.no_harness).toBe(1);
    expect(await store.nodeQuery("SELECT COUNT(*) c FROM dispatch_deferrals", [])).toEqual([{ c: 0 }]);
  });

  it("urgent priorities are not parked on seat ETAs", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(seatObs("exhausted", future(30 * 60_000), "k-urg"));
    await store.createTask(task({ priority: 1 }));
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.empty).toBe(true);
    expect(leased.match.skipped.deferred_seat_return).toBeUndefined();
    expect(await store.nodeQuery("SELECT COUNT(*) c FROM dispatch_deferrals", [])).toEqual([{ c: 0 }]);
  });

  it("an early return releases the deferral and the task dispatches", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(seatObs("exhausted", future(30 * 60_000), "k-early"));
    const t = await store.createTask(task());
    expect((await store.pollNodeJob(node.token, node.session.session_id, 0)).empty).toBe(true);

    await store.ingestObservations(seatObs("available", null, "k-early2"));
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.task_id).toBe(t.id);
    expect(await store.nodeQuery("SELECT COUNT(*) c FROM dispatch_deferrals WHERE task_id=?", [t.id])).toEqual([{ c: 0 }]);
    expect((await store.nodeQuery("SELECT 1 x FROM events WHERE action='deferral_expired' AND entity_id=?", [t.id]))[0].x).toBe(1);
  });

  it("ETA passage reopens the gate — the parked task dispatches on schedule", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(seatObs("exhausted", future(30 * 60_000), "k-pass"));
    const t = await store.createTask(task());
    expect((await store.pollNodeJob(node.token, node.session.session_id, 0)).empty).toBe(true);

    // Simulate the return time arriving (test-time clock).
    await store.nodeQuery("UPDATE seat_return_estimates SET returns_at=?", [past(1000)]);
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.task_id).toBe(t.id);
    expect(await store.nodeQuery("SELECT COUNT(*) c FROM dispatch_deferrals WHERE task_id=?", [t.id])).toEqual([{ c: 0 }]);
  });

  it("a revised ETA shifts the parked deferral", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    const eta1 = future(30 * 60_000);
    const eta2 = future(45 * 60_000);
    await store.ingestObservations(seatObs("exhausted", eta1, "k-rev1"));
    const t = await store.createTask(task());
    expect((await store.pollNodeJob(node.token, node.session.session_id, 0)).empty).toBe(true);

    await store.ingestObservations(seatObs("exhausted", eta2, "k-rev2"));
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.empty).toBe(true);
    const parked = await store.nodeQuery("SELECT defer_until FROM dispatch_deferrals WHERE task_id=?", [t.id]);
    expect(String(parked[0].defer_until)).toContain(eta2.slice(0, 16));
    expect((await store.nodeQuery("SELECT 1 x FROM events WHERE action='deferral_revised' AND entity_id=?", [t.id]))[0].x).toBe(1);
  });

  it("seat ETAs are visible on the board", async () => {
    const store = await backend.open();
    const eta = future(30 * 60_000);
    await store.ingestObservations(seatObs("exhausted", eta, "k-board"));
    const board = await store.board();
    const seat = board.seats.find((s: any) => s.provider === "claude" && s.seat === "seat-1");
    expect(seat.state).toBe("exhausted");
    expect(String(seat.returns_at)).toContain(eta.slice(0, 16));
    expect(seat.confidence).toBe("high");
  });
});
