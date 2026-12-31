// gh-803: DoR executability — mapped workspace, eligible node, blocker chains.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { groomExitGate } from "../src/groom.js";
import { buildFleetStatus, formatFleetStatus } from "../src/fleet-status.js";
import { fillDispatchPool, workspaceForTask, DISPATCH_CANDIDATE_POOL, type DispatchTask } from "../src/node-dispatch.js";
import {
  evaluateDoR, executableReadyCount, DOR_BLOCKER_NOT_READY, DOR_NO_ELIGIBLE_NODE, DOR_WORKSPACE_UNMAPPED,
  type DorNode, type Policy,
} from "../src/policy.js";
import { untriagedLane } from "../src/intake.js";

const pol = (extra: Record<string, unknown> = {}): Policy => ({ dod: {}, enforcement: "observe", ...extra } as Policy);
const form = { require_type: true, require_ac_ids: true, require_estimate: true };
const readyTask = (over: Record<string, unknown> = {}) => ({
  id: "t", status: "open", type: "feature", estimate: "S", ac_ids: ["a"], spec_ref: null, ...over,
});
const node = (over: Partial<DorNode> = {}): DorNode => ({
  enrolled: true, online: true, workspace_ids: ["underwright"], harnesses: [{ ready: true }], ...over,
});
const ctx = (over: Record<string, unknown> = {}) => ({ executability: true, ...over });

describe("evaluateDoR executability", () => {
  const policy = pol({
    dor: form,
    dispatch: { default_workspace: "underwright", workspaces: { "underwright/underwright": "underwright", "someone/metewright": "metewright" } },
    model_routing: { enabled: true, default_tier: "standard", rules: [{ estimate: ["L"], tier: "heavy" }, { estimate: ["S"], tier: "light" }] },
  });

  it("passes a mapped repo on an eligible node with no bad blockers", () => {
    const task = readyTask({ spec_ref: "https://github.com/underwright/underwright/issues/1" });
    expect(evaluateDoR(task, policy, ctx({ nodes: [node()], tasksById: {} }))).toEqual({ ready: true, missing: [] });
  });

  it("does not apply exec clauses on the claim path", () => {
    const task = readyTask({ spec_ref: "https://github.com/acme/kraftina/issues/1" });
    expect(evaluateDoR(task, policy)).toEqual({ ready: true, missing: [] });
  });

  it("reports workspace_unmapped and does not also report no_eligible_node", () => {
    const task = readyTask({ spec_ref: "https://github.com/acme/kraftina/issues/3" });
    const dor = evaluateDoR(task, policy, ctx({ nodes: [node()] }));
    expect(dor.ready).toBe(false);
    expect(dor.missing).toEqual([DOR_WORKSPACE_UNMAPPED]);
  });

  it("keeps a spec_ref with no repo on the default workspace", () => {
    expect(evaluateDoR(readyTask(), policy, ctx({ nodes: [node()] })).ready).toBe(true);
  });

  it("reports no_eligible_node when the fleet is empty, offline, unapproved, or the harness class misses", () => {
    const task = readyTask({ id: "mw", estimate: "L", spec_ref: "https://github.com/someone/metewright/issues/1" });
    const base = ctx({ workspaces: { "someone/metewright": "metewright" }, default_workspace: "underwright" });
    expect(evaluateDoR(task, policy, base).missing).not.toContain(DOR_NO_ELIGIBLE_NODE); // nodes omitted: skip
    expect(evaluateDoR(task, policy, { ...base, nodes: [] }).missing).toContain(DOR_NO_ELIGIBLE_NODE);
    expect(evaluateDoR(task, policy, { ...base, nodes: [node({ online: false, workspace_ids: ["metewright"] })] }).missing).toContain(DOR_NO_ELIGIBLE_NODE);
    expect(evaluateDoR(task, policy, { ...base, nodes: [node({ workspace_ids: ["underwright"] })] }).missing).toContain(DOR_NO_ELIGIBLE_NODE);
    expect(evaluateDoR(task, policy, { ...base, nodes: [node({ workspace_ids: ["metewright"], harnesses: [{ ready: true, classes: ["light"] }] })] }).missing).toEqual([DOR_NO_ELIGIBLE_NODE]);
    expect(evaluateDoR(task, policy, { ...base, nodes: [node({ workspace_ids: ["metewright"], harnesses: [{ ready: true, dor_ok: false }] })] }).missing).toContain(DOR_NO_ELIGIBLE_NODE);
    expect(evaluateDoR(task, policy, { ...base, nodes: [node({ workspace_ids: ["metewright"], harnesses: [{ ready: true, classes: ["heavy"] }] })] }).ready).toBe(true);
  });

  it("opts a clause out when the flag is false", () => {
    const off = pol({ dor: { ...form, require_workspace_mapped: false, require_eligible_node: false }, dispatch: { default_workspace: "underwright", workspaces: {} } });
    const task = readyTask({ spec_ref: "https://github.com/acme/kraftina/issues/1" });
    expect(evaluateDoR(task, off, ctx({ nodes: [] })).ready).toBe(true);
  });

  it("rejects a blocked-on-blocked chain and accepts a done or itself-ready blocker", () => {
    const chain = {
      a: readyTask({ id: "a", blocked_by: ["b"] }),
      b: readyTask({ id: "b", blocked_by: ["c"] }),
      c: readyTask({ id: "c", estimate: "" }),
    };
    expect(evaluateDoR(chain.a, policy, ctx({ tasksById: chain })).missing).toEqual([DOR_BLOCKER_NOT_READY]);
    const done = { a: readyTask({ id: "a", blocked_by: ["b"] }), b: readyTask({ id: "b", status: "done", estimate: "" }) };
    expect(evaluateDoR(done.a, policy, ctx({ tasksById: done })).ready).toBe(true);
    const cancelled = { a: readyTask({ id: "a", blocked_by: ["b"] }), b: readyTask({ id: "b", status: "cancelled", estimate: "" }) };
    expect(evaluateDoR(cancelled.a, policy, ctx({ tasksById: cancelled })).ready).toBe(true);
    const ok = { a: readyTask({ id: "a", blocked_by: ["b"] }), b: readyTask({ id: "b" }) };
    expect(evaluateDoR(ok.a, policy, ctx({ tasksById: ok })).ready).toBe(true);
    const cycle = { a: readyTask({ id: "a", blocked_by: ["b"] }), b: readyTask({ id: "b", blocked_by: ["a"] }) };
    expect(evaluateDoR(cycle.a, policy, ctx({ tasksById: cycle })).missing).toContain(DOR_BLOCKER_NOT_READY);
    // Blockers are skipped when the caller did not supply tasksById.
    expect(evaluateDoR(chain.a, policy, ctx()).ready).toBe(true);
  });
});

describe("executable ready count (PR #792 check 1)", () => {
  it("excludes metewright-style L tasks with no eligible node and counts a mapped executable task", () => {
    const policy = pol({
      dor: form,
      dispatch: { default_workspace: "underwright", workspaces: { "underwright/underwright": "underwright", "someone/metewright": "metewright" } },
    });
    const tasks = [1, 2, 3].map(n => readyTask({
      id: `mw-${n}`, estimate: "L", spec_ref: "https://github.com/someone/metewright/issues/" + n,
    }));
    tasks.push(readyTask({ id: "uw-1", spec_ref: "https://github.com/underwright/underwright/issues/9" }));
    const count = executableReadyCount(tasks, policy, { nodes: [node()] });
    expect(count.count).toBe(1);
    expect(count.excluded.map(e => e.id).sort()).toEqual(["mw-1", "mw-2", "mw-3"]);
    for (const e of count.excluded) expect(e.missing).toContain(DOR_NO_ELIGIBLE_NODE);
  });
});

describe("workspaceForTask and the dispatch pool", () => {
  const ws = { "underwright/underwright": "underwright" };
  const row = (spec_ref: string | null, id = "t"): DispatchTask => ({
    id, title: id, type: "feature", estimate: "S", ac_ids: '["a"]', spec_ref, priority: 1, updated_at: "",
  });

  it("refuses an unmapped repo, keeps the fallback for a non-repo ref, and honors an explicit opt-out", () => {
    expect(workspaceForTask(row("https://github.com/acme/kraftina/issues/1"), ws, "underwright")).toBe("");
    expect(workspaceForTask(row(null), ws, "underwright")).toBe("underwright");
    expect(workspaceForTask(row("https://github.com/underwright/underwright/issues/1"), ws, "underwright")).toBe("underwright");
    expect(workspaceForTask(row("https://github.com/acme/kraftina/issues/1"), ws, "underwright", { refuseUnmapped: false })).toBe("underwright");
  });

  it("drops unmapped spec_ref rows before the pool cap and still admits a later mapped task", () => {
    const rows = Array.from({ length: DISPATCH_CANDIDATE_POOL + 1 }, (_, i) => row(`https://github.com/acme/kraftina/issues/${i}`, `u-${i}`));
    rows.push(row("https://github.com/underwright/underwright/issues/1", "mapped"));
    const { pool, unmapped } = fillDispatchPool(rows, { pausedRepos: new Set(), workspaces: ws, refuseUnmapped: true, limit: DISPATCH_CANDIDATE_POOL });
    expect(unmapped).toBe(DISPATCH_CANDIDATE_POOL + 1);
    expect(pool.map(t => t.id)).toEqual(["mapped"]);
  });

  it("does not treat a null spec_ref review as unmapped when the subject repo is mapped", () => {
    const review = { ...row(null, "rev"), subject_spec_ref: "https://github.com/underwright/underwright/issues/1" };
    const { pool, unmapped } = fillDispatchPool([review], { pausedRepos: new Set(), workspaces: ws, refuseUnmapped: true, limit: 10 });
    expect(unmapped).toBe(0);
    expect(pool.map(t => t.id)).toEqual(["rev"]);
  });
});

describe("groom exit gate names the executability clause", () => {
  const groom = { id: "g", type: "groom" };
  const policy = pol({
    dor: form,
    dispatch: { default_workspace: "underwright", workspaces: { "underwright/underwright": "underwright" } },
  });

  it("refuses workspace_unmapped, no_eligible_node, and blocker_not_ready, and passes an eligible subject", () => {
    const unmapped = readyTask({ id: "s", spec_ref: "https://github.com/acme/kraftina/issues/1", blocked_by: ["g"] });
    expect(groomExitGate(groom, [unmapped], policy, { nodes: [node()] }))
      .toMatch(/groom exit gate \(DoR\): subject not ready: s \(workspace_unmapped\)/);
    const mapped = readyTask({ id: "s", spec_ref: "https://github.com/underwright/underwright/issues/1", blocked_by: ["g"] });
    expect(groomExitGate(groom, [mapped], policy, { nodes: [] }))
      .toMatch(/subject not ready: s \(no_eligible_node\)/);
    const chain = readyTask({ id: "s", blocked_by: ["g", "c"] });
    const tasksById = { c: readyTask({ id: "c", estimate: "", blocked_by: ["d"] }), d: readyTask({ id: "d", estimate: "" }) };
    expect(groomExitGate(groom, [chain], pol({ dor: form }), { tasksById }))
      .toMatch(/subject not ready: s \(blocker_not_ready\)/);
    expect(groomExitGate(groom, [mapped], policy, { nodes: [node()], tasksById: { g: readyTask({ id: "g", type: "groom" }) } })).toBeNull();
  });
});

describe("fleet status does not count unmapped or ineligible work as executable", () => {
  it("reports workspace_unmapped and no_eligible_node instead of a default-workspace fallback", () => {
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const status = buildFleetStatus({
      now,
      dispatch: {
        enabled: true, default_workspace: "underwright",
        workspaces: { "underwright/underwright": "underwright", "someone/metewright": "metewright" },
      },
      jobs: [], recentFailures: [],
      tasks: [
        { id: "kraft", estimate: "S", spec_ref: "https://github.com/acme/kraftina/issues/1" },
        { id: "mw", estimate: "L", spec_ref: "https://github.com/someone/metewright/issues/1" },
        { id: "uw", estimate: "S", spec_ref: "https://github.com/underwright/underwright/issues/1" },
      ],
      nodes: [{
        id: "n1", name: "box", state: "approved", operational_state: "running",
        last_seen_at: iso, capabilities_observed_at: iso, broken: new Map(),
        policy_json: JSON.stringify({ workspace_ids: ["underwright"], allowed_task_types: ["launch-agent"] }),
        capabilities_json: JSON.stringify({
          max_concurrency: 1, supported_operation_kinds: ["launch-agent"], approved_workspace_ids: ["underwright"],
          harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
        }),
      }],
    });
    expect(status.executable_ready).toBe(1);
    expect(status.unmapped_repos).toEqual([{ repo: "acme/kraftina", ready_tasks: 1, falls_back_to: null }]);
    expect(status.inexecutable).toEqual([{ workspace_id: "metewright", ready_tasks: 1, reason: "no_eligible_node" }]);
    const text = formatFleetStatus(status);
    expect(text).toContain("Executable ready: 1");
    expect(text).toContain("workspace_unmapped");
    expect(text).toContain("no_eligible_node");
    expect(text).not.toContain("run in underwright");
    const work = status.nodes[0].work.find(w => w.workspace_id === "underwright");
    expect(work?.ready_tasks.count).toBe(1);
    expect(work?.ready_tasks.sample).toEqual(["uw"]);
  });
});

describe("intake digest lists workspace_unmapped", () => {
  it("appends the exec token without replacing form misses", () => {
    const policy = pol({ dispatch: { default_workspace: "underwright", workspaces: {} } });
    const lane = untriagedLane([
      { id: "gh-10", title: "triaged", status: "open", estimate: "S", ac_ids: '["a"]', spec_ref: "https://github.com/o/r/issues/10", updated_at: "", claimed_by: null, lease_expires: null, evidence_count: 0 },
      { id: "gh-11", title: "raw", status: "open", estimate: "", ac_ids: "[]", spec_ref: "https://github.com/o/r/issues/11", updated_at: "", claimed_by: null, lease_expires: null, evidence_count: 0 },
    ], { executability: true, policy, nodes: [] });
    expect(lane.map(t => [t.id, t.missing])).toEqual([
      ["gh-10", ["workspace_unmapped"]],
      ["gh-11", ["estimate", "ac_ids", "workspace_unmapped"]],
    ]);
  });
});

describe("sqlite dispatch never sends an unmapped repo to the default workspace", () => {
  let dir: string;
  let store: SqliteStore;
  const saved = { policy: process.env.UNDERWRIGHT_POLICY, throttle: process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "uw-803-"));
    writeFileSync(join(dir, "policy.json"), JSON.stringify({
      dod: {}, enforcement: "observe",
      dispatch: {
        enabled: true, default_workspace: "underwright",
        workspaces: { "underwright/underwright": "underwright" },
        harness_order: ["claude"],
      },
      dispatcher: { enabled: true, idle_minutes: 60 },
    }));
    process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
    process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
    store = new SqliteStore(join(dir, "store.db"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    if (saved.policy === undefined) delete process.env.UNDERWRIGHT_POLICY; else process.env.UNDERWRIGHT_POLICY = saved.policy;
    if (saved.throttle === undefined) delete process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS; else process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = saved.throttle;
  });

  async function enrolled() {
    const secret = randomBytes(32).toString("hex");
    const e = await store.createNodeEnrollment({ version: 1, name: "box", device_secret_hash: createHash("sha256").update(secret).digest("hex"), platform: "linux", arch: "x64" });
    await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"] }, "admin");
    const issued = await store.exchangeNodeEnrollment(e.id, secret);
    const session = await store.startNodeSession(issued.token);
    const caps = await store.putNodeCapabilities(issued.token, session.session_id, 1, {
      protocol_version: 1, max_concurrency: 2, supported_operation_kinds: ["launch-agent"],
      approved_workspace_ids: ["underwright"],
      harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
    });
    expect(caps.error).toBeUndefined();
    return { token: issued.token, session_id: session.session_id };
  }

  it("dispatches the mapped task behind a full window of unmapped work and leaves the unmapped repo idle", async () => {
    const node = await enrolled();
    const unmapped = [];
    for (let i = 0; i < DISPATCH_CANDIDATE_POOL + 1; i++) {
      unmapped.push(await store.createTask({
        title: `kraftina ${i}`, estimate: "S", ac_ids: ["a"], priority: 0,
        spec_ref: `https://github.com/acme/kraftina/issues/${i + 1}`,
      }));
    }
    const mapped = await store.createTask({
      title: "mapped", estimate: "S", ac_ids: ["a"], priority: 2,
      spec_ref: "https://github.com/underwright/underwright/issues/1",
    });

    const first = await store.pollNodeJob(node.token, node.session_id, 0);
    expect(first.task_id).toBe(mapped.id);
    expect(first.node_spec.workspace_id).toBe("underwright");
    const jobs = store.nodeQuery("SELECT task_id FROM jobs", []) as { task_id: string }[];
    expect(jobs.map(j => j.task_id)).toEqual([mapped.id]);

    const second = await store.pollNodeJob(node.token, node.session_id, 0, undefined, [first.id]);
    expect(second.empty).toBe(true);
    expect(second.match.skipped.no_workspace).toBeGreaterThanOrEqual(DISPATCH_CANDIDATE_POOL + 1);
    const after = store.nodeQuery("SELECT task_id FROM jobs", []) as { task_id: string }[];
    expect(after.map(j => j.task_id)).toEqual([mapped.id]);
    for (const t of unmapped) expect(after.map(j => j.task_id)).not.toContain(t.id);
  });

  it("still dispatches a task with no repo to the default workspace", async () => {
    const node = await enrolled();
    const bare = await store.createTask({ title: "board internal", estimate: "S", ac_ids: ["a"] });
    const leased = await store.pollNodeJob(node.token, node.session_id, 0);
    expect(leased.task_id).toBe(bare.id);
    expect(leased.node_spec.workspace_id).toBe("underwright");
  });
});

for (const backend of ["sqlite", "postgres"] as const) {
  describe.skipIf(backend === "postgres" && !process.env.DATABASE_URL)(`${backend} groom exit refuses an executability miss`, () => {
    let store: any;
    let dir: string;
    let oldPolicy: string | undefined;
    const u = () => Math.random().toString(16).slice(2, 10);
    const ws = `ws-${u()}`;
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "uw-803-groom-"));
      oldPolicy = process.env.UNDERWRIGHT_POLICY;
      process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
      // Empty default workspace: a blocker with no spec_ref does not trip the
      // node clause. The subject's repo maps to a workspace id no node approves.
      writeFileSync(process.env.UNDERWRIGHT_POLICY, JSON.stringify({
        enforcement: "warn", lifecycle: { enabled: true },
        dor: { require_ac_ids: true, require_estimate: true },
        dispatch: { enabled: true, default_workspace: "", workspaces: { "underwright/underwright": ws } },
      }));
      store = backend === "sqlite" ? new SqliteStore(join(dir, "store.db")) : await PgStore.connect(process.env.DATABASE_URL!);
    });
    afterEach(async () => {
      await store.close();
      if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
      else process.env.UNDERWRIGHT_POLICY = oldPolicy;
      rmSync(dir, { recursive: true, force: true });
    });

    it("names workspace_unmapped, blocker_not_ready, and no_eligible_node", async () => {
      const groom = `groom-${u()}`, subject = `subj-${u()}`, blocker = `blk-${u()}`, agent = `claude@t-${u()}`;
      await store.createTask({ id: groom, title: "groom", type: "groom", estimate: "S", ac_ids: ["triage"] });
      await store.createTask({ id: blocker, title: "prereq", estimate: "", ac_ids: ["x"] });
      await store.createTask({
        id: subject, title: "kraftina", type: "feature", estimate: "M", ac_ids: ["a1"],
        spec_ref: "https://github.com/acme/kraftina/issues/4", blocked_by: [groom, blocker],
      });
      await store.claimTask(groom, agent);
      await store.reportEvidence({ task_id: groom, agent_id: agent, kind: "review", output: "triaged", ac_ids: ["triage"] });
      const refused = await store.completeTask(groom, agent);
      expect(refused.error).toMatch(/groom exit gate \(DoR\): subject not ready: .*workspace_unmapped/);
      expect(refused.error).toMatch(/blocker_not_ready/);
      expect((await store.getTask(groom)).status).toBe("claimed");

      await store.updateTask(subject, { spec_ref: "https://github.com/underwright/underwright/issues/4" }, agent);
      // The chain is still blocked-on-blocked: blocker has no estimate.
      const still = await store.completeTask(groom, agent);
      expect(still.error).toMatch(/blocker_not_ready/);
      expect(still.error).not.toMatch(/workspace_unmapped/);

      await store.updateTask(blocker, { estimate: "S", type: "feature" }, agent);
      // No enrolled node approves the workspace, so the eligible-node clause fires.
      const noNode = await store.completeTask(groom, agent);
      expect(noNode.error).toMatch(/no_eligible_node/);
    });
  });
}
