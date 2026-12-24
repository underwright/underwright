// gh-326: durable event outbox — store contract (SQLite always, Postgres when
// UNDERWRIGHT_TEST_DATABASE_URL points at a dedicated test database), the
// GET /events pull cursor, webhook delivery, and human_notify compatibility.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { createHmac } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { handleEventsHttp } from "../src/server.js";
import {
  deliverWebhooks, getWebhookSubscribers, matchesEventFilter, outboxEventType, webhookBackoffMs,
  type OutboxStore, type WebhookSubscriber,
} from "../src/outbox.js";
import type { IStore } from "../src/istore.js";

const POLICY = "/tmp/uw-outbox-policy.json";
const NO_POLICY = "/tmp/uw-outbox-no-policy.json";

async function allEvents(store: IStore) {
  return (await store.listOutboxEvents({ after: 0, limit: 500 })).events;
}

type Backend = {
  name: string; open: () => Promise<IStore>; atomicFail: (s: IStore, title: string) => Promise<void>;
  /** gh-352: a second handle on the same store, standing in for another control-plane replica. */
  peer: () => Promise<IStore>;
};

const backends: Backend[] = [{
  name: "sqlite",
  open: async () => {
    const db = `/tmp/uw-outbox-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    return new SqliteStore(db);
  },
  peer: async () => new SqliteStore(`/tmp/uw-outbox-${process.pid}.db`),
  atomicFail: async (s, title) => {
    const db = (s as any).db;
    expect(() => db.transaction(() => { (s as SqliteStore).createTask({ title }); throw new Error("boom"); })()).toThrow("boom");
  },
}];
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (PG_URL) backends.push({
  name: "postgres",
  open: async () => {
    const s = await PgStore.connect(PG_URL);
    // Dedicated test DB: reset outbox state and park leftover queued/running jobs so
    // nextJob() leases the job this suite submits.
    await (s as any).sql`TRUNCATE outbox_events, outbox_deliveries`;
    await (s as any).sql`UPDATE jobs SET status='failed', result='parked by outbox test' WHERE status IN ('queued','running')`;
    return s;
  },
  peer: async () => PgStore.connect(PG_URL),
  atomicFail: async (s, title) => {
    const sql = (s as any).sql;
    await expect(sql.begin(async (tx: any) => {
      const inner = new (PgStore as any)(tx) as PgStore;
      await inner.createTask({ title });
      throw new Error("boom");
    })).rejects.toThrow("boom");
  },
});

describe.each(backends)("outbox contract ($name)", (backend) => {
  let store: IStore;
  beforeEach(async () => { process.env.UNDERWRIGHT_POLICY = NO_POLICY; store = await backend.open(); });
  afterEach(async () => { await store.close(); });

  it("ac1: canonical lifecycle transitions each land one outbox row", async () => {
    const t = await store.createTask({ title: "outbox lifecycle", ac_ids: ["ac1"] });
    await store.claimTask(t.id, "agent-A");
    await store.releaseTask(t.id, "agent-A");
    await store.claimTask(t.id, "agent-A");
    await store.postArtifact({ task_id: t.id, agent_id: "agent-A", kind: "note", content: "hello" });
    await store.reportEvidence({ task_id: t.id, agent_id: "agent-A", kind: "test_run", exit_code: 0, ac_ids: ["ac1"] });
    await store.setTaskStatus(t.id, "blocked", "agent-A");
    await store.setTaskStatus(t.id, "in_review", "agent-A");
    const done = await store.completeTask(t.id, "agent-A");
    expect(done).not.toHaveProperty("error");
    const runner = `runner-${t.id}`; // targeted so stale queued jobs in a shared test DB are not leased
    const job = await store.submitJob({ agent_id: "agent-A", type: "test", command: "true", task_id: t.id, target_agent_id: runner } as any);
    const leased = await store.nextJob(runner, "host");
    expect(leased.id).toBe(job.id);
    await store.finishJob(leased.id, "done", "ok", runner, leased.lease_token);

    const evs = (await allEvents(store)).filter(e => e.task_id === t.id);
    const types = evs.map(e => e.type);
    expect(types).toEqual(expect.arrayContaining([
      "task.created", "task.claimed", "task.released", "artifact.posted", "evidence.reported",
      "task.blocked", "task.in_review", "task.completed", "job.dispatched", "job.started", "job.finished",
    ]));
    expect(types.filter(x => x === "task.claimed")).toHaveLength(2);
    // ids strictly ascending, unique event_ids, payload carries the audit action
    const ids = evs.map(e => e.id);
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    expect(new Set(evs.map(e => e.event_id)).size).toBe(evs.length);
    const created = evs.find(e => e.type === "task.created")!;
    expect(created).toMatchObject({ entity_type: "task", entity_id: t.id, task_id: t.id });
    expect(created.payload.action).toBe("created");
    const fin = evs.find(e => e.type === "job.finished")!;
    expect(fin).toMatchObject({ entity_type: "job", entity_id: job.id, task_id: t.id });
  });

  it("ac1: lease expiry emits task.released", async () => {
    const t = await store.createTask({ title: "lease" });
    await store.claimTask(t.id, "agent-X", -10);
    const before = await store.outboxHead();
    await store.sweepExpiredClaims();
    const evs = (await store.listOutboxEvents({ after: before })).events;
    expect(evs.map(e => e.type)).toEqual(["task.released"]);
    expect(evs[0].payload.action).toBe("lease_expired");
  });

  it("ac1: outbox row rolls back with a failed transaction", async () => {
    const head = await store.outboxHead();
    await backend.atomicFail(store, "rolled back");
    const evs = (await store.listOutboxEvents({ after: head })).events;
    expect(evs).toEqual([]);
    expect((await store.listTasks()).some((x: any) => x.title === "rolled back")).toBe(false);
  });

  it("ac2: cursor pagination is ordered and gapless; types filter applies", async () => {
    for (let i = 0; i < 5; i++) {
      const t = await store.createTask({ title: `page ${i}` });
      await store.claimTask(t.id, "agent-P");
    }
    const all = await allEvents(store);
    let after = 0; const seen: number[] = [];
    for (;;) {
      const page = await store.listOutboxEvents({ after, limit: 3 });
      if (!page.events.length) { expect(page.next_after).toBe(after); break; }
      seen.push(...page.events.map(e => e.id));
      expect(page.next_after).toBe(page.events.at(-1)!.id);
      after = page.next_after;
    }
    expect(seen).toEqual(all.map(e => e.id));
    const claims = (await store.listOutboxEvents({ types: ["task.claimed"] })).events;
    expect(claims).toHaveLength(5);
    expect(claims.every(e => e.type === "task.claimed")).toBe(true);
    expect(await store.outboxHead()).toBe(all.at(-1)!.id);
  });

  it("ac2: concurrent writers produce a gapless, strictly increasing cursor", async () => {
    const head = await store.outboxHead();
    await Promise.all(Array.from({ length: 12 }, (_, i) => store.createTask({ title: `concurrent ${i}` })));
    const ids = (await store.listOutboxEvents({ after: head, limit: 500 })).events.map(e => e.id);
    expect(ids).toHaveLength(12);
    expect(ids).toEqual(Array.from({ length: 12 }, (_, i) => ids[0] + i));
  });

  it("delivery state round-trips", async () => {
    expect(await store.getOutboxDelivery("sub")).toBeNull();
    const st = { subscriber: "sub", cursor: 7, attempts: 2, next_attempt_at: "2030-01-01T00:00:00.000Z",
      last_status: 503, last_error: "HTTP 503", delivered: 4, dead_lettered: 1 };
    await store.saveOutboxDelivery(st);
    expect(await store.getOutboxDelivery("sub")).toMatchObject(st);
    await store.saveOutboxDelivery({ ...st, cursor: 9, attempts: 0, next_attempt_at: null });
    expect(await store.getOutboxDelivery("sub")).toMatchObject({ cursor: 9, attempts: 0, next_attempt_at: null });
  });
});

describe.each(backends)("gh-352 multi-replica delivery ($name)", (backend) => {
  let store: IStore; let peer: IStore;
  beforeEach(async () => { process.env.UNDERWRIGHT_POLICY = NO_POLICY; store = await backend.open(); peer = await backend.peer(); });
  afterEach(async () => { await peer.close(); await store.close(); });
  const hook = (o: Partial<WebhookSubscriber> = {}): WebhookSubscriber =>
    ({ id: "hook", url: "http://hook.test/x", events: ["task.created"], secret_env: null, max_attempts: 3, from: "beginning", ...o });

  it("multi-replica-test: two concurrent passes deliver each event exactly once with a monotonic cursor", async () => {
    for (let i = 0; i < 12; i++) await store.createTask({ title: `replica ${i}` });
    const expected = (await store.listOutboxEvents({ after: 0, types: ["task.created"], limit: 500 })).events.map(e => e.event_id);
    const seen: string[] = []; const cursors: number[] = [];
    const fetchImpl = (async (_u: string, init: any) => {
      seen.push(init.headers["x-underwright-event-id"]);
      cursors.push((await store.getOutboxDelivery("hook"))?.cursor ?? 0);
      await new Promise(r => setTimeout(r, 5));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const skips: string[] = [];
    for (let round = 0; round < 8 && seen.length < expected.length; round++) {
      const reps = await Promise.all([
        deliverWebhooks(store, [hook()], { fetchImpl, owner: "replica-a", batch: 4 }),
        deliverWebhooks(peer, [hook()], { fetchImpl, owner: "replica-b", batch: 4 }),
      ]);
      for (const [r] of reps) if (r.skipped) skips.push(r.reason!);
    }
    expect(seen).toEqual(expected);                    // exactly once, in order
    expect(new Set(seen).size).toBe(seen.length);
    expect(skips.length).toBeGreaterThan(0);           // the loser of each race backed off
    expect(skips.every(r => r === "leased")).toBe(true);
    for (let i = 1; i < cursors.length; i++) expect(cursors[i]).toBeGreaterThanOrEqual(cursors[i - 1]);
    const st = await store.getOutboxDelivery("hook");
    expect(st).toMatchObject({ delivered: expected.length, lease_owner: null, lease_until: null });
  });

  it("overlapping default-owner passes do not deliver the same event", async () => {
    await store.createTask({ title: "overlap" });
    const seen: string[] = [];
    const fetchImpl = (async (_u: string, init: any) => {
      seen.push(init.headers["x-underwright-event-id"]);
      await new Promise(r => setTimeout(r, 10));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await Promise.all([
      deliverWebhooks(store, [hook()], { fetchImpl }),
      deliverWebhooks(peer, [hook()], { fetchImpl }),
    ]);
    expect(seen).toHaveLength(1);
  });

  it("does not POST after losing its lease while reading a page", async () => {
    await store.createTask({ title: "delayed read" });
    let clock = Date.parse("2031-01-01T00:00:00Z");
    let calls = 0;
    const original = store.listOutboxEvents.bind(store);
    store.listOutboxEvents = async q => {
      const page = await original(q);
      clock += 120_000;
      const init = (await peer.getOutboxDelivery("hook"))!;
      expect(await peer.acquireOutboxLease(init, {
        owner: "replica-b", now: new Date(clock).toISOString(), until: new Date(clock + 60_000).toISOString(),
      })).not.toBeNull();
      return page;
    };
    const fetchImpl = (async () => { calls++; return new Response(null, { status: 204 }); }) as unknown as typeof fetch;
    const [report] = await deliverWebhooks(store, [hook()], { fetchImpl, owner: "replica-a", now: () => new Date(clock) });
    expect(calls).toBe(0);
    expect(report.lease_lost).toBe(true);
    expect(await peer.getOutboxDelivery("hook")).toMatchObject({ cursor: 0, lease_owner: "replica-b" });
  });

  it("subscriber-lease: a live foreign lease is skipped; an expired one is taken over", async () => {
    await store.createTask({ title: "crashed replica" });
    const T = new Date("2031-01-01T00:00:00Z").getTime();
    const iso = (ms: number) => new Date(T + ms).toISOString();
    const init = { subscriber: "hook", cursor: 0, attempts: 0, next_attempt_at: null, last_status: null, last_error: null, delivered: 0, dead_lettered: 0 };
    expect(await store.acquireOutboxLease(init, { owner: "crashed", now: iso(0), until: iso(60_000) })).not.toBeNull();
    const calls: string[] = [];
    const fetchImpl = (async (_u: string, i: any) => { calls.push(i.headers["x-underwright-event-id"]); return new Response(null, { status: 200 }); }) as unknown as typeof fetch;
    let [r] = await deliverWebhooks(peer, [hook()], { fetchImpl, owner: "replica-b", now: () => new Date(T + 30_000) });
    expect(r).toMatchObject({ skipped: true, reason: "leased", delivered: 0 });
    expect(calls).toHaveLength(0);
    [r] = await deliverWebhooks(peer, [hook()], { fetchImpl, owner: "replica-b", now: () => new Date(T + 61_000) });
    expect(r).toMatchObject({ delivered: 1 });
    expect(r.skipped).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("monotonic-cursor: a stale lease holder cannot save, and the cursor never regresses", async () => {
    const T = new Date("2031-01-01T00:00:00Z").getTime();
    const iso = (ms: number) => new Date(T + ms).toISOString();
    const init = { subscriber: "hook", cursor: 5, attempts: 0, next_attempt_at: null, last_status: null, last_error: null, delivered: 0, dead_lettered: 0 };
    const a = { owner: "replica-a", now: iso(0), until: iso(1_000) };
    expect(await store.acquireOutboxLease(init, a)).toMatchObject({ cursor: 5, lease_owner: "replica-a" });
    // replica-b cannot take a live lease
    expect(await peer.acquireOutboxLease(init, { owner: "replica-b", now: iso(500), until: iso(10_000) })).toBeNull();
    // the holder can advance but not regress
    expect(await store.saveOutboxDelivery({ ...init, cursor: 8 }, { ...a, now: iso(100) })).toBe(true);
    expect(await store.saveOutboxDelivery({ ...init, cursor: 6 }, { ...a, now: iso(200) })).toBe(false);
    // lease lapses; replica-b takes over and advances
    const b = { owner: "replica-b", now: iso(5_000), until: iso(10_000) };
    expect(await peer.acquireOutboxLease(init, b)).toMatchObject({ cursor: 8, lease_owner: "replica-b" });
    expect(await peer.saveOutboxDelivery({ ...init, cursor: 9 }, b)).toBe(true);
    // the stale holder's write (even with a higher cursor) is refused
    expect(await store.saveOutboxDelivery({ ...init, cursor: 50 }, { ...a, now: iso(5_100) })).toBe(false);
    // an unleased writer cannot overwrite a live lease, nor (once released) regress the cursor
    expect(await store.saveOutboxDelivery({ ...init, cursor: 50 })).toBe(false);
    await store.releaseOutboxLease("hook", "replica-a");  // not the holder: no-op
    expect(await store.getOutboxDelivery("hook")).toMatchObject({ cursor: 9, lease_owner: "replica-b" });
    await peer.releaseOutboxLease("hook", "replica-b");
    expect(await store.saveOutboxDelivery({ ...init, cursor: 3 })).toBe(false);
    expect(await store.getOutboxDelivery("hook")).toMatchObject({ cursor: 9, lease_owner: null });
  });

  it("lease lost mid-pass: the pass stops without overwriting the new holder's state", async () => {
    for (let i = 0; i < 3; i++) await store.createTask({ title: `steal ${i}` });
    const T = new Date("2031-01-01T00:00:00Z").getTime();
    let clock = T;
    const fetchImpl = (async () => {
      // While replica-a's POST is in flight its lease lapses and replica-b takes it.
      clock += 120_000;
      const init = { subscriber: "hook", cursor: 0, attempts: 0, next_attempt_at: null, last_status: null, last_error: null, delivered: 0, dead_lettered: 0 };
      expect(await peer.acquireOutboxLease(init, { owner: "replica-b", now: new Date(clock).toISOString(), until: new Date(clock + 60_000).toISOString() })).not.toBeNull();
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const [r] = await deliverWebhooks(store, [hook()], { fetchImpl, owner: "replica-a", now: () => new Date(clock), leaseMs: 60_000 });
    expect(r).toMatchObject({ lease_lost: true, delivered: 1 });
    expect(await store.getOutboxDelivery("hook")).toMatchObject({ cursor: 0, lease_owner: "replica-b" });
  });
});

describe("gh-352 store-parity: SQLite migration", () => {
  // v14 is a DB already upgraded by main's gh-558/gh-560 migration: the lease
  // migration must run after it (v15), not share its version number.
  it.each([13, 14])("adds lease columns to an existing outbox_deliveries table at user_version %i and keeps its rows usable", async (from) => {
    const db = `/tmp/uw-outbox-mig-${process.pid}-${from}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    let s = new SqliteStore(db);
    const raw = (s as any).db;
    raw.exec("ALTER TABLE outbox_deliveries DROP COLUMN lease_owner; ALTER TABLE outbox_deliveries DROP COLUMN lease_until;");
    raw.prepare("INSERT INTO outbox_deliveries (subscriber, cursor, updated_at) VALUES ('legacy', 4, '2030-01-01T00:00:00Z')").run();
    raw.exec(`PRAGMA user_version = ${from};`);
    s.close();
    s = new SqliteStore(db);
    try {
      expect(s.getOutboxDelivery("legacy")).toMatchObject({ cursor: 4, lease_owner: null, lease_until: null });
      const init = { subscriber: "legacy", cursor: 0, attempts: 0, next_attempt_at: null, last_status: null, last_error: null, delivered: 0, dead_lettered: 0 };
      const lease = { owner: "r", now: "2031-01-01T00:00:00.000Z", until: "2031-01-01T00:01:00.000Z" };
      expect(s.acquireOutboxLease(init, lease)).toMatchObject({ cursor: 4, lease_owner: "r" });
      expect((s as any).db.pragma("user_version", { simple: true })).toBe(16);
    } finally { s.close(); }
  });
});

describe("outbox mapping", () => {
  it("maps audit actions to canonical event types", () => {
    expect(outboxEventType("task", "status:done")).toBe("task.completed");
    expect(outboxEventType("task", "unblocked")).toBe("task.unblocked");
    expect(outboxEventType("task", "renewed")).toBeNull();
    expect(outboxEventType("job", "cancelled")).toBe("job.finished");
    expect(outboxEventType("wait", "resolved")).toBe("wait.resolved");
    expect(outboxEventType("lock", "claimed")).toBeNull();
  });
  it("filters support exact, prefix and wildcard", () => {
    expect(matchesEventFilter(["task.*"], "task.claimed")).toBe(true);
    expect(matchesEventFilter(["task.*"], "job.started")).toBe(false);
    expect(matchesEventFilter(["*"], "job.started")).toBe(true);
    expect(matchesEventFilter(["job.finished"], "job.finished")).toBe(true);
  });
  it("backoff is exponential and bounded", () => {
    expect([1, 2, 3].map(n => webhookBackoffMs(n))).toEqual([5_000, 10_000, 20_000]);
    expect(webhookBackoffMs(40)).toBe(15 * 60_000);
  });
  it("reads subscribers from webhooks and integrations.webhooks", () => {
    const subs = getWebhookSubscribers({
      webhooks: [{ id: "a", url: "https://a.example/h", events: ["task.*"], secret_env: "A_SECRET" }, { url: "ftp://bad" }],
      integrations: { webhooks: { b: { url: "https://b.example/h", from: "beginning" }, c: { url: "https://c.example", enabled: false } } },
    } as any);
    expect(subs.map(s => s.id)).toEqual(["a", "b"]);
    expect(subs[0]).toMatchObject({ events: ["task.*"], secret_env: "A_SECRET", from: "latest" });
    expect(subs[1]).toMatchObject({ events: ["*"], secret_env: null, from: "beginning" });
  });
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; base: string }> {
  const server = createServer(handler);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
  return { server, base: `http://127.0.0.1:${(server.address() as any).port}` };
}

describe("GET /events endpoint", () => {
  let store: SqliteStore; let server: Server; let base: string;
  const TOKEN = "s3cret-token";
  beforeEach(async () => {
    process.env.UNDERWRIGHT_POLICY = NO_POLICY;
    const db = `/tmp/uw-outbox-http-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    store = new SqliteStore(db);
    ({ server, base } = await listen((req, res) => { void handleEventsHttp(store, req, res, TOKEN); }));
  });
  afterEach(async () => { await new Promise(r => server.close(r)); store.close(); });
  const get = (path: string, token: string | null = TOKEN) =>
    fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  it("ac2: requires the bearer token", async () => {
    expect((await get("/events", null)).status).toBe(401);
    expect((await get("/events", "wrong")).status).toBe(401);
    expect((await get("/events")).status).toBe(200);
  });

  it("ac2: paginates in order with next_after and filters by types", async () => {
    for (let i = 0; i < 4; i++) { const t = store.createTask({ title: `h${i}` }); store.claimTask(t.id, "a"); }
    let after = 0; const ids: number[] = []; const types: string[] = [];
    for (;;) {
      const body: any = await (await get(`/events?after=${after}&limit=3`)).json();
      ids.push(...body.events.map((e: any) => e.id)); types.push(...body.events.map((e: any) => e.type));
      if (!body.has_more) break;
      after = body.next_after;
    }
    expect(ids).toHaveLength(8);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(8);
    const filtered: any = await (await get(`/events?types=task.claimed`)).json();
    expect(filtered.events).toHaveLength(4);
    expect(filtered.events.every((e: any) => e.type === "task.claimed")).toBe(true);
    const multi: any = await (await get(`/events?types=task.claimed,task.created&after=${ids[3]}`)).json();
    expect(multi.events.map((e: any) => e.id)).toEqual(ids.slice(4));
  });

  it("ac2: rejects malformed parameters", async () => {
    expect((await get("/events?after=-1")).status).toBe(400);
    expect((await get("/events?limit=abc")).status).toBe(400);
    expect((await get("/events?limit=0")).status).toBe(400);
  });
});

describe("webhook delivery", () => {
  let store: SqliteStore;
  beforeEach(() => {
    process.env.UNDERWRIGHT_POLICY = NO_POLICY;
    const db = `/tmp/uw-outbox-wh-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    store = new SqliteStore(db);
  });
  afterEach(() => store.close());
  const sub = (o: Partial<WebhookSubscriber> = {}): WebhookSubscriber =>
    ({ id: "hook", url: "http://hook.test/x", events: ["*"], secret_env: "HOOK_SECRET", max_attempts: 3, from: "beginning", ...o });

  it("ac3: signs deliveries with HMAC and event id headers over real HTTP", async () => {
    const got: { headers: any; raw: string }[] = [];
    const { server, base } = await listen((req, res) => {
      let raw = ""; req.on("data", c => raw += c); req.on("end", () => { got.push({ headers: req.headers, raw }); res.writeHead(204).end(); });
    });
    try {
      const t = store.createTask({ title: "signed" });
      store.claimTask(t.id, "a");
      const reps = await deliverWebhooks(store, [sub({ url: `${base}/hook`, events: ["task.claimed"] })], { env: { HOOK_SECRET: "k" } });
      expect(reps[0].delivered).toBe(1);
      expect(got).toHaveLength(1);
      const body = JSON.parse(got[0].raw);
      expect(body).toMatchObject({ type: "task.claimed", task_id: t.id });
      expect(got[0].headers["x-underwright-event-id"]).toBe(body.event_id);
      expect(got[0].headers["x-underwright-signature-256"]).toBe(`sha256=${createHmac("sha256", "k").update(got[0].raw).digest("hex")}`);
      expect((store.getOutboxDelivery("hook"))!.cursor).toBe(body.id);
      // nothing new → nothing resent
      expect((await deliverWebhooks(store, [sub({ url: `${base}/hook`, events: ["task.claimed"] })], { env: { HOOK_SECRET: "k" } }))[0].delivered).toBe(0);
    } finally { await new Promise(r => server.close(r)); }
  });

  it("ac3: retries 5xx and network errors with backoff, then succeeds in order", async () => {
    const t = store.createTask({ title: "retry" });
    let clock = new Date("2030-01-01T00:00:00Z");
    const outcomes: Array<number | "net"> = [503, "net", 200];
    const calls: string[] = [];
    const fetchImpl = (async (_url: string, init: any) => {
      calls.push(init.headers["x-underwright-event-id"]);
      const o = outcomes.shift() ?? 200;
      if (o === "net") throw new Error("ECONNREFUSED");
      return new Response(null, { status: o });
    }) as unknown as typeof fetch;
    const s = sub({ events: ["task.created"], max_attempts: 5 });
    let [r] = await deliverWebhooks(store, [s], { fetchImpl, now: () => clock });
    expect(r).toMatchObject({ delivered: 0 });
    let st = store.getOutboxDelivery("hook")!;
    expect(st).toMatchObject({ attempts: 1, last_status: 503, cursor: 0 });
    expect(new Date(st.next_attempt_at!).getTime() - clock.getTime()).toBe(5_000);
    // before the backoff elapses the subscriber is skipped
    [r] = await deliverWebhooks(store, [s], { fetchImpl, now: () => clock });
    expect(r.skipped).toBe(true);
    clock = new Date(clock.getTime() + 5_000);
    await deliverWebhooks(store, [s], { fetchImpl, now: () => clock });
    st = store.getOutboxDelivery("hook")!;
    expect(st).toMatchObject({ attempts: 2, last_error: "ECONNREFUSED" });
    expect(new Date(st.next_attempt_at!).getTime() - clock.getTime()).toBe(10_000);
    clock = new Date(clock.getTime() + 10_000);
    [r] = await deliverWebhooks(store, [s], { fetchImpl, now: () => clock });
    expect(r.delivered).toBe(1);
    expect(new Set(calls).size).toBe(1); // same event retried, same event id
    expect(store.getOutboxDelivery("hook")).toMatchObject({ attempts: 0, next_attempt_at: null, delivered: 1 });
    expect(store.getOutboxDelivery("hook")!.cursor).toBe((store.listOutboxEvents({ types: ["task.created"] }).events.find(e => e.task_id === t.id))!.id);
  });

  it("ac3: non-retryable 4xx and exhausted retries dead-letter instead of wedging", async () => {
    store.createTask({ title: "a" }); store.createTask({ title: "b" });
    const fetchImpl = (async () => new Response(null, { status: 400 })) as unknown as typeof fetch;
    const [r] = await deliverWebhooks(store, [sub({ events: ["task.created"] })], { fetchImpl });
    expect(r).toMatchObject({ delivered: 0, dead_lettered: 2 });
    const always503 = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
    store.createTask({ title: "c" });
    let clock = new Date("2030-01-01T00:00:00Z");
    const s = sub({ events: ["task.created"], max_attempts: 2 });
    await deliverWebhooks(store, [s], { fetchImpl: always503, now: () => clock });
    clock = new Date(clock.getTime() + 60_000);
    const [r2] = await deliverWebhooks(store, [s], { fetchImpl: always503, now: () => clock });
    expect(r2.dead_lettered).toBe(1);
    expect(store.getOutboxDelivery("hook")).toMatchObject({ dead_lettered: 3, attempts: 0 });
  });

  it("ac3: a hung subscriber never blocks Store transactions", async () => {
    let release!: () => void;
    const hung = new Promise<void>(r => { release = r; });
    const fetchImpl = (async () => { await hung; return new Response(null, { status: 200 }); }) as unknown as typeof fetch;
    store.createTask({ title: "first" });
    const pending = deliverWebhooks(store, [sub()], { fetchImpl });
    // While delivery is in flight, mutations keep committing.
    const t = store.createTask({ title: "during delivery" });
    expect(store.claimTask(t.id, "a")).not.toHaveProperty("error");
    expect(store.listOutboxEvents({ types: ["task.claimed"] }).events.some(e => e.task_id === t.id)).toBe(true);
    release();
    await pending;
  });

  it("ac3: a pass respects its wall-clock budget so a slow subscriber cannot hog the loop", async () => {
    for (let i = 0; i < 5; i++) store.createTask({ title: `slow ${i}` });
    const fetchImpl = (async () => { await new Promise(r => setTimeout(r, 40)); return new Response(null, { status: 200 }); }) as unknown as typeof fetch;
    const [r] = await deliverWebhooks(store, [sub()], { fetchImpl, budgetMs: 60 });
    expect(r.delivered).toBeGreaterThan(0);
    expect(r.delivered).toBeLessThan(5);
    const [r2] = await deliverWebhooks(store, [sub()], { fetchImpl });
    expect(r.delivered + r2.delivered).toBe(5);
  });

  it("new 'latest' subscribers start at the head instead of replaying history", async () => {
    store.createTask({ title: "old" });
    const calls: unknown[] = [];
    const fetchImpl = (async (...a: unknown[]) => { calls.push(a); return new Response(null, { status: 200 }); }) as unknown as typeof fetch;
    await deliverWebhooks(store, [sub({ from: "latest" })], { fetchImpl });
    expect(calls).toHaveLength(0);
    store.createTask({ title: "new" });
    await deliverWebhooks(store, [sub({ from: "latest" })], { fetchImpl });
    expect(calls).toHaveLength(1);
  });
});

describe("ac4: human_notify compatibility", () => {
  it("legacy human_notify still fires alongside webhook subscribers", async () => {
    const received: any[] = [];
    const { server, base } = await listen((req, res) => {
      let raw = ""; req.on("data", c => raw += c); req.on("end", () => { received.push({ path: req.url, body: JSON.parse(raw) }); res.writeHead(200).end("{}"); });
    });
    const db = `/tmp/uw-outbox-hn-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    writeFileSync(POLICY, JSON.stringify({
      human_notify: { webhook_url: `${base}/legacy`, events: ["task_completed"] },
      webhooks: [{ id: "new", url: `${base}/new`, events: ["task.completed"], from: "beginning" }],
    }));
    process.env.UNDERWRIGHT_POLICY = POLICY;
    const store = new SqliteStore(db);
    try {
      const t = store.createTask({ title: "legacy notify", ac_ids: ["ac1"] });
      store.claimTask(t.id, "agent-L");
      store.reportEvidence({ task_id: t.id, agent_id: "agent-L", kind: "test_run", exit_code: 0, ac_ids: ["ac1"] });
      expect(store.completeTask(t.id, "agent-L")).not.toHaveProperty("error");
      const { loadPolicy } = await import("../src/policy.js");
      await deliverWebhooks(store, getWebhookSubscribers(loadPolicy()));
      for (let i = 0; i < 50 && received.length < 2; i++) await new Promise(r => setTimeout(r, 20));
      const legacy = received.find(r => r.path === "/legacy");
      expect(legacy?.body).toMatchObject({ event: "task_completed", task_id: t.id, agent_id: "agent-L" });
      const fresh = received.find(r => r.path === "/new");
      expect(fresh?.body).toMatchObject({ type: "task.completed", task_id: t.id });
    } finally {
      store.close(); process.env.UNDERWRIGHT_POLICY = NO_POLICY;
      await new Promise(r => server.close(r));
    }
  });
});
