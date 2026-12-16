import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PgStore } from "../src/pstore.js";
import { PG_JOBS_MIGRATION } from "../src/schema.js";

/** gh-417: pull-through dispatch is read-heavy and must not run while the
 * lease transaction holds the node row FOR UPDATE. */
describe("PgStore node poll lock ordering", () => {
  const savedPolicy = process.env.UNDERWRIGHT_POLICY;
  const policyDir = mkdtempSync(join(tmpdir(), "uw417-policy-"));
  writeFileSync(join(policyDir, "policy.json"), JSON.stringify({
    dod: {}, enforcement: "observe",
    dispatch: { enabled: true, default_workspace: "underwright", workspaces: { "underwright/underwright": "underwright" }, harness_order: ["claude", "codex"] },
  }));
  process.env.UNDERWRIGHT_POLICY = join(policyDir, "policy.json");
  afterAll(() => {
    if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
    else process.env.UNDERWRIGHT_POLICY = savedPolicy;
    rmSync(policyDir, { recursive: true, force: true });
  });

  it("runs pull-through dispatch before taking the node row lock", async () => {
    const calls: string[] = [];
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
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
    const realMatch = store.matchForNode.bind(store);
    store.matchForNode = async (...args: unknown[]) => {
      const meta = await realMatch(...args as [string, unknown]);
      return {
        ...meta,
        selection: {
          id: "job-order",
          task: { id: "t-order", type: "feature", estimate: "M" },
          match: { agent_id: "claude@n1", harness: "claude", tier: "standard", workspace: "underwright" },
          spec: { version: 1, kind: "launch-agent", workspace_id: "underwright", payload: { workspace_id: "underwright", harness: "claude", prompt: "x" } },
        },
      };
    };

    const result = await store.leaseNodeJob("token", "session");
    expect(result.status_code).toBe(204);

    const dispatchPool = calls.findIndex(q => q.includes("FROM tasks") && q.includes("estimate<>"));
    const nodeLock = calls.findIndex(q => q.includes("FROM nodes WHERE id=$1 FOR UPDATE"));
    expect(dispatchPool).toBeGreaterThanOrEqual(0);
    expect(nodeLock).toBeGreaterThanOrEqual(0);
    expect(dispatchPool).toBeLessThan(nodeLock);
  });

  it("inserts a matched job and audit row inside the locked lease transaction", async () => {
    type Call = { query: string; tx: number };
    const calls: Call[] = [];
    let txDepth = 0;
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const record = (query: string) => { calls.push({ query, tx: txDepth }); };
    const sql: any = (strings: TemplateStringsArray) => {
      const query = strings.join(" ");
      record(query);
      return Promise.resolve([]);
    };
    sql.unsafe = (query: string) => {
      record(query);
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
      if (query.includes("COUNT(*) c FROM tasks")) return Promise.resolve([{ c: 0 }]);
      if (query.includes("SELECT status, type, estimate")) return Promise.resolve([{ status: "open", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/underwright/underwright/issues/1", review_kind: null }]);
      if (query.includes("INSERT INTO jobs")) return Promise.resolve([{ id: "job-417" }]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => {
      txDepth++;
      try { return await work(sql); }
      finally { txDepth--; }
    };
    sql.json = (value: unknown) => value;

    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });
    store.matchForNode = async () => ({
      formed: true, eligible: 1, considered: 1, skipped: {},
      selection: {
        id: "job-417",
        task: { id: "t-417", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/underwright/underwright/issues/1" },
        match: { agent_id: "claude@n1:s1", harness: "claude", tier: "standard", model: undefined, workspace: "underwright" },
        spec: { version: 1, kind: "launch-agent", workspace_id: "underwright", payload: { workspace_id: "underwright", harness: "claude", prompt: "x" } },
        capsJson: node.capabilities_json,
      },
    });

    await store.leaseNodeJob("token", "session");

    const indexOf = (needle: string) => calls.findIndex(c => c.query.includes(needle));
    const lock = indexOf("FROM nodes WHERE id=$1 FOR UPDATE");
    const insertJob = indexOf("INSERT INTO jobs");
    const audit = indexOf("INSERT INTO events");
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(insertJob).toBeGreaterThan(lock);
    expect(audit).toBeGreaterThan(insertJob);
    expect(calls[insertJob]?.tx).toBe(1);
    expect(calls[audit]?.tx).toBe(1);
  });


  it("rejects a poll whose session was replaced before the node lock", async () => {
    const base = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const probeNode = { ...base, session_epoch: "original-session" };
    const lockedNode = { ...base, session_epoch: "replacement-session" };
    const calls: string[] = [];
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      calls.push(query);
      if (query.includes("FROM nodes WHERE id=$1 FOR UPDATE")) return Promise.resolve([lockedNode]);
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([probeNode]);
      if (query.includes("WITH active AS")) return Promise.resolve([{ id: "job-session-race", session_id: null, status: "queued" }]);
      if (query.includes("status='queued'")) return Promise.resolve([{ id: "job-session-race", node_spec: {}, status: "queued" }]);
      if (query.includes("COUNT(*) c FROM tasks")) return Promise.resolve([{ c: 0 }]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => work(sql);
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });
    store.lastDispatchPreflight.set("n1", Date.now());

    const result = await store.leaseNodeJob("token", "original-session");
    expect(result.status_code).toBe(401);
    expect(calls.some(q => q.includes("UPDATE jobs SET status='running'"))).toBe(false);
  });

  it("honors recent harness failure cooldowns during locked revalidation", async () => {
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
      capabilities_json: JSON.stringify({
        max_concurrency: 1, supported_operation_kinds: ["launch-agent"],
        harnesses: [
          { id: "claude", installed: true, auth_status: "ready" },
          { id: "codex", installed: true, auth_status: "ready" },
        ],
      }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      if (query.includes("SELECT status, type, estimate")) return Promise.resolve([{ status: "open", type: "feature", estimate: "M", ac_ids: ["ac"], spec_ref: "https://github.com/underwright/underwright/issues/1", review_kind: null }]);
      if (query.includes("substr(dedupe_key,1,9)='dispatch:' AND status='failed'")) return Promise.resolve([{ agent_id: "claude@n1" }]);
      if (query.includes("INSERT INTO jobs")) return Promise.resolve([{ id: "job-fallback" }]);
      return Promise.resolve([]);
    };
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    const selection = {
      id: "job-fallback",
      task: { id: "t-fallback", title: "fallback", type: "feature", estimate: "M", ac_ids: ["ac"], spec_ref: "https://github.com/underwright/underwright/issues/1", priority: 2, updated_at: new Date().toISOString() },
      match: { task: null, workspace: "underwright", harness: "codex", agent_id: "codex@n1:s1", tier: "standard" },
      spec: { version: 1, kind: "launch-agent", workspace_id: "underwright", payload: { workspace_id: "underwright", harness: "codex", prompt: "x" } },
    };

    expect(await store.insertMatchedDispatch("n1", node, selection)).toBe(true);
  });

  it("gh-699: locked revalidation rejects a slot id taken by a concurrent match", async () => {
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 2, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "codex", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    let liveSlot: string | null = null;
    const inserted: unknown[][] = [];
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string, params: unknown[] = []) => {
      if (query.includes("SELECT status, type, estimate")) return Promise.resolve([{ status: "open", type: "feature", estimate: "M", ac_ids: ["ac"], spec_ref: "https://github.com/underwright/underwright/issues/1", review_kind: null }]);
      if (query.includes("SELECT agent_id FROM jobs WHERE target_node_id=") && query.includes("'queued','running'")) return Promise.resolve(liveSlot ? [{ agent_id: liveSlot }] : []);
      if (query.includes("INSERT INTO jobs")) { inserted.push(params); return Promise.resolve([{ id: "job-slot" }]); }
      return Promise.resolve([]);
    };
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    const selection = (agent_id: string) => ({
      id: "job-slot",
      task: { id: "t-slot", title: "slot", type: "feature", estimate: "M", ac_ids: ["ac"], spec_ref: "https://github.com/underwright/underwright/issues/1", priority: 2, updated_at: new Date().toISOString() },
      match: { task: null, workspace: "underwright", harness: "codex", agent_id, tier: "standard" },
      spec: { version: 1, kind: "launch-agent", workspace_id: "underwright", payload: { workspace_id: "underwright", harness: "codex", prompt: "x" } },
    });
    // another poll formed codex@n1:s1 after this match picked s1 → refuse
    liveSlot = "codex@n1:s1";
    expect(await store.insertMatchedDispatch("n1", node, selection("codex@n1:s1"))).toBe(false);
    // the bare shared id is never a valid unclaimed placement any more
    liveSlot = null;
    expect(await store.insertMatchedDispatch("n1", node, selection("codex@n1"))).toBe(false);
    expect(inserted).toEqual([]);
    // the fresh free slot is accepted
    liveSlot = "codex@n1:s1";
    expect(await store.insertMatchedDispatch("n1", node, selection("codex@n1:s2"))).toBe(true);
    expect(inserted[0]?.[2]).toBe("codex@n1:s2");
  });

  it("rejects a stale launch spec when fresh capabilities drop model arguments", async () => {
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      if (query.includes("SELECT status, type, estimate")) return Promise.resolve([{ status: "open", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/underwright/underwright/issues/1", review_kind: null }]);
      if (query.includes("INSERT INTO jobs")) return Promise.resolve([{ id: "job-model" }]);
      return Promise.resolve([]);
    };
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    const selection = {
      id: "job-model",
      task: { id: "t-model", title: "model", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/underwright/underwright/issues/1", priority: 2, updated_at: new Date().toISOString() },
      match: { task: null, workspace: "underwright", harness: "claude", agent_id: "claude@n1", tier: "standard", model: "sonnet", model_flag: "--model" },
      spec: { version: 1, kind: "launch-agent", workspace_id: "underwright", payload: { workspace_id: "underwright", harness: "claude", model: "sonnet", model_flag: "--model", prompt: "x" } },
    };

    expect(await store.insertMatchedDispatch("n1", node, selection)).toBe(false);
  });

  it("does not start overlapping full matches for the same node", async () => {
    const oldThrottle = process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS;
    process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
    try {
      const node = {
        name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
        capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
        capabilities_observed_at: new Date().toISOString(),
        session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
      };
      const sql: any = () => Promise.resolve([]);
      sql.unsafe = (query: string) => {
        if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
        return Promise.resolve([]);
      };
      sql.begin = async (work: any) => work(sql);
      sql.json = (value: unknown) => value;
      const store = new (PgStore as any)(sql);
      store.authenticateNode = async () => ({ node_id: "n1" });
      store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });
      let matches = 0;
      let release!: () => void;
      store.matchForNode = async () => {
        matches++;
        if (matches === 1) await new Promise<void>(resolve => { release = resolve; });
        return { formed: false, eligible: 0, considered: 0, skipped: {} };
      };

      const first = store.leaseNodeJob("token", "session");
      await new Promise(resolve => setTimeout(resolve, 5));
      const second = store.leaseNodeJob("token", "session");
      await new Promise(resolve => setTimeout(resolve, 5));
      release();
      await Promise.all([first, second]);
      expect(matches).toBe(1);
    } finally {
      if (oldThrottle === undefined) delete process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS;
      else process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = oldThrottle;
    }
  });


  it("rejects a selection when placement-changing task fields were edited", async () => {
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
    };
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      if (query.includes("SELECT status, type, estimate")) return Promise.resolve([{ status: "open", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/other/repo/issues/1", review_kind: null }]);
      if (query.includes("INSERT INTO jobs")) return Promise.resolve([{ id: "job-stale-task" }]);
      return Promise.resolve([]);
    };
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    const selection = {
      id: "job-stale-task",
      task: { id: "t-stale", title: "stale", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/underwright/underwright/issues/1", priority: 2, updated_at: new Date().toISOString() },
      match: { task: null, workspace: "underwright", harness: "claude", agent_id: "claude@n1", tier: "standard" },
      spec: { version: 1, kind: "launch-agent", workspace_id: "underwright", payload: { workspace_id: "underwright", harness: "claude", prompt: "x" } },
    };

    expect(await store.insertMatchedDispatch("n1", node, selection)).toBe(false);
  });

  it("does not insert a pull-through job after dispatch is disabled", async () => {
    const policyPath = process.env.UNDERWRIGHT_POLICY!;
    const original = readFileSync(policyPath, "utf8");
    writeFileSync(policyPath, JSON.stringify({ ...JSON.parse(original), dispatch: { ...JSON.parse(original).dispatch, enabled: false } }));
    try {
      const node = {
        name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
        capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
        capabilities_observed_at: new Date().toISOString(),
      };
      const sql: any = () => Promise.resolve([]);
      sql.unsafe = (query: string) => {
        if (query.includes("SELECT status, type, estimate")) return Promise.resolve([{ status: "open", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/underwright/underwright/issues/1", review_kind: null }]);
        if (query.includes("INSERT INTO jobs")) return Promise.resolve([{ id: "job-disabled" }]);
        return Promise.resolve([]);
      };
      sql.json = (value: unknown) => value;
      const store = new (PgStore as any)(sql);
      const selection = {
        id: "job-disabled",
        task: { id: "t-disabled", title: "disabled", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/underwright/underwright/issues/1", priority: 2, updated_at: new Date().toISOString() },
        match: { task: null, workspace: "underwright", harness: "claude", agent_id: "claude@n1", tier: "standard" },
        spec: { version: 1, kind: "launch-agent", workspace_id: "underwright", payload: { workspace_id: "underwright", harness: "claude", prompt: "x" } },
      };
      expect(await store.insertMatchedDispatch("n1", node, selection)).toBe(false);
    } finally {
      writeFileSync(policyPath, original);
    }
  });

  it("does not insert non-review work after the review wip gate closes", async () => {
    const policyPath = process.env.UNDERWRIGHT_POLICY!;
    const original = readFileSync(policyPath, "utf8");
    writeFileSync(policyPath, JSON.stringify({ ...JSON.parse(original), dispatch: { ...JSON.parse(original).dispatch, review_wip_limit: 1 } }));
    try {
      const node = {
        name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
        capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
        capabilities_observed_at: new Date().toISOString(),
      };
      const sql: any = () => Promise.resolve([]);
      sql.unsafe = (query: string) => {
        if (query.includes("COUNT(*) c FROM tasks WHERE status='in_review'")) return Promise.resolve([{ c: 2 }]);
        if (query.includes("SELECT status, type, estimate")) return Promise.resolve([{ status: "open", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/underwright/underwright/issues/1", review_kind: null }]);
        if (query.includes("INSERT INTO jobs")) return Promise.resolve([{ id: "job-wip" }]);
        return Promise.resolve([]);
      };
      sql.json = (value: unknown) => value;
      const store = new (PgStore as any)(sql);
      const selection = {
        id: "job-wip",
        task: { id: "t-wip", title: "wip", type: "feature", estimate: "M", ac_ids: '["ac"]', spec_ref: "https://github.com/underwright/underwright/issues/1", priority: 2, updated_at: new Date().toISOString() },
        match: { task: null, workspace: "underwright", harness: "claude", agent_id: "claude@n1", tier: "standard" },
        spec: { version: 1, kind: "launch-agent", workspace_id: "underwright", payload: { workspace_id: "underwright", harness: "claude", prompt: "x" } },
      };
      expect(await store.insertMatchedDispatch("n1", node, selection)).toBe(false);
    } finally {
      writeFileSync(policyPath, original);
    }
  });

  it("throttles dispatch preflight reads even when the node stays busy", async () => {
    let txDepth = 0;
    let preflightCapacityReads = 0;
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
      if (query.includes("status='running'") && txDepth === 0) preflightCapacityReads++;
      if (query.includes("status='running'")) return Promise.resolve([{ id: "running-job", session_id: "other", status: "running" }]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => {
      txDepth++;
      try { return await work(sql); }
      finally { txDepth--; }
    };
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });
    let matches = 0;
    store.matchForNode = async () => { matches++; return { formed: false, eligible: 0, considered: 0, skipped: {} }; };

    await store.leaseNodeJob("token", "session");
    await store.leaseNodeJob("token", "session");
    expect(preflightCapacityReads).toBe(1);
    expect(matches).toBe(0);
  });


  it("retries matching after the locked check finds newly free capacity", async () => {
    let txDepth = 0;
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
      if (query.includes("status='running'") && txDepth === 0) return Promise.resolve([{ id: "busy", session_id: "other" }]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => {
      txDepth++;
      try { return await work(sql); }
      finally { txDepth--; }
    };
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });
    let matches = 0;
    store.matchForNode = async () => ({ formed: false, eligible: 0, considered: 0, skipped: {}, ...(matches++, {}) });

    await store.leaseNodeJob("token", "session");
    expect(matches).toBe(1);
  });

  it("defines index support for locked dispatch revalidation lookups", () => {
    expect(PG_JOBS_MIGRATION).toContain("jobs_active_node_task");
    expect(PG_JOBS_MIGRATION).toContain("jobs_node_dispatch_recent_failures");
    expect(PG_JOBS_MIGRATION).toContain("jobs_node_task_finished");
  });


  it("backs off empty long-poll lease retries instead of hot-polling Postgres", async () => {
    vi.useFakeTimers();
    try {
      const sql: any = () => Promise.resolve([]);
      sql.unsafe = () => Promise.resolve([]);
      sql.begin = async (work: any) => work(sql);
      sql.json = (value: unknown) => value;
      const store = new (PgStore as any)(sql);
      let leases = 0;
      store.leaseNodeJob = async () => { leases++; return { empty: true, status_code: 204 }; };

      const pending = store.pollNodeJob("token", "session", 25);
      await vi.advanceTimersByTimeAsync(25000);
      const result = await pending;
      expect(result.empty).toBe(true);
      expect(leases).toBeLessThanOrEqual(10);
    } finally {
      vi.useRealTimers();
    }
  });


  it("does not take the node row lock for an empty poll", async () => {
    const calls: string[] = [];
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      calls.push(query);
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => work(sql);
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });

    const result = await store.leaseNodeJob("token", "session");
    expect(result.status_code).toBe(204);
    expect(calls.some(q => q.includes("FROM nodes WHERE id=$1 FOR UPDATE"))).toBe(false);
    const probe = calls.find(q => q.includes("WITH active AS"));
    expect(probe).toBeDefined();
    expect(probe).not.toContain("SELECT *");
  });


  it("takes the authoritative lock when queued work becomes running between split probe reads", async () => {
    const calls: string[] = [];
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const job = { id: "job-race", session_id: "session", status: "queued" };
    let concurrentLease = false;
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      calls.push(query);
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
      if (query.includes("status='running'") && query.includes("status='queued'")) return Promise.resolve([job]);
      if (query.includes("status='running'")) {
        if (!concurrentLease) {
          concurrentLease = true;
          return Promise.resolve([]);
        }
        return Promise.resolve([{ ...job, status: "running" }]);
      }
      if (query.includes("status='queued'")) return Promise.resolve(concurrentLease ? [] : [job]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => work(sql);
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });
    store.lastDispatchPreflight.set("n1", Date.now());

    await store.leaseNodeJob("token", "session");
    expect(calls.some(q => q.includes("FROM nodes WHERE id=$1 FOR UPDATE"))).toBe(true);
  });

  it("does not wait behind a locked node row only to refresh poll timestamps", async () => {
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      if (query.includes("UPDATE nodes") && query.includes("last_poll_at") && !query.includes("SKIP LOCKED")) {
        return new Promise<any[]>(() => undefined);
      }
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => work(sql);
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });

    const blocked = Symbol("blocked");
    const outcome = await Promise.race([
      store.leaseNodeJob("token", "session"),
      new Promise(resolve => setTimeout(() => resolve(blocked), 30)),
    ]);
    expect(outcome).not.toBe(blocked);
    expect((outcome as any).status_code).toBe(204);
  });


  it("does not throttle future timestamp refreshes after a skipped locked-row write", async () => {
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    let refreshAttempts = 0;
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      if (query.includes("WITH locked_node")) {
        refreshAttempts++;
        return Promise.resolve({ count: 0 });
      }
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => work(sql);
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });
    store.lastDispatchPreflight.set("n1", Date.now());

    await store.leaseNodeJob("token", "session");
    await store.leaseNodeJob("token", "session");
    expect(refreshAttempts).toBe(2);
  });

  it("repairs a skipped timestamp refresh while holding the authoritative node lock", async () => {
    const calls: string[] = [];
    const node = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session", session_expires_at: new Date(Date.now() + 60000).toISOString(),
    };
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      calls.push(query);
      if (query.includes("WITH locked_node")) return Promise.resolve({ count: 0 });
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([node]);
      if (query.includes("WITH active AS")) return Promise.resolve([{ id: "job-queued", session_id: null, status: "queued" }]);
      if (query.includes("status='queued'")) return Promise.resolve([{ id: "job-queued", node_spec: {}, status: "queued" }]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => work(sql);
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });
    store.lastDispatchPreflight.set("n1", Date.now());

    await store.leaseNodeJob("token", "session");
    expect(calls.some(q => q.startsWith("UPDATE nodes SET last_seen_at=now(), last_poll_at=now() WHERE id=$1"))).toBe(true);
  });


  it("confirms an apparently expired session against the locked row before rejecting", async () => {
    const base = {
      name: "n1", state: "approved", policy_json: JSON.stringify({ allowed_task_types: ["launch-agent"] }),
      capabilities_json: JSON.stringify({ max_concurrency: 1, supported_operation_kinds: ["launch-agent"], harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }),
      capabilities_observed_at: new Date().toISOString(),
      session_epoch: "session",
    };
    const probeNode = { ...base, session_expires_at: new Date(Date.now() - 1000).toISOString() };
    const lockedNode = { ...base, session_expires_at: new Date(Date.now() + 60000).toISOString() };
    const calls: string[] = [];
    const sql: any = () => Promise.resolve([]);
    sql.unsafe = (query: string) => {
      calls.push(query);
      if (query.includes("FROM nodes WHERE id=$1 FOR UPDATE")) return Promise.resolve([lockedNode]);
      if (query.includes("FROM nodes WHERE id=$1")) return Promise.resolve([probeNode]);
      return Promise.resolve([]);
    };
    sql.begin = async (work: any) => work(sql);
    sql.json = (value: unknown) => value;
    const store = new (PgStore as any)(sql);
    store.authenticateNode = async () => ({ node_id: "n1" });
    store.sweepExpiredNodeJobs = async () => ({ expired: [], retried: [], graced: [] });
    store.lastDispatchPreflight.set("n1", Date.now());

    const result = await store.leaseNodeJob("token", "session");
    expect(result.status_code).toBe(204);
    expect(calls.some(q => q.includes("FROM nodes WHERE id=$1 FOR UPDATE"))).toBe(true);
  });

});
