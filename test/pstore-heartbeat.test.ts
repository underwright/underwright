import { describe, expect, it } from "vitest";
import { PgStore } from "../src/pstore.js";

/** gh-611: heartbeat must be ONE statement — token check and nodes update in
 *  a single data-modifying CTE — so a burst of heartbeats costs one pool
 *  acquisition and one round trip each, not ~6. gh-797: that statement does
 *  not insert an events row; liveness is the nodes update. */
describe("PgStore nodeHeartbeat pool pressure", () => {
  const mkStore = () => {
    type Call = { query: string; tx: number; params: unknown[] };
    const calls: Call[] = [];
    let txDepth = 0;
    let begins = 0;
    const node = {
      id: "n1", name: "n1", state: "approved", policy_json: "{}",
      capabilities_json: "{}", capabilities_version: 3,
      capabilities_observed_at: null, session_epoch: "sess-1",
      session_expires_at: new Date(Date.now() + 60000).toISOString(),
      last_seen_at: null, last_poll_at: null, active_job_ids: null,
    };
    const sql: any = (strings: TemplateStringsArray, ...params: unknown[]) => {
      calls.push({ query: strings.join("?"), tx: txDepth, params });
      return Promise.resolve([]);
    };
    sql.unsafe = (query: string, params: unknown[] = []) => {
      calls.push({ query, tx: txDepth, params });
      if (query.startsWith("WITH t AS")) return Promise.resolve([node]);
      if (query.startsWith("SELECT * FROM nodes WHERE id=")) return Promise.resolve([node]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => {
      begins++; txDepth++;
      try { return await work(sql); }
      finally { txDepth--; }
    };
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    return { store, calls, begins: () => begins };
  };

  it("runs auth + update in ONE statement and does not write an audit row", async () => {
    const { store, calls, begins } = mkStore();
    const r = await store.nodeHeartbeat("uw_node_" + "a".repeat(64), "sess-1", { capabilities_version: 3, active_job_ids: ["j1"] });
    expect(r.node_id).toBe("n1");
    expect(begins()).toBe(0);
    expect(calls).toHaveLength(1);
    const q = calls[0].query;
    expect(q).toContain("UPDATE nodes n SET last_seen_at");
    expect(q).not.toContain("INSERT INTO events");
    expect(q).toContain("RETURNING n.*");
    expect(q).toContain("FROM node_tokens");
    // gh-279: the desired-build pin rides the same statement, no extra round trip.
    expect(q).toContain("FROM node_build_pin");
    expect(r.pinned_build).toBeNull();
  });

  it("consolidates the nodes writes into one UPDATE with guarded CASE sets", async () => {
    const { store, calls } = mkStore();
    await store.nodeHeartbeat("uw_node_" + "a".repeat(64), "sess-1", {});
    const q = calls[0].query;
    expect(q).toContain("session_expires_at = CASE WHEN n.session_epoch=");
    expect(q).toContain("active_job_ids = CASE WHEN");
    expect(q).toContain("capabilities_observed_at = CASE WHEN");
    // no claimed set, no capabilities echo → both CASE guards false
    expect(calls[0].params).toContain(false);
  });

  it("passes claimed jobs and capabilities version into the guarded set", async () => {
    const { store, calls } = mkStore();
    await store.nodeHeartbeat("uw_node_" + "a".repeat(64), "sess-1", { active_job_ids: ["j1", "j2"], capabilities_version: 3 });
    expect(calls[0].params).toContain(true);
    expect(calls[0].params).toContain(JSON.stringify(["j1", "j2"]));
    expect(calls[0].params).toContain(3);
  });

  it("falls back to authenticateNode for the denial reason on empty update", async () => {
    const { store, calls } = mkStore();
    // make the CTE return nothing (e.g. session_mismatch)
    const sqlUnsafe = calls; // hint for reader; actual stub below
    (store as any).nodeQuery = async () => [];
    const denial = { error: "denied", reason: "session_mismatch" };
    store.authenticateNode = async () => denial;
    const r = await store.nodeHeartbeat("uw_node_" + "a".repeat(64), "sess-1", {});
    expect(r).toBe(denial);
    void sqlUnsafe;
  });
});
