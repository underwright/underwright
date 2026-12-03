import { describe, expect, it } from "vitest";
import { PgStore } from "../src/pstore.js";

/** gh-417: pull-through dispatch is read-heavy and must not run while the
 * lease transaction holds the node row FOR UPDATE. */
describe("PgStore node poll lock ordering", () => {
  it("runs pull-through dispatch before taking the node row lock", async () => {
    const calls: string[] = [];
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
    };
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      calls.push(query);
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
      if (query.includes("COUNT(*) c FROM tasks")) return Promise.resolve([{ c: 0 }]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => work(sql);
    sql.json = (value: unknown) => value;

    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });

    const result = await store.leaseNodeJob("token", "session");
    expect(result.status_code).toBe(204);

    const dispatchPool = calls.findIndex(q => q.includes("FROM tasks") && q.includes("estimate<>"));
    const nodeLock = calls.findIndex(q => q.includes("FROM nodes WHERE id=$1 FOR UPDATE"));
    expect(dispatchPool).toBeGreaterThanOrEqual(0);
    expect(nodeLock).toBeGreaterThanOrEqual(0);
    expect(dispatchPool).toBeLessThan(nodeLock);
  });
});
