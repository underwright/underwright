// gh-487: seat.* outbox events — Metewright observation ingest, seat_state
// transition classification, once-per-transition outbox emission, ship-retry
// dedup, and the POST /v1/observations HTTP surface. SQLite always; Postgres
// when UNDERWRIGHT_TEST_DATABASE_URL points at a dedicated test database.
import { describe, it, expect, beforeEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { rmSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { handleObservationsHttp } from "../src/server.js";
import { matchesEventFilter, outboxEventType } from "../src/outbox.js";
import { seatTransitionAction } from "../src/seat-states.js";
import type { IStore } from "../src/istore.js";

const seatObs = (over: Record<string, any> = {}) => ({
  schema_version: "metewright.observation.v1",
  idempotency_key: over.idempotency_key ?? `key-${Math.random().toString(36).slice(2)}`,
  observed_at: over.observed_at ?? new Date().toISOString(),
  identity: { provider: "claude", account: "acct-1", seat: "main", observer: { node: "minipc" }, ...(over.identity ?? {}) },
  signal: { type: "seat_state", facts: { state: "available", ...(over.facts ?? {}) }, ...(over.signal ?? {}) },
});

type Backend = { name: string; open: () => Promise<IStore> };
const backends: Backend[] = [{
  name: "sqlite",
  open: async () => {
    const db = `/tmp/uw-seats-${process.pid}-${Math.random().toString(36).slice(2)}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    return new SqliteStore(db);
  },
}];
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (PG_URL) backends.push({
  name: "postgres",
  open: async () => {
    const s = await PgStore.connect(PG_URL);
    await (s as any).sql`TRUNCATE seat_states, observation_keys, outbox_events, events`;
    return s;
  },
});

const seatEvents = async (store: IStore) =>
  (await store.listOutboxEvents({ after: 0, limit: 500 })).events.filter((e: any) => e.type.startsWith("seat."));

describe.each(backends)("seat events ($name)", (backend) => {
  let store: IStore;
  beforeEach(async () => { store = await backend.open(); });

  it("baseline sighting emits nothing; a degraded transition emits exactly one event", async () => {
    const r1 = await store.recordSeatState({ provider: "claude", account: "acct-1", seat: "main", node: "minipc", state: "available" });
    expect(r1.event).toBeNull();
    expect(await seatEvents(store)).toHaveLength(0);

    const r2 = await store.recordSeatState({ provider: "claude", account: "acct-1", seat: "main", node: "minipc", state: "exhausted" });
    expect(r2).toMatchObject({ prior: "available", state: "exhausted", event: "seat.exhausted" });
    const events = await seatEvents(store);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "seat.exhausted", entity_type: "seat", entity_id: "claude:acct-1:main:minipc" });
    expect(events[0].payload).toMatchObject({ provider: "claude", seat: "main", from_state: "available", to_state: "exhausted" });
  });

  it("steady state emits nothing; recovery emits seat.recovered", async () => {
    for (const s of ["available", "exhausted", "exhausted", "exhausted"] as const)
      await store.recordSeatState({ provider: "codex", seat: "s1", state: s });
    expect(await seatEvents(store)).toHaveLength(1); // one seat.exhausted
    await store.recordSeatState({ provider: "codex", seat: "s1", state: "available" });
    const events = await seatEvents(store);
    expect(events.map((e: any) => e.type)).toEqual(["seat.exhausted", "seat.recovered"]);
  });

  it("each degraded state maps to its own event type; unknown is never an event", async () => {
    for (const [state, type] of [["constrained", "seat.constrained"], ["expired", "seat.expired"], ["disabled", "seat.disabled"]] as const) {
      await store.recordSeatState({ provider: "kilo", seat: `k-${state}`, state: "available" });
      await store.recordSeatState({ provider: "kilo", seat: `k-${state}`, state });
    }
    expect((await seatEvents(store)).map((e: any) => e.type).sort())
      .toEqual(["seat.constrained", "seat.disabled", "seat.expired"]);
    // Sliding back to unknown — an uncertain read — emits nothing.
    await store.recordSeatState({ provider: "kilo", seat: "k-expired", state: "unknown" });
    // unknown -> available is a first meaningful read, not a recovery.
    await store.recordSeatState({ provider: "kilo", seat: "k-expired", state: "available" });
    expect(await seatEvents(store)).toHaveLength(3);
  });

  it("seat identity partitions transitions — same seat name on two nodes is independent", async () => {
    await store.recordSeatState({ provider: "claude", seat: "main", node: "a", state: "exhausted" });
    await store.recordSeatState({ provider: "claude", seat: "main", node: "b", state: "available" });
    expect(await seatEvents(store)).toHaveLength(0); // both baselines
    await store.recordSeatState({ provider: "claude", seat: "main", node: "b", state: "expired" });
    expect((await seatEvents(store)).map((e: any) => e.entity_id)).toEqual(["claude::main:b"]);
  });

  it("ingestObservations accepts a ship batch, dedups retries, and folds transitions", async () => {
    const batch = {
      schema_version: "metewright.observation-batch.v1", node: "minipc",
      observations: [
        seatObs({ idempotency_key: "k-avail" }),
        seatObs({ idempotency_key: "k-quota", signal: { type: "quota_usage", facts: { percent_used: 0.9 } } }),
        seatObs({ idempotency_key: "k-exh", facts: { state: "exhausted" } }),
      ],
    };
    const r1 = await store.ingestObservations(batch);
    expect(r1).toEqual({ accepted: 3, duplicates: 0, seat_events: 1 }); // baseline available + exhausted
    const r2 = await store.ingestObservations(batch); // ship retry: same keys
    expect(r2).toEqual({ accepted: 0, duplicates: 3, seat_events: 0 });
    const events = await seatEvents(store);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("seat.exhausted");
  });

  it("ignores seat_state signals with states outside the vocabulary", async () => {
    const r = await store.ingestObservations({
      observations: [seatObs({ idempotency_key: "k-bogus", facts: { state: "on_fire" } })],
    });
    expect(r).toEqual({ accepted: 1, duplicates: 0, seat_events: 0 });
    expect(await seatEvents(store)).toHaveLength(0);
  });

  it("gh-488: expired seats open exactly one seat-auth task; recovery auto-closes it", async () => {
    const authTasks = async () =>
      (await store.listTasks()).filter((t: any) => t.title === "seat-auth: codex/acct-1/main @ minipc");

    // First-sighting expired (no prior baseline) still opens the task.
    await store.recordSeatState({ provider: "codex", account: "acct-1", seat: "main", node: "minipc", state: "expired" });
    const opened = await authTasks();
    expect(opened).toHaveLength(1);
    expect(opened[0].status).toBe("open");
    const openedDetail = await store.getTask(opened[0].id);
    expect(openedDetail.description).toContain("codex login");
    expect(openedDetail.description).toContain("codex:acct-1:main:minipc");

    // Re-reporting expired never duplicates.
    await store.recordSeatState({ provider: "codex", account: "acct-1", seat: "main", node: "minipc", state: "expired" });
    await store.recordSeatState({ provider: "codex", account: "acct-1", seat: "main", node: "minipc", state: "expired" });
    expect(await authTasks()).toHaveLength(1);

    // Recovery closes it with an evidence artifact.
    await store.recordSeatState({ provider: "codex", account: "acct-1", seat: "main", node: "minipc", state: "available" });
    const closed = await authTasks();
    expect(closed[0].status).toBe("done");
    const artifacts = await store.listArtifacts(closed[0].id);
    expect(JSON.stringify(artifacts)).toContain("seat recovered");

    // Expired again → a new task opens (manual close does not latch).
    await store.recordSeatState({ provider: "codex", account: "acct-1", seat: "main", node: "minipc", state: "expired" });
    const reopened = await authTasks();
    expect(reopened).toHaveLength(2);
    expect(reopened.filter((t: any) => t.status === "done")).toHaveLength(1);
    expect(reopened.filter((t: any) => t.status !== "done")).toHaveLength(1);
  });

  it("gh-488: remediation tasks are per-identity — different seat, different task", async () => {
    await store.recordSeatState({ provider: "kilo", seat: "a", state: "expired" });
    await store.recordSeatState({ provider: "kilo", seat: "b", state: "expired" });
    const titles = (await store.listTasks()).map((t: any) => t.title);
    expect(titles).toContain("seat-auth: kilo/-/a");
    expect(titles).toContain("seat-auth: kilo/-/b");
    // Closing one leaves the other open.
    await store.recordSeatState({ provider: "kilo", seat: "a", state: "available" });
    const b = (await store.listTasks()).find((t: any) => t.title === "seat-auth: kilo/-/b");
    expect(b.status).toBe("open");
  });
});

describe("seat transition classifier", () => {
  it("maps the full matrix", () => {
    expect(seatTransitionAction(null, "available")).toBeNull();
    expect(seatTransitionAction("available", "available")).toBeNull();
    expect(seatTransitionAction("available", "exhausted")).toBe("exhausted");
    expect(seatTransitionAction("available", "constrained")).toBe("constrained");
    expect(seatTransitionAction("available", "expired")).toBe("expired");
    expect(seatTransitionAction("available", "disabled")).toBe("disabled");
    expect(seatTransitionAction("exhausted", "available")).toBe("recovered");
    expect(seatTransitionAction("constrained", "exhausted")).toBe("exhausted");
    expect(seatTransitionAction("exhausted", "unknown")).toBeNull();
    expect(seatTransitionAction("unknown", "available")).toBeNull();
  });

  it("dispatch maps seat actions to canonical outbox types", () => {
    expect(outboxEventType("seat", "exhausted")).toBe("seat.exhausted");
    expect(outboxEventType("seat", "recovered")).toBe("seat.recovered");
    expect(outboxEventType("seat", "seen")).toBeNull();
  });
});

describe("seat.* webhook filter", () => {
  it("matches like every other event family", () => {
    expect(matchesEventFilter(["seat.*"], "seat.exhausted")).toBe(true);
    expect(matchesEventFilter(["seat.*"], "task.blocked")).toBe(false);
    expect(matchesEventFilter(["*"], "seat.recovered")).toBe(true);
    expect(matchesEventFilter([], "seat.recovered")).toBe(false);
  });
});

describe("POST /v1/observations", () => {
  const listen = async (store: IStore, token?: string) => {
    const srv: Server = createServer((req: IncomingMessage, res: ServerResponse) =>
      void handleObservationsHttp(store, req, res, token));
    await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as any).port;
    return { srv, url: `http://127.0.0.1:${port}/v1/observations` };
  };
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("accepts a ship batch and reports counts", async () => {
    const db = `/tmp/uw-seat-http-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    const store = new SqliteStore(db);
    const { srv, url } = await listen(store);
    try {
      const res = await post(url, {
        schema_version: "metewright.observation-batch.v1", node: "minipc",
        observations: [seatObs({ idempotency_key: "h-1" }), seatObs({ idempotency_key: "h-2", facts: { state: "expired" } })],
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "ok", accepted: 2, seat_events: 1 });
      expect((await seatEvents(store))[0].type).toBe("seat.expired");
    } finally { srv.close(); (store as any).close?.(); }
  });

  it("rejects malformed envelopes, wrong methods, and missing auth", async () => {
    const db = `/tmp/uw-seat-http2-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    const store = new SqliteStore(db);
    const { srv, url } = await listen(store, "secret-token");
    try {
      expect((await fetch(url)).status).toBe(401); // auth precedes method check
      expect((await fetch(url, { headers: { authorization: "Bearer secret-token" } })).status).toBe(405);
      expect((await post(url, { schema_version: "metewright.observation-batch.v1" },
        { authorization: "Bearer secret-token" })).status).toBe(422);
      expect((await fetch(url, { method: "POST", headers: { authorization: "Bearer secret-token" }, body: "{bad json" })).status).toBe(400);
      expect((await post(url, { schema_version: "metewright.observation-batch.v1", observations: [] })).status).toBe(401);
      expect((await post(url, { schema_version: "metewright.observation-batch.v1", observations: [] },
        { authorization: "Bearer secret-token" })).status).toBe(200);
    } finally { srv.close(); (store as any).close?.(); }
  });
});
