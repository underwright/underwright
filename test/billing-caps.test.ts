// gh-489: per-request-billing harness cost guards — daily invocation caps
// from dispatcher.billing_daily_caps, durable billing_usage counter, cap
// crossing audit row, observed-exhaustion overlay gating dispatch like quota,
// and the billing class stamped at attestation.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { mergeObservedQuota } from "../src/node-dispatch.js";
import { quotaAllows } from "../src/node-protocol.js";
import { attestHarnesses, PER_REQUEST_BILLING_HARNESSES } from "../src/node-config.js";
import { getDispatcherPolicy } from "../src/policy.js";
import type { IStore } from "../src/istore.js";

const POLICY = `/tmp/uw-billing-policy-${process.pid}.json`;
writeFileSync(POLICY, JSON.stringify({ schema_version: 1, dispatcher: { enabled: true, billing_daily_caps: { "perplexity-agent": 2 } } }));
process.env.UNDERWRIGHT_POLICY = POLICY;

type Backend = { name: string; open: () => Promise<IStore & { billingUsedToday?: any; billingCharge?: any }> };
const backends: Backend[] = [{
  name: "sqlite",
  open: async () => {
    const db = `/tmp/uw-billing-${process.pid}-${Math.random().toString(36).slice(2)}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    return new SqliteStore(db) as any;
  },
}];
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
if (PG_URL) backends.push({
  name: "postgres",
  open: async () => {
    const s = await PgStore.connect(PG_URL);
    await (s as any).sql`TRUNCATE billing_usage, events`;
    return s as any;
  },
});

describe("policy", () => {
  it("parses billing_daily_caps, dropping non-positive entries", () => {
    expect(getDispatcherPolicy().billing_daily_caps).toEqual({ "perplexity-agent": 2 });
    expect(getDispatcherPolicy({ dispatcher: { billing_daily_caps: { x: 0, y: "3", z: "junk" } } } as any).billing_daily_caps)
      .toEqual({ y: 3 });
  });
});

describe("attestation billing class", () => {
  it("stamps billing=per_request on known metered harnesses", () => {
    const config = attestHarnesses({ harnesses: { "perplexity-agent": { executable: "/bin/true" }, codex: { executable: "/bin/true" } } } as any);
    const hs = (config.inventory as any).harnesses;
    expect(hs.find((h: any) => h.id === "perplexity-agent").billing).toBe("per_request");
    expect(hs.find((h: any) => h.id === "codex").billing).toBeUndefined();
    expect(PER_REQUEST_BILLING_HARNESSES.has("pplx")).toBe(true);
  });
});

describe.each(backends)("billing counter + cap gate ($name)", (backend) => {
  let store: any;
  beforeEach(async () => { store = await backend.open(); });
  afterEach(() => { try { store.close?.(); } catch {} });

  it("charges persist in the store across reopen (sqlite)", async () => {
    if (backend.name !== "sqlite") return;
    const db = `/tmp/uw-billing-persist-${process.pid}.db`;
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
    const first = new SqliteStore(db);
    expect(await first.billingUsedToday("perplexity-agent")).toBe(0);
    await first.billingCharge("perplexity-agent");
    expect(await first.billingUsedToday("perplexity-agent")).toBe(1);
    first.close();
    const reopened = new SqliteStore(db);
    expect(await reopened.billingUsedToday("perplexity-agent")).toBe(1);
    reopened.close();
  });

  it("crossing the cap logs exactly one billing_cap audit row", async () => {
    await store.billingCharge("perplexity-agent"); // 1 of 2
    await store.billingCharge("perplexity-agent"); // 2 of 2 — crossing
    await store.billingCharge("other-harness");    // uncapped — no event
    const rows = await store.nodeQuery("SELECT * FROM events WHERE action='billing_cap'", []);
    expect(rows).toHaveLength(1);
    // events.data is TEXT on SQLite and jsonb (already parsed) on Postgres.
    const data = typeof rows[0].data === "string" ? JSON.parse(rows[0].data) : rows[0].data;
    expect(data).toMatchObject({ cap: 2, used: 2 });
  });

  it("a capped harness merges as exhausted so quotaAllows gates it", async () => {
    const observed = await (store as any).observedExhaustedProviders();
    expect(observed.has("perplexity-agent")).toBe(false); // under cap
    await store.billingCharge("perplexity-agent");
    await store.billingCharge("perplexity-agent");
    const capped = await (store as any).observedExhaustedProviders();
    expect(capped.get("perplexity-agent")?.state).toBe("exhausted");
    const merged = JSON.parse(mergeObservedQuota(
      JSON.stringify({ harnesses: [{ id: "perplexity-agent", installed: true, auth_status: "ready" }] }),
      capped,
    ));
    expect(quotaAllows(merged.harnesses[0].quota)).toBe(false);
    // resets_at is the next UTC midnight — after it the gate opens again.
    expect(Date.parse(merged.harnesses[0].quota.resets_at)).toBeGreaterThan(Date.now());
  });
});
