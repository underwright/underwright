import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { pickResetDeferral } from "../src/node-dispatch.js";
import { getDispatchPolicy } from "../src/policy.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// gh-490: reset-window scheduling — a deferrable task routed to a seat at/over
// the dispatcher.reset_deferral threshold whose window resets inside the
// horizon parks in dispatch_deferrals until just after reset, instead of
// burning the seat's last sliver. Urgent priorities dispatch anyway.

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
let policyFile = "";
function setDispatch(overrides: Record<string, unknown>) {
  const p = JSON.parse(readFileSync(policyFile, "utf8"));
  p.dispatch = { ...p.dispatch, ...overrides };
  writeFileSync(policyFile, JSON.stringify(p));
}
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-deferral-policy-"));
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
  }));
  process.env.UNDERWRIGHT_POLICY = policyFile;
});
afterEach(() => {
  vi.useRealTimers();
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach(f => f());
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

type Backend = { name: string; open: () => Promise<any> };
const backends: Backend[] = [{
  name: "sqlite",
  open: async () => {
    const dir = mkdtempSync(join(tmpdir(), "uw-deferral-"));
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
    cleanup.push(() => s.close());
    await (s as any).sql`TRUNCATE dispatch_deferrals, seat_quota_windows, observation_keys, outbox_events, tasks, jobs, events, claims, nodes, node_enrollments CASCADE`;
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

/** Seed a quota window the way metewright ship does — through the ingest path. */
function quotaObs(provider: string, used: number, reset_at: string | null, key = "k1") {
  return {
    node: "metewright-host",
    observations: [{
      idempotency_key: key,
      observed_at: new Date().toISOString(),
      identity: { provider, account: "acct", seat: "seat-1", observer: { node: "metewright-host" } },
      signal: { type: "quota_usage", facts: { used, limit_kind: "tokens", ...(reset_at ? { reset_at } : {}) }, window: { duration: "5h" } },
    }],
  };
}

describe("policy", () => {
  it("parses dispatch.reset_deferral; absent block disables it", () => {
    expect(getDispatchPolicy().reset_deferral).toEqual({ threshold: 80, horizon_minutes: 60, urgent_below_priority: 2 });
    const disabled = getDispatchPolicy({ dispatch: { enabled: true } } as any).reset_deferral;
    expect(disabled.threshold).toBe(0);
    expect(disabled.urgent_below_priority).toBe(2);
  });
});

describe("pickResetDeferral", () => {
  const now = Date.now();
  const soon = new Date(now + 30 * 60_000).toISOString();
  it("picks the most-used window over threshold resetting inside the horizon", () => {
    expect(pickResetDeferral([{ percent_used: 90, reset_at: soon }, { percent_used: 95, reset_at: soon }], 80, 60 * 60_000, now)?.percent_used).toBe(95);
  });
  it("ignores under-threshold, expired, past-horizon, and reset-less rows", () => {
    const rows = [
      { percent_used: 50, reset_at: soon },
      { percent_used: 99, reset_at: new Date(now - 1000).toISOString() },
      { percent_used: 99, reset_at: new Date(now + 2 * 60 * 60_000).toISOString() },
      { percent_used: 99, reset_at: null },
    ];
    expect(pickResetDeferral(rows, 80, 60 * 60_000, now)).toBeNull();
  });
});

describe.each(backends)("reset-window deferral ($name)", (backend) => {
  it("ingests quota_usage into seat_quota_windows; other signals don't", async () => {
    const store = await backend.open();
    const r = await store.ingestObservations(quotaObs("claude", 91, new Date(Date.now() + 1800_000).toISOString()));
    expect(r.accepted).toBe(1);
    const rows = await store.nodeQuery("SELECT * FROM seat_quota_windows WHERE provider='claude'", []);
    expect(rows).toHaveLength(1);
    expect(rows[0].percent_used).toBe(91);
    expect(rows[0].window_key).toBe("5h/tokens");
    await store.ingestObservations({ node: "n", observations: [{ identity: { provider: "claude", seat: "seat-9" }, signal: { type: "seat_state", facts: { state: "available" } } }] });
    expect(await store.nodeQuery("SELECT CAST(COUNT(*) AS INTEGER) c FROM seat_quota_windows", [])).toEqual([{ c: 1 }]);
  });

  it("defers a deferrable task until the seat's reset", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    const resetAt = new Date(Date.now() + 30 * 60_000).toISOString();
    await store.ingestObservations(quotaObs("claude", 95, resetAt));
    const t = await store.createTask(task());

    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.empty).toBe(true);
    expect(leased.match.skipped.deferred_reset).toBe(1);
    const parked = await store.nodeQuery("SELECT * FROM dispatch_deferrals WHERE task_id=?", [t.id]);
    expect(parked).toHaveLength(1);
    expect(parked[0].harness).toBe("claude");
    expect(String(parked[0].defer_until)).toContain(resetAt.slice(0, 16));
    expect((await store.nodeQuery("SELECT 1 x FROM events WHERE action='deferred_reset' AND entity_id=?", [t.id]))[0].x).toBe(1);
  });

  it("urgent priority dispatches despite a constrained seat", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(quotaObs("claude", 95, new Date(Date.now() + 30 * 60_000).toISOString()));
    const t = await store.createTask(task({ priority: 1 }));

    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.empty).toBeUndefined();
    expect(leased.task_id).toBe(t.id);
    expect(await store.nodeQuery("SELECT CAST(COUNT(*) AS INTEGER) c FROM dispatch_deferrals", [])).toEqual([{ c: 0 }]);
  });

  it("seat under threshold dispatches without deferral", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(quotaObs("claude", 40, new Date(Date.now() + 30 * 60_000).toISOString()));
    const t = await store.createTask(task());
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.task_id).toBe(t.id);
    expect(await store.nodeQuery("SELECT CAST(COUNT(*) AS INTEGER) c FROM dispatch_deferrals", [])).toEqual([{ c: 0 }]);
  });

  it("release after reset: expired deferral clears and the task dispatches", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(quotaObs("claude", 95, new Date(Date.now() + 30 * 60_000).toISOString()));
    const t = await store.createTask(task());
    expect((await store.pollNodeJob(node.token, node.session.session_id, 0)).empty).toBe(true);

    // Window resets — the next observation reports the seat recovered.
    await store.ingestObservations(quotaObs("claude", 3, new Date(Date.now() + 5 * 3600_000).toISOString(), "k2"));
    // Force the parked deferral's deadline into the past (test-time reset).
    await store.nodeQuery("UPDATE dispatch_deferrals SET defer_until=? WHERE task_id=?", [new Date(Date.now() - 1000).toISOString(), t.id]);

    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.empty).toBeUndefined();
    expect(leased.task_id).toBe(t.id);
    expect(await store.nodeQuery("SELECT CAST(COUNT(*) AS INTEGER) c FROM dispatch_deferrals WHERE task_id=?", [t.id])).toEqual([{ c: 0 }]);
    expect((await store.nodeQuery("SELECT 1 x FROM events WHERE action='deferral_expired' AND entity_id=?", [t.id]))[0].x).toBe(1);
  });

  it.each(["urgent", "disabled"])("releases an existing park when %s", async (mode) => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(quotaObs("claude", 95, new Date(Date.now() + 600_000).toISOString()));
    const t = await store.createTask(task());
    expect((await store.pollNodeJob(node.token, node.session.session_id, 0)).empty).toBe(true);
    if (mode === "urgent") await store.updateTask(t.id, { priority: 1 }, "triager");
    else setDispatch({ reset_deferral: undefined });
    expect((await store.pollNodeJob(node.token, node.session.session_id, 0)).task_id).toBe(t.id);
    expect(await store.nodeQuery("SELECT * FROM dispatch_deferrals WHERE task_id=?", [t.id])).toHaveLength(0);
    const events = (await store.listOutboxEvents({ types: ["wait.resolved"] })).events;
    expect(events).toHaveLength(1);
    expect(events[0].task_id).toBe(t.id);
  });

  it("expires on simulated time without fresh quota evidence and publishes one wake event", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    const reset = Date.now() + 600_000;
    await store.ingestObservations(quotaObs("claude", 95, new Date(reset).toISOString()));
    const t = await store.createTask(task());
    expect((await store.pollNodeJob(node.token, node.session.session_id, 0)).empty).toBe(true);
    expect((await store.pollNodeJob(node.token, node.session.session_id, 0)).empty).toBe(true);
    expect((await store.listOutboxEvents({ types: ["wait.scheduled"] })).events).toHaveLength(1);
    vi.setSystemTime(reset + 1);
    await attest(store, node);
    expect((await store.pollNodeJob(node.token, node.session.session_id, 0)).task_id).toBe(t.id);
    const events = (await store.listOutboxEvents({ types: ["wait.resolved"] })).events;
    expect(events).toHaveLength(1);
    expect(events[0].task_id).toBe(t.id);
  });

  it("deferral disabled without the policy block", async () => {
    setDispatch({ reset_deferral: undefined });
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(quotaObs("claude", 99, new Date(Date.now() + 10 * 60_000).toISOString()));
    const t = await store.createTask(task());
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.task_id).toBe(t.id);
  });
});
