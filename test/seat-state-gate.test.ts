import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { seatGate, buildFailureObservation, METEWRIGHT_SCHEMA } from "../src/metewright-adapter.js";
import { getMetewrightCapacityConfig } from "../src/metewright.js";
import { mergeObservedQuota } from "../src/node-dispatch.js";
import { quotaAllows } from "../src/node-protocol.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// gh-516: consume pushed seat_states in the quota gate — fresh seat states gate
// providers through observedExhaustedProviders (additive only), stale data is
// degraded mode (never gates), classified job failures export back as
// schema-valid failure_observation docs.

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
let policyFile = "";
function setMetewright(mw: unknown) {
  const p = JSON.parse(readFileSync(policyFile, "utf8"));
  if (mw === undefined) delete (p.capacity ?? {}).metewright;
  else p.capacity = { ...(p.capacity ?? {}), metewright: mw };
  writeFileSync(policyFile, JSON.stringify(p));
}
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-mw-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({
    dod: {}, enforcement: "observe",
    dispatch: { enabled: true, default_workspace: "underwright", workspaces: { "underwright/underwright": "underwright" }, harness_order: ["claude", "codex"] },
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
    const dir = mkdtempSync(join(tmpdir(), "uw-mw436-"));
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
    await (s as any).sql`TRUNCATE observation_journal, observation_keys, seat_states, seat_quota_windows, provider_quota, tasks, jobs, events, claims, node_sessions, nodes, node_enrollments CASCADE`;
    cleanup.push(() => s.close());
    return s;
  },
});

const LAUNCH_POLICY = { allowed_task_types: ["launch-agent"] as const, workspace_ids: ["underwright"], repository_ids: [] as string[] };
async function enrolled(store: any, name = "node") {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, LAUNCH_POLICY, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  return { ...issued, session };
}
const CAPS = { protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"],
  harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] };
async function attest(store: any, node: any) {
  expect((await store.putNodeCapabilities(node.token, node.session.session_id, 1, CAPS)).error).toBeUndefined();
}
const task = (over: Record<string, unknown> = {}) =>
  ({ title: "work", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1", ...over });
const seatObs = (provider: string, state: string, key: string, observed_at?: string) => ({
  observations: [{
    idempotency_key: key, observation_id: `obs-${key}`,
    observed_at: observed_at ?? new Date().toISOString(),
    identity: { provider, account: "acct", seat: "s1", observer: { node: "mw-host", harness: provider } },
    signal: { type: "seat_state", facts: { state } },
  }],
});

describe("metewright policy", () => {
  it("disabled without the block; enabled parses without a url (push-only)", () => {
    expect(getMetewrightCapacityConfig({ dod: {}, enforcement: "observe" } as any)).toBeNull();
    const c = getMetewrightCapacityConfig();
    expect(c?.enabled).toBe(true);
    expect(c?.stale_after_minutes).toBe(30);
    expect(c?.url).toBeNull();
  });
});

describe("seatGate", () => {
  const now = Date.now();
  const fresh = new Date(now - 60_000).toISOString();
  const stale = new Date(now - 60 * 60_000).toISOString();
  it("gates a provider whose fresh seat is dead", () => {
    expect(seatGate([{ provider: "claude", state: "exhausted", observed_at: fresh }], [], 30 * 60_000, now).has("claude")).toBe(true);
  });
  it("a fresh live seat ungates the provider", () => {
    const g = seatGate([
      { provider: "claude", state: "exhausted", observed_at: fresh },
      { provider: "claude", state: "available", observed_at: fresh },
    ], [], 30 * 60_000, now);
    expect(g.has("claude")).toBe(false);
  });
  it("stale dead seat never gates (degraded mode)", () => {
    expect(seatGate([{ provider: "claude", state: "exhausted", observed_at: stale }], [], 30 * 60_000, now).size).toBe(0);
  });
  it("carries the earliest future window reset", () => {
    const soon = new Date(now + 3600_000).toISOString();
    const later = new Date(now + 7200_000).toISOString();
    const g = seatGate([{ provider: "claude", state: "exhausted", observed_at: fresh }],
      [{ provider: "claude", reset_at: later }, { provider: "claude", reset_at: soon }], 30 * 60_000, now);
    expect(g.get("claude")?.resets_at).toBe(soon);
  });
});

describe("buildFailureObservation", () => {
  it("emits a schema-valid failure_observation deduped by job+class", () => {
    const o = buildFailureObservation({ provider: "codex", kind: "rate_limit", jobId: "job-1", seat: "s1", node: "box", excerpt: "hit your 5-hour limit" }) as any;
    expect(o.schema_version).toBe(METEWRIGHT_SCHEMA);
    expect(o.idempotency_key).toBe("uw-failure:job-1:rate_limited");
    expect(o.signal.type).toBe("failure_observation");
    expect(o.signal.facts.class).toBe("rate_limited");
    expect(o.identity.observer.node).toBe("box");
    expect(o.provenance.kind).toBe("observed-failure");
  });
});

describe.each(backends)("metewright adapter ($name)", (backend) => {
  it("fresh expired seat gates the harness off dispatch (ac1)", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(seatObs("claude", "expired", "mw1"));
    const t = await store.createTask(task());
    const polled = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(polled.empty).toBe(true);                 // claude gated, codex not attested → nothing
    expect(await store.observedExhaustedProviders()).toHaveProperty("size");
  });

  it("fresh available observation restores eligibility (ac2)", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    await store.ingestObservations(seatObs("claude", "expired", "mw2a"));
    expect((await store.observedExhaustedProviders()).has("claude")).toBe(true);
    await store.ingestObservations(seatObs("claude", "available", "mw2b"));
    expect((await store.observedExhaustedProviders()).has("claude")).toBe(false);
    const t = await store.createTask(task());
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(leased.task_id).toBe(t.id);
  });

  it("stale seat evidence never gates (ac4 degraded mode)", async () => {
    const store = await backend.open();
    const old = new Date(Date.now() - 2 * 3600_000).toISOString();
    await store.ingestObservations(seatObs("claude", "exhausted", "mw3", old));
    expect((await store.observedExhaustedProviders()).has("claude")).toBe(false);
  });

  it("adapter off: seat_states still ingest but never gate", async () => {
    setMetewright(undefined);
    const store = await backend.open();
    await store.ingestObservations(seatObs("claude", "exhausted", "mw4"));
    expect((await store.observedExhaustedProviders()).has("claude")).toBe(false);
  });

  it("quota-classified job failure posts a schema-valid observation (ac3)", async () => {
    const store = await backend.open();
    const node = await enrolled(store);
    await attest(store, node);
    const t = await store.createTask(task());
    const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
    await store.finishNodeJob(node.token, node.session.session_id, j.id, j.lease_token, "failed", "You've hit your 5-hour limit");

    const rows = await store.nodeQuery("SELECT * FROM observation_journal WHERE signal_type='failure_observation'", []);
    expect(rows).toHaveLength(1);
    const doc = JSON.parse(rows[0].doc);
    expect(doc.schema_version).toBe(METEWRIGHT_SCHEMA);
    expect(doc.signal.facts.class).toBe("rate_limited");
    expect(doc.idempotency_key).toContain(j.id);
    // re-export dedups on the key
    await store.ingestObservations({ observations: [doc] });
    expect((await store.nodeQuery("SELECT COUNT(*) c FROM observation_journal WHERE signal_type='failure_observation'", []))[0].c).toBe(1);
  });
});
