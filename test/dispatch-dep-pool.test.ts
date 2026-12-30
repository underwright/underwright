import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PgStore } from "../src/pstore.js";
import { DISPATCH_DEPS_SATISFIED_SQL } from "../src/node-dispatch.js";

/** gh-717: PgStore twin of the SQLite starvation fix — the candidate pool must
 *  exclude dep-blocked tasks in SQL (before ranking/windowing), and the
 *  excluded count must still surface as skipped.blocked_deps. */
describe("PgStore dispatch pool excludes dep-blocked tasks (gh-717)", () => {
  const savedPolicy = process.env.UNDERWRIGHT_POLICY;
  const policyDir = mkdtempSync(join(tmpdir(), "uw717-policy-"));
  writeFileSync(join(policyDir, "policy.json"), JSON.stringify({
    dod: {}, enforcement: "observe",
    dispatch: { enabled: true, default_workspace: "underwright", workspaces: { "underwright/underwright": "underwright" }, harness_order: ["claude"] },
  }));
  process.env.UNDERWRIGHT_POLICY = join(policyDir, "policy.json");
  afterAll(() => {
    if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
    else process.env.UNDERWRIGHT_POLICY = savedPolicy;
    rmSync(policyDir, { recursive: true, force: true });
  });

  it("pool query carries the dep predicate; blocked count is reported", async () => {
    const calls: string[] = [];
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      calls.push(query);
      if (query.includes("COUNT(*) c FROM tasks") && query.includes("AND NOT NOT EXISTS")) return Promise.resolve([{ c: 42 }]);
      if (query.includes("COUNT(*) c FROM tasks")) return Promise.resolve([{ c: 0 }]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => work(sql);
    sql.json = (v: unknown) => v;
    const store = new (PgStore as any)(sql);
    const node = {
      name: "n1", policy_json: "{}",
      capabilities_json: JSON.stringify({ harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
    };
    const meta = await store.matchForNode("n1", node);
    const pool = calls.find(q => q.includes("SELECT tasks.id,tasks.title,tasks.type") && q.includes("FROM tasks"));
    expect(pool).toBeDefined();
    expect(pool).toContain(`AND ${DISPATCH_DEPS_SATISFIED_SQL}`);
    expect(pool).not.toContain("AND NOT NOT EXISTS");
    // review-dep rule preserved in the shared predicate
    expect(DISPATCH_DEPS_SATISFIED_SQL).toContain("NOT (tasks.type='review' AND b.status='in_review')");
    expect(meta.formed).toBe(false);
    expect(meta.skipped.blocked_deps).toBe(42);
  });
});
