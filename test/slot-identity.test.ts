import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/store.js";
import { pickSlotAgent, slotAgentIds, nodeAgentIds, attestedMaxConcurrency } from "../src/node-dispatch.js";
import { harnessOf, providerAgentOf, slotOf, nextTaskMessage } from "../src/dispatcher.js";
import { getDispatcherPolicy } from "../src/policy.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// gh-699: N concurrent same-provider sessions on one node run under distinct
// slot-scoped ids (`harness@node:sN`) instead of sharing `harness@node`.

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
let policyFile = "";
function setDispatcher(overrides: Record<string, unknown>) {
  const p = JSON.parse(readFileSync(policyFile, "utf8"));
  p.dispatcher = { ...p.dispatcher, ...overrides };
  writeFileSync(policyFile, JSON.stringify(p));
}
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-slot-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({
    dod: {}, enforcement: "observe",
    dispatch: {
      enabled: true,
      default_workspace: "underwright",
      workspaces: { "underwright/underwright": "underwright" },
      harness_order: ["claude", "codex"],
    },
    dispatcher: { enabled: true, idle_minutes: 60 },
  }));
  process.env.UNDERWRIGHT_POLICY = policyFile;
});
afterEach(() => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach(f => f());
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-slot-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  return store;
}
const POLICY = { allowed_task_types: ["launch-agent"] as const, workspace_ids: ["underwright"], repository_ids: [] as string[] };
async function enrolled(store: any, name: string) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, POLICY, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  return { ...issued, session };
}
const caps = (harnesses: { id: string; quota?: object }[], max = 2) => ({
  protocol_version: 1 as const,
  max_concurrency: max,
  supported_operation_kinds: ["launch-agent"],
  features: ["launch-model-flag"],
  harnesses: harnesses.map(h => ({ id: h.id, installed: true, auth_status: "ready" as const, quota: h.quota ?? { state: "available" } })),
});
async function attest(store: any, node: any, inventory = caps([{ id: "codex" }])) {
  const r = await store.putNodeCapabilities(node.token, node.session.session_id, 1, inventory);
  expect(r.error).toBeUndefined();
}
const task = (title = "slot me") =>
  ({ title, estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/699" });
const poll = (store: any, node: any, exclude: string[] = []) =>
  store.pollNodeJob(node.token, node.session.session_id, 0, undefined, exclude);

describe("slot id helpers", () => {
  it("providerAgentOf / slotOf split the :slot suffix after @node only", () => {
    expect(providerAgentOf("codex@box:s2")).toBe("codex@box");
    expect(slotOf("codex@box:s2")).toBe("s2");
    expect(providerAgentOf("codex@box")).toBe("codex@box");
    expect(slotOf("codex@box")).toBeNull();
    expect(providerAgentOf("github:octocat")).toBe("github:octocat");   // not a fleet id
    expect(slotOf("github:octocat")).toBeNull();
    expect(harnessOf("codex@box:seat-gmail")).toBe("codex");            // tier routing untouched
  });

  it("slot ids are bounded by attested max_concurrency (clamped 1..8)", () => {
    expect(slotAgentIds("codex@box", 3)).toEqual(["codex@box:s1", "codex@box:s2", "codex@box:s3"]);
    expect(nodeAgentIds(["codex@box"], 1)).toEqual(["codex@box", "codex@box:s1"]);
    expect(attestedMaxConcurrency('{"max_concurrency":20}')).toBe(8);
    expect(attestedMaxConcurrency("garbage")).toBe(1);
  });

  it("pickSlotAgent: lowest free slot; live jobs and other-task claims occupy it", () => {
    const occ = { jobAgents: ["codex@box:s1"], claims: [{ task_id: "t-other", agent_id: "codex@box:s2" }] };
    expect(pickSlotAgent("codex@box", "t", null, 3, occ)).toEqual({ agent_id: "codex@box:s3" });
    expect(pickSlotAgent("codex@box", "t", null, 2, occ)).toEqual({ skip: "slot_busy" });
    // the claim on THIS task does not reserve against itself
    expect(pickSlotAgent("codex@box", "t-other", null, 2, occ)).toEqual({ agent_id: "codex@box:s2" });
  });

  it("pickSlotAgent: claimed tasks run as the holder; a holder with a live job is busy", () => {
    const occ = { jobAgents: ["codex@box:s1"], claims: [] };
    expect(pickSlotAgent("codex@box", "t", "codex@box:s2", 2, occ)).toEqual({ agent_id: "codex@box:s2" });
    expect(pickSlotAgent("codex@box", "t", "codex@box:s1", 2, occ)).toEqual({ skip: "slot_busy" });
    expect(pickSlotAgent("codex@box", "t", "claude@box:s2", 2, occ)).toEqual({ skip: "claimed" });
    expect(pickSlotAgent("codex@box", "t", "codex@box", 2, occ)).toEqual({ agent_id: "codex@box" }); // legacy bare claim
  });

  it("max_tasks_per_provider parses as an optional ceiling (0 = none)", () => {
    expect(getDispatcherPolicy({ dispatcher: { enabled: true, max_tasks_per_provider: 5 } } as any).max_tasks_per_provider).toBe(5);
    expect(getDispatcherPolicy({ dispatcher: { enabled: true, max_tasks_per_provider: -1 } } as any).max_tasks_per_provider).toBe(0);
    expect(getDispatcherPolicy({ dispatcher: { enabled: true } } as any).max_tasks_per_provider).toBe(0);
  });
});

describe("gh-699 slot-scoped dispatch (SqliteStore)", () => {
  it("AC1: two concurrent same-provider jobs run under distinct, attributable slot ids", async () => {
    const store = fixture();
    const node = await enrolled(store, "box");
    await attest(store, node);   // codex only, max_concurrency 2
    const t1 = await store.createTask(task("a"));
    const t2 = await store.createTask(task("b"));
    const j1 = await poll(store, node);
    const j2 = await poll(store, node, [j1.id]);
    expect([j1.task_id, j2.task_id].sort()).toEqual([t1.id, t2.id].sort());
    expect(j1.agent_id).toBe("codex@box:s1");
    expect(j2.agent_id).toBe("codex@box:s2");
    // jobs rows carry the slot ids; the launch prompt names the slot
    const rows = store.db.prepare("SELECT agent_id, node_spec FROM jobs ORDER BY agent_id").all() as any[];
    expect(rows.map(r => r.agent_id)).toEqual(["codex@box:s1", "codex@box:s2"]);
    expect(JSON.parse(rows[0].node_spec).payload.prompt).toContain("You are codex@box:s1");
    // each worker claims under its own slot id → two attributable claims rows
    expect((await store.claimTask(j1.task_id, j1.agent_id)).error).toBeUndefined();
    expect((await store.claimTask(j2.task_id, j2.agent_id)).error).toBeUndefined();
    const claims = store.db.prepare("SELECT agent_id FROM claims ORDER BY agent_id").all() as any[];
    expect(claims.map(c => c.agent_id)).toEqual(["codex@box:s1", "codex@box:s2"]);
    const actors = store.db.prepare("SELECT actor FROM events WHERE action='claimed' ORDER BY actor").all() as any[];
    expect(actors.map(a => a.actor)).toEqual(["codex@box:s1", "codex@box:s2"]);
    // a third same-provider task waits: both slots busy (admission = worker slots)
    await store.createTask(task("c"));
    const j3 = await poll(store, node, [j1.id, j2.id]);
    expect(j3.empty).toBe(true);
  });

  it("AC2: next-task mail reaches only the owning slot; a busy slot's assignment is not run by another slot", async () => {
    const store = fixture();
    const node = await enrolled(store, "box");
    await attest(store, node);
    const t1 = await store.createTask(task("a"));
    const j1 = await poll(store, node);
    expect(j1.agent_id).toBe("codex@box:s1");
    await store.claimTask(t1.id, "codex@box:s1");
    const next = await store.createTask(task("next"));
    // s1 releases t1 → dispatcher hands s1 its next task by mail + claim
    const rel = await store.releaseTask(t1.id, "codex@box:s1");
    expect(rel.dispatched).toEqual({ task_id: next.id, agent_id: "codex@box:s1" });
    expect((await store.inbox("codex@box:s1")).map((m: any) => m.body)).toContain(nextTaskMessage(next.id));
    expect(await store.inbox("codex@box:s2")).toEqual([]);
    expect(await store.inbox("codex@box")).toEqual([]);
    // s1's session is still live: the free slot must NOT pick up s1's assignment
    const busy = await poll(store, node, [j1.id]);
    expect(busy.empty).toBe(true);
    expect(busy.match.skipped.slot_busy).toBe(1);
    // s1 goes idle (job ends) → its assignment forms under s1, not s2
    await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "done", "UW-RESULT ok");
    const resumed = await poll(store, node);
    expect(resumed.task_id).toBe(next.id);
    expect(resumed.agent_id).toBe("codex@box:s1");
  });

  it("AC2 negative: a slot-claimed task is never run by a different provider's slot", async () => {
    const store = fixture();
    const node = await enrolled(store, "box");
    await attest(store, node, caps([{ id: "claude" }, { id: "codex" }]));
    const t = await store.createTask(task());
    await store.claimTask(t.id, "codex@box:s2");
    const j = await poll(store, node);
    expect(j.task_id).toBe(t.id);
    expect(j.agent_id).toBe("codex@box:s2");   // exact holder, not claude@box:s1
  });

  it("AC3: max_tasks_per_agent applies per slot; max_tasks_per_provider caps all slots together", async () => {
    const store = fixture();
    setDispatcher({ max_tasks_per_agent: 1 });
    const a = await store.createTask(task("a"));
    await store.claimTask(a.id, "codex@box:s1");
    const n1 = await store.createTask(task("n1"));
    // s1 holds 1 (at cap) → release keeps it at... release drops the claim, so give s1 another
    const extra = await store.createTask(task("extra"));
    await store.claimTask(extra.id, "codex@box:s1");
    const r1 = await store.releaseTask(a.id, "codex@box:s1");
    expect(r1.dispatched).toBeUndefined();                  // s1 at its own cap
    const b = await store.createTask(task("b"));
    await store.claimTask(b.id, "codex@box:s2");
    const r2 = await store.releaseTask(b.id, "codex@box:s2");
    expect(r2.dispatched?.agent_id).toBe("codex@box:s2");   // s2 counted separately
    expect([a.id, n1.id]).toContain(r2.dispatched.task_id);   // released `a` is open again too

    // provider ceiling: s1 (1 claim) + s2 (1 claim) = 2 ≥ 2 → s3 is refused
    setDispatcher({ max_tasks_per_agent: 0, max_tasks_per_provider: 2 });
    const c = await store.createTask(task("c"));
    await store.claimTask(c.id, "codex@box:s3");
    await store.createTask(task("d"));
    const r3 = await store.releaseTask(c.id, "codex@box:s3");
    expect(r3.dispatched).toBeUndefined();
    const capped = (await store.auditLog(200)).find((e: any) => e.action === "dispatch_capped" && JSON.parse(e.data ?? "{}").provider);
    expect(JSON.parse(capped.data)).toMatchObject({ provider: "codex@box", provider_max: 2 });
    // a different provider on the same node is unaffected by codex's ceiling
    const k = await store.createTask(task("k"));
    await store.claimTask(k.id, "claude@box:s1");
    const r4 = await store.releaseTask(k.id, "claude@box:s1");
    expect(r4.dispatched?.agent_id).toBe("claude@box:s1");
  });

  it("AC4: an exhausted provider seat drops its slots; other providers' slots keep dispatching", async () => {
    const store = fixture();
    const node = await enrolled(store, "box");
    const resets = new Date(Date.now() + 3600_000).toISOString();
    await attest(store, node, caps([{ id: "claude", quota: { state: "exhausted", resets_at: resets } }, { id: "codex" }]));
    await store.createTask(task("a"));
    await store.createTask(task("b"));
    const j1 = await poll(store, node);
    const j2 = await poll(store, node, [j1.id]);
    expect([j1.agent_id, j2.agent_id]).toEqual(["codex@box:s1", "codex@box:s2"]);
    // and the reassignment pool lists only the live provider's slots
    const pool = (store as any).knownAgentWorkloads().map((a: any) => a.id);
    expect(pool).toContain("codex@box:s1");
    expect(pool.some((id: string) => id.startsWith("claude@box"))).toBe(false);
    expect(pool).not.toContain("codex@box");   // bare shared id is no longer a dispatch target
  });
});
