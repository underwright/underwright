import { describe, expect, it } from "vitest";
import { PgStore } from "../src/pstore.js";

/** gh-611: heartbeat must run its writes+read inside ONE transaction so a
 * burst of heartbeats takes one pool acquisition each, not ~6. */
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
      if (query.startsWith("UPDATE nodes SET last_seen_at") || query.startsWith("SELECT * FROM nodes WHERE id=")) return Promise.resolve([node]);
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

  it("runs update + audit + select in a single transaction", async () => {
    const { store, calls, begins } = mkStore();
    const r = await store.nodeHeartbeat("tok", "sess-1", { capabilities_version: 3, active_job_ids: ["j1"] });
    expect(r.node_id).toBe("n1");
    expect(begins()).toBe(1);
    const updates = calls.filter(c => c.query.startsWith("UPDATE nodes SET last_seen_at"));
    expect(updates).toHaveLength(1);
    // all work inside the tx (tx=1), nothing outside after authenticate
    expect(calls.every(c => c.tx === 1)).toBe(true);
    expect(calls.some(c => c.query.includes("INSERT INTO events"))).toBe(true);
    expect(updates[0].query).toContain("RETURNING *");
    expect(calls.some(c => c.query.startsWith("SELECT * FROM nodes WHERE id="))).toBe(false);
  });

  it("consolidates the nodes writes into one UPDATE with guarded CASE sets", async () => {
    const { store, calls } = mkStore();
    await store.nodeHeartbeat("tok", "sess-1", {});
    const upd = calls.find(c => c.query.startsWith("UPDATE nodes SET last_seen_at"))!;
    expect(upd.query).toContain("session_expires_at = CASE WHEN session_epoch=");
    expect(upd.query).toContain("active_job_ids = CASE WHEN");
    expect(upd.query).toContain("capabilities_observed_at = CASE WHEN");
    // no claimed set, no capabilities echo → both CASE guards false
    expect(upd.params).toContain(false);
  });

  it("passes claimed jobs and capabilities version into the guarded set", async () => {
    const { store, calls } = mkStore();
    await store.nodeHeartbeat("tok", "sess-1", { active_job_ids: ["j1", "j2"], capabilities_version: 3 });
    const upd = calls.find(c => c.query.startsWith("UPDATE nodes SET last_seen_at"))!;
    expect(upd.params).toContain(true);
    expect(upd.params).toContain(JSON.stringify(["j1", "j2"]));
    expect(upd.params).toContain(3);
  });
});
