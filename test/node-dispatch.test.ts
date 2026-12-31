import { afterEach, beforeEach, expect, it } from "vitest";
import { SqliteStore } from "../src/store.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// gh-126: pull-through dispatch — poll forms launch-agent jobs from eligible
// board tasks when no queued job exists for the node.

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0"; // tests poll back-to-back

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
let policyFile = "";
/** Merge overrides into the written policy's dispatch block and rewrite —
 *  loadPolicy reads the file fresh on every call. */
function setDispatch(overrides: Record<string, unknown>) {
  const p = JSON.parse(readFileSync(policyFile, "utf8"));
  p.dispatch = { ...p.dispatch, ...overrides };
  writeFileSync(policyFile, JSON.stringify(p));
}
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-dispatch-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({
    dod: {}, enforcement: "observe",
    dispatch: {
      enabled: true,
      default_workspace: "underwright",
      workspaces: { "underwright/underwright": "underwright", "alandennis1024/omnigent": "omnigent" },
      harness_order: ["claude", "codex"],
    },
    dispatcher: { enabled: true, idle_minutes: 60 },
    model_routing: {
      enabled: true, default_tier: "standard",
      rules: [{ estimate: ["L"], tier: "heavy" }, { estimate: ["S"], tier: "light" }],
      models: { claude: { light: "haiku", standard: "sonnet", heavy: "opus" }, codex: { standard: "gpt-5.4", heavy: "gpt-5.4" } },
      flags: { claude: "--model" },
    },
  }));
  process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
});
afterEach(() => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach(f => f());
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "uw-node-dispatch-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  return { store };
}

const LAUNCH_POLICY = {
  allowed_task_types: ["launch-agent"] as const,
  workspace_ids: ["underwright", "omnigent"],
  repository_ids: [] as string[],
};

async function enrolled(store: any, name = "node", policy = LAUNCH_POLICY) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, policy, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  return { ...issued, session };
}

const READY_CAPS = (harnesses: { id: string; quota?: object }[], extra: object = {}) => ({
  protocol_version: 1 as const,
  max_concurrency: 4,
  supported_operation_kinds: ["launch-agent"],
  features: ["launch-model-flag"],
  harnesses: harnesses.map(h => ({ id: h.id, installed: true, auth_status: "ready" as const, quota: h.quota ?? { state: "available" } })),
  ...extra,
});

async function attest(store: any, node: any, inventory = READY_CAPS([{ id: "claude" }, { id: "codex" }])) {
  const r = await store.putNodeCapabilities(node.token, node.session.session_id, 1, inventory);
  expect(r.error).toBeUndefined();
}

const task = (over: Record<string, unknown> = {}) =>
  ({ title: "dispatch me", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1", ...over });

it("poll forms a launch-agent job from an eligible task on an empty queue", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());

  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(leased.empty).toBeUndefined();
  expect(leased.task_id).toBe(t.id);
  const spec = leased.node_spec;
  expect(spec.kind).toBe("launch-agent");
  expect(spec.workspace_id).toBe("underwright");
  expect(spec.payload.harness).toBe("claude");           // harness_order first
  expect(spec.payload.model).toBe("sonnet");              // M → default standard
  expect(spec.payload.model_flag).toBe("--model");
  expect(spec.timeout_seconds).toBe(3600);                // gh-332: M → 1h budget
  expect(JSON.parse(store.nodeQuery("SELECT node_spec FROM jobs WHERE id=?", [leased.id])[0].node_spec).timeout_seconds).toBe(3600);
  expect(spec.payload.prompt).toContain(t.id);
  expect(spec.payload.prompt).toContain("claude@node");   // agent_id = harness@node
  expect(leased.agent_id).toBe("claude@node");

  // second poll: held job is redelivered (idempotent); excluding it proves no
  // duplicate is formed — the live job keeps the task out of dispatch.
  const held = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(held.id).toBe(leased.id);
  const again = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [leased.id]);
  expect(again.empty).toBe(true);
  expect(again.match.skipped.live_job).toBe(1);
});

it("gh-424: pull-through dispatch treats an active legacy agent job as live work", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());
  store.nodeQuery(
    `INSERT INTO jobs (id,task_id,agent_id,type,command,runner_id,dedupe_key)
     VALUES (?,?,?,'agent','',?,?)`,
    ["job-legacy-live", t.id, "local-runner", "local-runner", `manual:${t.id}`],
  );

  const polled = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(polled.empty).toBe(true);
  expect(polled.match.skipped.live_job).toBe(1);
});

it("gh-348: the jobs schema rejects a second active dispatch job for one task across nodes", async () => {
  const { store } = fixture();
  const t = await store.createTask(task());
  const insert = (id: string, nodeId: string) => store.nodeQuery(
    `INSERT INTO jobs (id,task_id,agent_id,type,command,target_node_id,node_spec,dedupe_key)
     VALUES (?,?,?,'node','',?,?,'dispatch:'||?)`,
    [id, t.id, `claude@${nodeId}`, nodeId, '{}', t.id],
  );
  insert('job-first', 'node-a');
  expect(() => insert('job-second', 'node-b')).toThrow();
});

it("resolves heavy tier model for L tasks and falls back per harness", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  await store.createTask(task({ estimate: "L" }));

  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  const spec = leased.node_spec;
  expect(spec.payload.harness).toBe("claude");
  expect(spec.payload.model).toBe("opus");
  expect(spec.timeout_seconds).toBe(7200);                // gh-332: L → 2h, not the 600s cap
});

it("gh-332: policy dispatch.timeouts overrides the estimate budget, clamped to the protocol max", async () => {
  const { launchTimeoutSeconds, LAUNCH_TIMEOUT_MAX_SECONDS } = await import("../src/policy.js");
  const base: any = { dod: {}, enforcement: "observe" };
  expect(launchTimeoutSeconds("S", base)).toBe(1800);
  expect(launchTimeoutSeconds("M", base)).toBe(3600);
  expect(launchTimeoutSeconds("L", base)).toBe(7200);
  expect(launchTimeoutSeconds("", base)).toBe(3600);       // unknown → M
  const pol: any = { ...base, dispatch: { timeouts: { L: 5400, s: 900, XL: 999999, M: "junk" } } };
  expect(launchTimeoutSeconds("L", pol)).toBe(5400);
  expect(launchTimeoutSeconds("S", pol)).toBe(900);        // keys case-insensitive
  expect(launchTimeoutSeconds("M", pol)).toBe(3600);       // invalid override ignored
  expect(launchTimeoutSeconds("XL", pol)).toBe(LAUNCH_TIMEOUT_MAX_SECONDS);
});

it("gh-332/gh-801: a timeout kill is recorded as outcome_reason=timeout, a crash is classified work_failed", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  await store.createTask(task({ title: "a" }));
  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  const r1 = await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed", "timed out after 3600s",
    { outcome_reason: "timeout", timeout_ms: 3_600_000, elapsed_ms: 3_600_010 });
  expect(r1.error).toBeUndefined();
  const row1 = store.nodeQuery("SELECT outcome_reason, result_metadata FROM jobs WHERE id=?", [j1.id])[0];
  expect(row1.outcome_reason).toBe("timeout");
  expect(JSON.parse(row1.result_metadata).timeout_ms).toBe(3_600_000);

  await store.createTask(task({ title: "b" }));
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [j1.id]);
  expect(j2.id).not.toBe(j1.id);
  await store.finishNodeJob(node.token, node.session.session_id, j2.id, j2.lease_token, "failed", "boom", { outcome_reason: "exit_nonzero", exit_code: 1 });
  // gh-801: the store classifies a reported exit_nonzero from its result
  // tail; a generic crash with no environmental signature is work_failed.
  expect(store.nodeQuery("SELECT outcome_reason FROM jobs WHERE id=?", [j2.id])[0].outcome_reason).toBe("work_failed");
});

it("gh-806: a successful job keeps a null outcome_reason — classification only applies to failures", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  await store.createTask(task({ title: "ok" }));
  const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
  // Even a success tail mentioning errors must not be classified.
  await store.finishNodeJob(node.token, node.session.session_id, j.id, j.lease_token, "done", "fixed the CODEX_HOME error; verified: quota has been exhausted banner gone", {});
  expect(store.nodeQuery("SELECT outcome_reason FROM jobs WHERE id=?", [j.id])[0].outcome_reason).toBeNull();
});

it("skips ineligible tasks and explains starvation in match metadata", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  await store.createTask(task({ estimate: "" }));                       // no DoR — not even in eligible set
  const claimed = await store.createTask(task({ title: "claimed" }));
  await store.claimTask(claimed.id, "someone@else");                    // flips status → leaves eligible set
  const blocked = await store.createTask(task({ title: "blocked" }));
  const blocker = await store.createTask(task({ title: "blocker" }));
  store.updateTask(blocked.id, { blocked_by: [blocker.id] }, "test");
  await store.claimTask(blocker.id, "someone@else");                    // blocker unfinished → dep-blocked

  const res = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(res.empty).toBe(true);
  expect(res.match.eligible).toBe(0);                                   // gh-717: dep-blocked task excluded from the pool
  expect(res.match.skipped.blocked_deps).toBe(1);                       // ...but still reported
});

it("in_review subject satisfies the dep for review tasks only (gh-179)", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const subj = await store.createTask(task({ title: "subject" }));
  await store.reportEvidence({ task_id: subj.id, agent_id: "agent-A", kind: "test_run", output: "ok" });
  await store.setTaskStatus(subj.id, "in_review", "agent-A");
  const review = await store.createTask(task({ title: "review it", type: "review", review_of: subj.id, review_kind: "code" }));
  const normal = await store.createTask(task({ title: "normal blocked" }));
  store.updateTask(normal.id, { blocked_by: [subj.id] }, "test");

  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(leased.empty).toBeUndefined();                    // the review task dispatched
  expect(leased.task_id).toBe(review.id);
  const res2 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [leased.id]);
  expect(res2.empty).toBe(true);
  expect(res2.match.skipped.blocked_deps).toBe(1);         // the normal task stays dep-blocked
});

it("skips tasks whose workspace the node policy does not allow", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "node", { ...LAUNCH_POLICY, workspace_ids: ["underwright"] });
  await attest(store, node);
  await store.createTask(task({ spec_ref: "https://github.com/alandennis1024/omnigent/issues/2" }));

  const res = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(res.empty).toBe(true);
  expect(res.match.skipped.no_workspace).toBe(1);
});

it("prefers pre-queued jobs over pull-through dispatch", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());
  const pre = await store.submitNodeTask({
    target_node_id: node.node_id, task_id: t.id, agent_id: "claude@node",
    node_spec: { version: 1, kind: "launch-agent", workspace_id: "underwright",
      payload: { workspace_id: "underwright", harness: "claude", prompt: "pre-queued" } },
  });
  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(leased.id).toBe(pre.id);
  expect(leased.node_spec.payload.prompt).toBe("pre-queued");
});

it("respects quota: exhausted harnesses are skipped for the next ready one", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node, READY_CAPS([
    { id: "claude", quota: { state: "exhausted", resets_at: new Date(Date.now() + 3600e3).toISOString() } },
    { id: "codex" },
  ]));
  await store.createTask(task({ estimate: "L" }));

  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  const spec = leased.node_spec;
  expect(spec.payload.harness).toBe("codex");
  expect(spec.payload.model).toBe("gpt-5.4");              // codex heavy row
  expect(spec.payload.model_flag).toBeUndefined();          // no flag configured for codex
});

it("starves cleanly when every harness is exhausted", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node, READY_CAPS([
    { id: "claude", quota: { state: "exhausted", resets_at: new Date(Date.now() + 3600e3).toISOString() } },
    { id: "codex", quota: { state: "exhausted", resets_at: new Date(Date.now() + 3600e3).toISOString() } },
  ]));
  await store.createTask(task());

  const res = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(res.empty).toBe(true);
  expect(res.match.skipped.no_harness).toBe(1);
});

it("cools down re-dispatch after a formed job fails", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());

  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  await store.finishNodeJob(node.token, node.session.session_id, leased.id, leased.lease_token, "failed", "boom");

  // task is parked for the cooldown window — no infinite fail/re-dispatch loop
  const res = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(res.empty).toBe(true);
  expect(res.match.skipped.recent_failure).toBe(1);
});

it("backs off a failing harness and rotates to the next ready one", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t1 = await store.createTask(task({ title: "first", priority: 0 }));
  const t2 = await store.createTask(task({ title: "second", priority: 1 }));

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.node_spec.payload.harness).toBe("claude");
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed", "out of credits");

  // t1 is parked on task-cooldown; t2 dispatches on codex — claude is backed off
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j2.task_id).toBe(t2.id);
  expect(j2.node_spec.payload.harness).toBe("codex");

  // codex also fails → every ready harness backed off → clean no_harness
  await store.finishNodeJob(node.token, node.session.session_id, j2.id, j2.lease_token, "failed", "boom");
  const t3 = await store.createTask(task({ title: "third", priority: 2 }));
  const res = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(res.empty).toBe(true);
  expect(res.match.skipped.no_harness).toBeGreaterThanOrEqual(1);
});

it("omits model args for daemons that do not attest launch-model-flag", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  const legacy = READY_CAPS([{ id: "claude" }]);
  delete (legacy as any).features;                       // pre-gh-126 daemon
  await attest(store, node, legacy);
  await store.createTask(task({ estimate: "L" }));

  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  const spec = leased.node_spec;
  expect(spec.payload.harness).toBe("claude");
  expect(spec.payload.model).toBeUndefined();            // strict-schema-safe
  expect(spec.payload.model_flag).toBeUndefined();
});

it("dispatch forms jobs across free concurrency slots, not just one", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t1 = await store.createTask(task({ title: "one", priority: 0 }));
  const t2 = await store.createTask(task({ title: "two", priority: 1 }));

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.task_id).toBe(t1.id);                          // priority order
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [j1.id]);
  expect(j2.task_id).toBe(t2.id);                          // slot 2 dispatches next task
  const j3 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [j1.id, j2.id]);
  expect(j3.empty).toBe(true);                             // both live → nothing left
});

it("cooldown expires — ISO-format finished_at older than the window does not park the task", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.task_id).toBe(t.id);
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed", "boom");

  // fresh failure parks the task
  const parked = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(parked.empty).toBe(true);
  expect(parked.match.skipped.recent_failure).toBe(1);

  // backdate finished_at to an ISO T-format stamp outside the window — a raw
  // text comparison vs datetime('now') space-format keeps 'T' > ' ' forever,
  // permanently parking the task; the datetime() read must normalize it.
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  store.db.prepare("UPDATE jobs SET finished_at=? WHERE id=?").run(old, j1.id);
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j2.task_id).toBe(t.id);
});

it("done job without completion evidence gets one re-dispatch, then blocks (gh-286, gh-527)", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.task_id).toBe(t.id);
  // the dispatcher claims the task for the dispatched agent before the job
  // runs — a live dispatch finishes while status='claimed', not 'open'
  expect(store.claimTask(t.id, j1.agent_id).error).toBeUndefined();
  // Worker jobs hold no board credential, so 'done' means "exited clean", not
  // "task closed". A first silent finish pins the worker's output on the task
  // as draft evidence and leaves it open for exactly one re-dispatch — the
  // retry starts from real state instead of a cold re-launch.
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "done", "could not reach the board");

  const row = store.db.prepare("SELECT status FROM tasks WHERE id=?").get(t.id) as { status: string };
  expect(row.status).toBe("open");
  // the grace path released the dispatch claim — re-dispatch waits for the
  // finished-job cooldown, not the 30-minute claim lease
  expect(store.db.prepare("SELECT COUNT(*) n FROM claims WHERE task_id=?").get(t.id)).toEqual({ n: 0 });
  const draft = store.db.prepare("SELECT kind, content FROM artifacts WHERE task_id=? AND kind='note' AND title='draft-evidence'").get(t.id) as any;
  expect(draft.kind).toBe("note");
  expect(draft.content).toContain("could not reach the board");
  // no rubric review is spawned for undelivered work
  expect(store.db.prepare("SELECT COUNT(*) n FROM tasks WHERE type='review'").get()).toEqual({ n: 0 });

  // the task re-dispatches once the finished-job window passes
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  store.db.prepare("UPDATE jobs SET finished_at=? WHERE id=?").run(old, j1.id);
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j2.task_id).toBe(t.id);

  // a second silent finish now leaves the pool as visible 'blocked' work —
  // never a silent in_review fossil, never an infinite re-dispatch loop. It
  // must fire while the task is 'claimed' by the re-dispatch, which is every
  // in-lease finish in production.
  expect(store.claimTask(t.id, j2.agent_id).error).toBeUndefined();
  await store.finishNodeJob(node.token, node.session.session_id, j2.id, j2.lease_token, "done", "still no board");
  expect((store.getTask(t.id) as any).status).toBe("blocked");
  const ev = store.db.prepare("SELECT action FROM events WHERE entity_type='task' AND entity_id=? ORDER BY id DESC LIMIT 1").get(t.id) as any;
  expect(ev.action).toBe("blocked");
  const again = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(again.empty).toBe(true);
});

it("blocked-and-released task returns to blocked, not in_review, and is claimable (gh-286)", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  // the worker claims, discovers it cannot proceed, posts blocked, releases
  expect(store.claimTask(t.id, j1.agent_id).error).toBeUndefined();
  store.postArtifact({ task_id: t.id, agent_id: j1.agent_id, kind: "blocked", content: "needs-stronger-model" });
  expect(store.releaseTask(t.id, j1.agent_id, true)).toEqual({ released: t.id });
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "done", "blocked");

  const got = store.getTask(t.id) as any;
  expect(got.status).toBe("blocked");
  // the ledger and the tasks row agree: both say blocked
  const ev = store.db.prepare("SELECT action FROM events WHERE entity_type='task' AND entity_id=? ORDER BY id DESC LIMIT 1").get(t.id) as any;
  expect(ev.action).toBe("blocked");
  // actionable: a human/agent can pick it up, and release returns it to open
  expect(store.claimTask(t.id, "human@desk").error).toBeUndefined();
  store.releaseTask(t.id, "human@desk", true);
  expect((store.getTask(t.id) as any).status).toBe("open");
});

it("done job on a task with evidence still parks it in_review for review", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  store.reportEvidence({ task_id: t.id, agent_id: j1.agent_id, kind: "test_run", output: "ok", ac_ids: ["x"] });
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "done", "delivered");

  const row = store.db.prepare("SELECT status FROM tasks WHERE id=?").get(t.id) as { status: string };
  expect(row.status).toBe("in_review");
});

it("done job cannot bypass a pending decision gate into in_review", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());
  const asked = await store.askDecision({
    task_id: t.id,
    question: "May delivered work enter review?",
    options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
    gate: "decision_gate",
    created_by: "agent-a",
  });
  expect(asked.error).toBeUndefined();

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  store.reportEvidence({ task_id: t.id, agent_id: j1.agent_id, kind: "test_run", output: "ok", ac_ids: ["x"] });
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "done", "delivered");

  expect((store.getTask(t.id) as any).status).toBe("blocked");
  const notes = store.listArtifacts(t.id) as any[];
  expect(notes.some(a => a.title === "decision-gate" && a.content.includes(asked.id))).toBe(true);

  const recorded = await store.recordDecision({ decision_id: asked.id, chosen_option: "yes", decider: "alan", recorded_by: "human" });
  expect(recorded.error).toBeUndefined();
  const moved = store.setTaskStatus(t.id, "in_review", "agent-a");
  expect(moved).toEqual({ id: t.id, status: "in_review" });
});

it("failed job keeps the task open and re-dispatchable after cooldown", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const t = await store.createTask(task());

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed", "boom");

  // failure leaves the task open — it parks for the cooldown then retries
  const row = store.db.prepare("SELECT status FROM tasks WHERE id=?").get(t.id) as { status: string };
  expect(row.status).toBe("open");
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  store.db.prepare("UPDATE jobs SET finished_at=? WHERE id=?").run(old, j1.id);
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j2.task_id).toBe(t.id);
});

it("pull-through runs tasks claimed to this node's own agent ids", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node);
  const t = await store.createTask(task());
  const c = await store.claimTask(t.id, "claude@box");
  expect(c.error).toBeUndefined();
  // mailbox assignment to a fleet agent must actually deliver: the node picks
  // up its own claim and runs it AS that agent
  const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j.task_id).toBe(t.id);
  expect(j.agent_id).toBe("claude@box");
});

it("tasks claimed to other agents are still skipped", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node);
  const t = await store.createTask(task());
  const c = await store.claimTask(t.id, "ghost@elsewhere");
  expect(c.error).toBeUndefined();
  const res = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(res.empty).toBe(true);
  expect(res.match.eligible).toBe(0);   // foreign claims never enter the candidate list
});

it("idle sweep reassigns to live agents, never to dead interactive ids", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node);
  const t = await store.createTask(task());
  // ghost id with workload-0 history but no recent activity — the old pool
  // would pick it every time
  store.db.prepare(
    "INSERT INTO events (entity_type,entity_id,action,actor,data,created_at) VALUES ('task',?,'claimed','ghost@dead','{}',datetime('now','-2 days'))",
  ).run(t.id);
  await store.sendMessage("ghost@dead", "dispatcher", `your next task: ${t.id}`, t.id);
  store.db.prepare("UPDATE messages SET created_at=datetime('now','-2 hours') WHERE task_id=?").run(t.id);
  const r = await store.sweepIdleDispatches();
  expect(r.reassigned).toEqual([t.id]);
  const claim = store.db.prepare("SELECT agent_id FROM claims WHERE task_id=?").get(t.id) as { agent_id: string };
  expect(claim.agent_id).toBe("claude@box");   // live node agent, not the ghost
  // and the claim actually delivers through the node's next poll
  const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j.task_id).toBe(t.id);
  expect(j.agent_id).toBe("claude@box");
});

it("a rate-limit failure marks the provider exhausted on every node", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  const node2 = await enrolled(store, "box2");
  await attest(store, node);
  await attest(store, node2);
  const t = await store.createTask(task());
  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.agent_id).toBe("claude@box");
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed", "You've hit your 5-hour limit");
  // provider-level mark: the OTHER node must also refuse claude, not just
  // back it off locally — the subscription is shared
  const t2 = await store.createTask(task());
  const j2 = await store.pollNodeJob(node2.token, node2.session.session_id, 0);
  expect(j2.task_id).toBe(t2.id);
  expect(j2.agent_id).toBe("codex@box2");
});

it("gh-248: a quota-limited launch records quota_exhausted, not a generic harness failure", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node);
  const t = await store.createTask(task());
  const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
  await store.finishNodeJob(node.token, node.session.session_id, j.id, j.lease_token, "failed",
    "Error: Agent error: Reached free model rate limit. Upgrade to Max for higher limits",
    { outcome_reason: "exit_nonzero", exit_code: 1 });
  expect((store.db.prepare("SELECT outcome_reason FROM jobs WHERE id=?").get(j.id) as any).outcome_reason).toBe("quota_exhausted");
  expect((store.db.prepare("SELECT status FROM tasks WHERE id=?").get(t.id) as any).status).toBe("open");
  const quota = store.db.prepare("SELECT state,reason,resets_at FROM provider_quota WHERE provider='claude'").get() as any;
  expect(quota).toMatchObject({ state: "exhausted", reason: "rate_limit" });
  expect(Date.parse(quota.resets_at)).toBeGreaterThan(Date.now() + 60 * 60_000);
});

it("a successful job clears observed provider exhaustion", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  const node2 = await enrolled(store, "box2");
  await attest(store, node);
  await attest(store, node2);
  const t1 = await store.createTask(task());
  const t2 = await store.createTask(task());
  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [j1.id]);
  expect(j2.agent_id).toBe("claude@box");
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed", "402 Payment Required: usage balance exhausted");
  await store.finishNodeJob(node.token, node.session.session_id, j2.id, j2.lease_token, "done", "all good");
  const t3 = await store.createTask(task());
  const j3 = await store.pollNodeJob(node2.token, node2.session.session_id, 0);
  expect(j3.task_id).toBe(t3.id);
  expect(j3.agent_id).toBe("claude@box2");   // success proved it alive
});

it("a launch failure quarantines the harness on that node only — success self-heals", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  const node2 = await enrolled(store, "box2");
  await attest(store, node);
  await attest(store, node2);
  const t1 = await store.createTask(task());
  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.agent_id).toBe("claude@box");
  // config-class failure with no UW-RESULT = harness never ran → quarantine
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed", "error: unknown option --bogus\ncommand not found");
  const row = store.db.prepare("SELECT state, strikes FROM harness_health WHERE node_id=? AND harness='claude'").get(node.node_id) as any;
  expect(row?.state).toBe("broken");
  expect(row?.strikes).toBe(1);
  // node-local: box2's claude is unaffected
  const t2 = await store.createTask(task());
  const j2 = await store.pollNodeJob(node2.token, node2.session.session_id, 0);
  expect(j2.agent_id).toBe("claude@box2");
  // on box, claude is quarantined → next poll routes to codex
  const t3 = await store.createTask(task());
  const j3 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j3.task_id).toBe(t3.id);
  expect(j3.agent_id).toBe("codex@box");
  await store.finishNodeJob(node.token, node.session.session_id, j3.id, j3.lease_token, "done", "ok");
  // retry window expiry makes claude eligible again — the probe job.
  // (the 15-min dispatch-failure backoff must lapse too — backdate j1)
  const t4 = await store.createTask(task());
  store.db.prepare("UPDATE jobs SET finished_at=? WHERE id=?")
    .run(new Date(Date.now() - 20 * 60_000).toISOString(), j1.id);
  store.db.prepare("UPDATE harness_health SET retry_at=? WHERE node_id=? AND harness='claude'")
    .run(new Date(Date.now() - 1000).toISOString(), node.node_id);
  // gh-800: the task that ate the config failure must not return to the same
  // harness. Park it so this probe is a fresh task, which quarantine expiry
  // should hand back to claude (one signature does not trip the pair).
  store.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(t1.id);
  const j4 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j4.agent_id).toBe("claude@box");   // back on whichever open task
  // success clears the quarantine row — self-healed
  await store.finishNodeJob(node.token, node.session.session_id, j4.id, j4.lease_token, "done", "ok");
  const gone = store.db.prepare("SELECT COUNT(*) c FROM harness_health WHERE node_id=? AND harness='claude'").get(node.node_id) as any;
  expect(gone.c).toBe(0);
});

it("a failed job that emitted UW-RESULT is task-level, not harness breakage", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node);
  await store.createTask(task());
  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed",
    "command not found\nUW-RESULT branch=uw/x head=abc pr=none tests=fail");
  const row = store.db.prepare("SELECT COUNT(*) c FROM harness_health WHERE node_id=?").get(node.node_id) as any;
  expect(row.c).toBe(0);
});

it("gh-327: hook-decided failures never quarantine the harness or mark quota", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node);
  for (const [reason, text] of [
    ["hook_blocked", "blocked by pre_exec hook gate: requires approval\ncommand not found"],
    ["hook_skipped", "skipped by pre_exec hook gate: rate limit window"],
    ["hook_failed", "pre_exec hook gate failed (fail_closed): 402 Payment Required"],
  ] as const) {
    await store.createTask(task());
    const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(j.agent_id).toBe("claude@box");
    await store.finishNodeJob(node.token, node.session.session_id, j.id, j.lease_token, "failed", text, { outcome_reason: reason });
    expect((store.db.prepare("SELECT outcome_reason FROM jobs WHERE id=?").get(j.id) as any).outcome_reason).toBe(reason);
  }
  expect((store.db.prepare("SELECT COUNT(*) c FROM harness_health WHERE node_id=?").get(node.node_id) as any).c).toBe(0);
  expect((store.db.prepare("SELECT COUNT(*) c FROM provider_quota").get() as any).c).toBe(0);
});

it("promotes free_fallback harnesses while any ready harness is quota-blocked", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node, READY_CAPS([
    { id: "claude", quota: { state: "exhausted", resets_at: new Date(Date.now() + 3600_000).toISOString() } },
    { id: "codex" },
    { id: "devin" },
  ]));
  const t = await store.createTask(task());
  const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j.task_id).toBe(t.id);
  expect(j.agent_id).toBe("devin@box");   // zero-cost promoted ahead of codex
});

it("self-claim pickup delivers for non-top harnesses, not just claude", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node, READY_CAPS([{ id: "claude" }, { id: "kimi" }]));
  const t = await store.createTask(task());
  const c = await store.claimTask(t.id, "kimi@box");
  expect(c.error).toBeUndefined();
  // unconstrained, the match would pick claude@box first and the claim check
  // would reject it — the claim must steer matching to kimi itself
  const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j.task_id).toBe(t.id);
  expect(j.agent_id).toBe("kimi@box");
});

it("heartbeat refreshes capabilities_observed_at for a quiet node", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node);
  store.db.prepare("UPDATE nodes SET capabilities_observed_at=?, capabilities_version=1").run(new Date(Date.now() - 3600_000).toISOString());
  const hb = await store.nodeHeartbeat(node.token, node.session.session_id, { capabilities_version: 1 });
  expect(hb.error).toBeUndefined();
  const row = store.db.prepare("SELECT capabilities_observed_at FROM nodes WHERE id=?").get(node.node_id ?? hb.node_id) as { capabilities_observed_at: string };
  expect(Date.parse(row.capabilities_observed_at)).toBeGreaterThan(Date.now() - 60_000);
});

it("gh-175: poll dispatches the high-fan-out task before an older same-priority leaf; blocked tasks stay excluded", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const leaf = await store.createTask(task({ title: "leaf" }));
  const hub = await store.createTask(task({ title: "hub" }));
  const deps = [];
  for (const n of [1, 2, 3]) deps.push(await store.createTask(task({ title: `dep ${n}`, blocked_by: [hub.id] })));
  // leaf is older: plain priority+FIFO would dispatch it first
  store.db.prepare("UPDATE tasks SET updated_at=datetime('now','-1 hour') WHERE id=?").run(leaf.id);
  store.db.prepare("UPDATE tasks SET updated_at=datetime('now') WHERE id<>?").run(leaf.id);
  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.task_id).toBe(hub.id);
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [j1.id]);
  expect(j2.task_id).toBe(leaf.id);
  // hub's dependents are blocked (hub not done) — a fresh node finds nothing
  // dispatchable: hub/leaf have live jobs, the three dependents are skipped
  const other = await enrolled(store, "other");
  await attest(store, other);
  const j3 = await store.pollNodeJob(other.token, other.session.session_id, 0);
  expect(j3.empty).toBe(true);
  expect(j3.match.skipped.blocked_deps).toBe(3);
  expect(j3.match.skipped.live_job).toBe(2);
});

// gh-250: a slot whose /finish failed transiently drops the job from its
// held_job_ids. The next poll must re-deliver that held job (so the journaled
// outcome gets reported) rather than lease new queued work while capacity
// remains — otherwise the lease silently expires and the result is lost.
it("re-delivers a held job after a failed finish instead of leasing new work (gh-250)", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);                                // max_concurrency 4 → capacity remains
  const sid = node.session.session_id;
  const tx = await store.createTask(task({ title: "X" }));
  const x = await store.pollNodeJob(node.token, sid, 0);
  expect(x.task_id).toBe(tx.id);
  const ty = await store.createTask(task({ title: "Y" }));  // new work is available

  // Positive: the slot ran X, /finish 5xx'd, X left activeJobs → the next poll
  // carries no held ids. X comes back on the same lease; Y is not leased.
  const redelivered = await store.pollNodeJob(node.token, sid, 0, undefined, []);
  expect(redelivered.id).toBe(x.id);
  expect(redelivered.lease_token).toBe(x.lease_token);
  const done = await store.finishNodeJob(node.token, sid, x.id, redelivered.lease_token, "done", "journaled result");
  expect(done.error).toBeUndefined();
  expect(store.getJob(x.id).status).toBe("done");

  // Negative: a slot still holding a job excludes it via held_job_ids, so
  // another slot leases new work instead of livelocking on the held job.
  const y = await store.pollNodeJob(node.token, sid, 0);
  expect(y.task_id).toBe(ty.id);
  const tz = await store.createTask(task({ title: "Z" }));
  const z = await store.pollNodeJob(node.token, sid, 0, undefined, [y.id]);
  expect(z.task_id).toBe(tz.id);
  expect(z.id).not.toBe(y.id);
});

it("review-first: a review task outranks an older open feature (gh-255)", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const feat = await store.createTask(task({ title: "feature first" }));
  const subj = await store.createTask(task({ title: "subject" }));
  await store.reportEvidence({ task_id: subj.id, agent_id: "agent-A", kind: "test_run", output: "ok" });
  await store.setTaskStatus(subj.id, "in_review", "agent-A");
  const rev = await store.createTask(task({ title: "review second", type: "review", review_of: subj.id, review_kind: "code" }));

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.task_id).toBe(rev.id);
  // Second slot: the feature forms a job once the review is running.
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [j1.id]);
  expect(j2.task_id).toBe(feat.id);
});

it("review_first:false restores plain priority/age ordering (gh-255)", async () => {
  setDispatch({ review_first: false });
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const feat = await store.createTask(task({ title: "feature first" }));
  const subj = await store.createTask(task({ title: "subject" }));
  await store.reportEvidence({ task_id: subj.id, agent_id: "agent-A", kind: "test_run", output: "ok" });
  await store.setTaskStatus(subj.id, "in_review", "agent-A");
  await store.createTask(task({ title: "review second", type: "review", review_of: subj.id, review_kind: "code" }));

  const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j.task_id).toBe(feat.id);
});

it("review_wip_limit gates non-review dispatch until the lane drains (gh-256)", async () => {
  setDispatch({ review_wip_limit: 1 });
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const s1 = await store.createTask(task({ title: "subject 1" }));
  const s2 = await store.createTask(task({ title: "subject 2" }));
  await store.reportEvidence({ task_id: s1.id, agent_id: "agent-A", kind: "test_run", output: "ok" });
  await store.reportEvidence({ task_id: s2.id, agent_id: "agent-A", kind: "test_run", output: "ok" });
  await store.setTaskStatus(s1.id, "in_review", "agent-A");
  await store.setTaskStatus(s2.id, "in_review", "agent-A"); // 2 in_review > limit 1
  const feat = await store.createTask(task({ title: "new feature" }));
  const rev = await store.createTask(task({ title: "review work", type: "review", review_of: s1.id, review_kind: "code" }));

  const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j.task_id).toBe(rev.id); // review work still dispatches under the gate
  const again = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [j.id]);
  expect(again.empty).toBe(true);
  expect(again.match.skipped.wip_gate).toBeGreaterThanOrEqual(1);
});

it("finishNodeJob moving a subject to in_review notifies watchers of linked review tasks (gh-324)", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const subj = await store.createTask(task({ title: "subject impl" }));
  const rev = await store.createTask(task({ title: "review subject", type: "review", review_of: subj.id, review_kind: "code" }));
  await store.watchTask("rev-agent", rev.id);

  const job = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(job.task_id).toBe(subj.id);
  await store.reportEvidence({ task_id: subj.id, agent_id: job.agent_id, kind: "test_run", exit_code: 0, output: "tests pass" });
  await store.finishNodeJob(node.token, node.session.session_id, job.id, job.lease_token, "done", "UW-RESULT branch=uw/x head=abc pr=none tests=pass");

  const mail = await store.inbox("rev-agent");
  expect(mail).toHaveLength(1);
  expect(mail[0].body).toContain("unblocked");
});

it("poll injects blocker-resolution resume context into launch prompt on re-dispatch (gh-324)", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const blocker = await store.createTask(task({ title: "prereq API" }));
  const dep = await store.createTask(task({ title: "downstream feature", blocked_by: [blocker.id] }));
  const blockedArt = await store.postArtifact({ task_id: dep.id, agent_id: "claude@node", kind: "blocked", content: "waiting on prereq API" });

  // Complete the blocker (scoped so dispatcher doesn't claim dep for agent-a)
  // so dep becomes unblocked and receives its resolution note.
  await store.reportEvidence({ task_id: blocker.id, agent_id: "agent-a", kind: "test_run", exit_code: 0, output: "PR #99 merged", ac_ids: ["ac-1"] });
  await store.completeTask(blocker.id, "agent-a", true);

  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(leased.task_id).toBe(dep.id);
  const prompt = leased.node_spec.payload.prompt;
  expect(prompt).toContain("RESUMING AFTER BLOCKER RESOLVED:");
  expect(prompt).toContain(blocker.id);
  expect(prompt).toContain(blockedArt.id);
});

// gh-669 epic lanes: policy.dispatch.lanes.<cluster>.max_inflight caps live
// jobs per cluster at dispatch formation.
it("lane max_inflight:1 serializes a cluster — sibling waits as skip_lane_cap until the first finishes (gh-669)", async () => {
  setDispatch({ lanes: { "lane-x": { max_inflight: 1 } } });
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const a = await store.createTask(task({ title: "lane a", cluster: "lane-x" }));
  const b = await store.createTask(task({ title: "lane b", cluster: "lane-x" }));

  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.task_id).toBe(a.id);
  const wait = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [j1.id]);
  expect(wait.empty).toBe(true);
  expect(wait.match.skipped.lane_cap).toBe(1);
  expect(store.nodeQuery("SELECT COUNT(*) c FROM jobs WHERE status IN ('queued','running')")[0].c).toBe(1);

  // board rollup reflects live state: 2 tasks, 1 in flight, cap 1.
  const lanes = (await store.board()).lanes;
  expect(lanes).toEqual([expect.objectContaining({ cluster: "lane-x", total: 2, in_flight: 1, max_inflight: 1, done: 0 })]);

  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "done", "UW-RESULT ok");
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [j1.id]);
  expect(j2.task_id).toBe(b.id);
});

it("lane caps leave other clusters and unclustered work unaffected (gh-669)", async () => {
  setDispatch({ lanes: { "lane-x": { max_inflight: 1 } } });
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node, READY_CAPS([{ id: "claude" }, { id: "codex" }], { max_concurrency: 8 }));
  const a = await store.createTask(task({ title: "lane a", cluster: "lane-x" }));
  await store.createTask(task({ title: "lane b", cluster: "lane-x" }));
  const y1 = await store.createTask(task({ title: "y1", cluster: "lane-y" }));
  const y2 = await store.createTask(task({ title: "y2", cluster: "lane-y" }));
  const free = await store.createTask(task({ title: "unclustered" }));

  const seen: string[] = [];
  const held: string[] = [];
  for (let i = 0; i < 5; i++) {
    const j = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, held);
    if (j.empty) { expect(j.match?.skipped.lane_cap).toBe(1); break; }
    seen.push(j.task_id); held.push(j.id);
  }
  // lane-x got one slot; uncapped lane-y ran both in parallel; unclustered ran.
  expect(seen.sort()).toEqual([a.id, y1.id, y2.id, free.id].sort());
  const byLane = Object.fromEntries((await store.board()).lanes.map((l: any) => [l.cluster, l]));
  expect(byLane["lane-x"]).toMatchObject({ in_flight: 1, max_inflight: 1, total: 2 });
  expect(byLane["lane-y"]).toMatchObject({ in_flight: 2, max_inflight: null, total: 2 });
  expect(byLane[""]).toBeUndefined();
});

// gh-717: dep-blocked tasks used to fill the ranked candidate window (ranking
// boosts unblockers) and starve every runnable task behind them.
it("gh-717: >window dep-blocked tasks ranking above a runnable task do not starve it", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const runnable = await store.createTask(task({ title: "runnable", priority: 3 }));
  const blocker = await store.createTask(task({ title: "held blocker", priority: 3 }));
  await store.claimTask(blocker.id, "someone@else");                    // blocker unfinished, not dispatchable
  const blocked: string[] = [];
  for (let i = 0; i < 30; i++) {
    const t = await store.createTask(task({ title: `blocked ${i}`, priority: 0 }));
    store.updateTask(t.id, { blocked_by: [blocker.id] }, "test");
    blocked.push(t.id);
  }
  // give each blocked task a dependent so ranking boosts it (fan-out)
  for (const id of blocked) await store.createTask(task({ title: `dependent of ${id}`, priority: 0, blocked_by: [id] }));

  const res = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(res.empty).toBeUndefined();
  expect(res.task_id).toBe(runnable.id);                                // a job formed for the runnable task
  // negative: with the runnable task leased, nothing dep-blocked ever dispatches
  const res2 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [res.id]);
  expect(res2.empty).toBe(true);
  expect(res2.match.formed).toBe(false);
  expect(res2.match.skipped.blocked_deps).toBe(60);                     // 30 blocked + 30 dependents, still explained
  expect(store.nodeQuery("SELECT COUNT(*) c FROM jobs WHERE task_id<>?", [runnable.id])[0].c).toBe(0);
});

it("gh-717: review task with in_review subject passes the pool dep filter when blocked_by the subject", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const subj = await store.createTask(task({ title: "subject" }));
  await store.reportEvidence({ task_id: subj.id, agent_id: "agent-A", kind: "test_run", output: "ok" });
  await store.setTaskStatus(subj.id, "in_review", "agent-A");
  const review = await store.createTask(task({ title: "review it", type: "review", review_of: subj.id, review_kind: "code" }));
  store.updateTask(review.id, { blocked_by: [subj.id] }, "test");
  const normal = await store.createTask(task({ title: "normal blocked", blocked_by: [subj.id] }));
  const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(leased.task_id).toBe(review.id);
  const res2 = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [leased.id]);
  expect(res2.empty).toBe(true);
  expect(res2.match.skipped.blocked_deps).toBe(1);
  expect(store.nodeQuery("SELECT COUNT(*) c FROM jobs WHERE task_id=?", [normal.id])[0].c).toBe(0);
});
it("gh-761: fleet autonomy pause blocks pull-through dispatch and resume restores it", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  await store.createTask(task());
  await store.setAutonomyState("fleet", true, "tester", "freeze");

  const paused = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(paused.empty).toBe(true);
  expect(paused.match.skipped.autonomy_paused).toBeGreaterThanOrEqual(1);

  await store.setAutonomyState("fleet", false, "tester", "thaw");
  const resumed = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(resumed.empty).toBeUndefined();
  expect(resumed.node_spec.kind).toBe("launch-agent");
});

it("gh-761: repo autonomy pause blocks feature and subject-derived review dispatch for that repo only", async () => {
  const { store } = fixture();
  const node = await enrolled(store);
  await attest(store, node);
  const subj = await store.createTask(task({ title: "paused repo subject" }));
  await store.reportEvidence({ task_id: subj.id, agent_id: "agent-A", kind: "test_run", output: "ok" });
  await store.setTaskStatus(subj.id, "in_review", "agent-A");
  await store.createTask(task({ title: "review paused repo subject", type: "review", review_of: subj.id, review_kind: "code", spec_ref: null }));
  await store.createTask(task({ title: "paused repo feature" }));
  // Regression for gh-761 review: a paused repo must not consume the whole
  // candidate pool/window and starve eligible work behind it. Exceed
  // DISPATCH_CANDIDATE_POOL so filtering only after the pool LIMIT would fail.
  for (let i = 0; i < 205; i++) {
    await store.createTask(task({ title: `paused repo filler ${i}`, priority: 1, spec_ref: `https://github.com/underwright/underwright/issues/${100 + i}` }));
  }
  const otherTask = await store.createTask(task({ title: "other repo work", priority: 2, spec_ref: "https://github.com/alandennis1024/omnigent/issues/1" }));
  await store.setAutonomyState("underwright/underwright", true, "tester", "repo freeze");

  const other = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(other.empty).toBeUndefined();
  expect(other.task_id).toBe(otherTask.id);
  const pausedRest = await store.pollNodeJob(node.token, node.session.session_id, 0, undefined, [other.id]);
  expect(pausedRest.empty).toBe(true);
  expect(pausedRest.match.skipped.repo_paused).toBeGreaterThanOrEqual(206);
});

// gh-800: identical environment signatures trip a (node, harness) breaker.
const codexMiss = (home: string) =>
  `could not create PATH aliases: CODEX_HOME points to "${home}", but that path does not exist`;

function backdateJob(store: any, id: string, minutes = 20) {
  store.db.prepare("UPDATE jobs SET finished_at=? WHERE id=?").run(new Date(Date.now() - minutes * 60_000).toISOString(), id);
}

function decisionsFor(store: any, taskId: string) {
  return (store.db.prepare(
    "SELECT data FROM events WHERE entity_type='task' AND entity_id=? AND action='dispatch_decision' ORDER BY id",
  ).all(taskId) as { data: string }[]).map(r => JSON.parse(r.data));
}

it("gh-800: two identical env signatures make the third dispatch skip that pair", async () => {
  const { store } = fixture();
  setDispatch({ harness_order: ["codex", "claude"] });
  const node = await enrolled(store, "box");
  await attest(store, node);
  // Close each failed task so the next poll is a new task on the same
  // pair. Leaving it open would retry it on the other harness (gh-800
  // retry-must-change) and never record a second codex hit.
  for (const home of ["/home/alan/.codex-seat-gmail", "/home/alan/.codex-seat-covasant"]) {
    const created = await store.createTask(task());
    const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
    expect(j.task_id).toBe(created.id);
    expect(j.agent_id).toBe("codex@box");
    await store.finishNodeJob(node.token, node.session.session_id, j.id, j.lease_token, "failed", codexMiss(home));
    backdateJob(store, j.id);
    store.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(created.id);
  }
  const row = store.db.prepare("SELECT failures, tripped, signature_text FROM error_signatures WHERE harness='codex'").get() as any;
  expect(row.failures).toBe(2);
  expect(row.tripped).toBe(1);
  expect(row.signature_text).toContain("CODEX_HOME");
  expect(row.signature_text).not.toContain("gmail");

  const third = await store.createTask(task());
  const j3 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j3.task_id).toBe(third.id);
  expect(j3.agent_id).toBe("claude@box");
  const named = decisionsFor(store, third.id);
  expect(named.some((d: any) => d.decision === "skip_pair" && String(d.reason).includes("error_signature:") && String(d.reason).includes("CODEX_HOME"))).toBe(true);
  // the pair itself did not take a third failure
  expect((store.db.prepare("SELECT failures FROM error_signatures WHERE harness='codex'").get() as any).failures).toBe(2);

  // a successful job on the other harness does not restore codex
  await store.finishNodeJob(node.token, node.session.session_id, j3.id, j3.lease_token, "done", "ok");
  expect((store.db.prepare("SELECT COUNT(*) c FROM error_signatures WHERE harness='codex'").get() as any).c).toBe(1);

  // a stale passing smoke does not restore; a fresh one does
  const capsWith = (codexSmoke: object) => ({
    protocol_version: 1 as const,
    max_concurrency: 4,
    supported_operation_kinds: ["launch-agent"],
    features: ["launch-model-flag"],
    harnesses: [
      { id: "codex", installed: true, auth_status: "ready" as const, quota: { state: "available" as const }, smoke: codexSmoke },
      { id: "claude", installed: true, auth_status: "ready" as const, quota: { state: "available" as const } },
    ],
  });
  await attest(store, node, capsWith({ ok: true, at: new Date(Date.now() - 60 * 60_000).toISOString() }));
  expect((store.db.prepare("SELECT COUNT(*) c FROM error_signatures WHERE harness='codex'").get() as any).c).toBe(1);
  await attest(store, node, capsWith({ ok: true, at: new Date().toISOString(), duration_ms: 20 }));
  expect((store.db.prepare("SELECT COUNT(*) c FROM error_signatures").get() as any).c).toBe(0);
  const fourth = await store.createTask(task());
  const j4 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j4.task_id).toBe(fourth.id);
  expect(j4.agent_id).toBe("codex@box");
});

it("gh-800: a retry must change harness, and defers with the signature when nothing else can run", async () => {
  const { store } = fixture();
  const node = await enrolled(store, "box");
  await attest(store, node);
  const t = await store.createTask(task());
  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.agent_id).toBe("claude@box");
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed", codexMiss("/x/a"));
  backdateJob(store, j1.id);
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j2.task_id).toBe(t.id);
  expect(j2.agent_id).toBe("codex@box");
  expect(decisionsFor(store, t.id).some((d: any) => d.decision === "retry_must_change" && String(d.reason).includes("error_signature:"))).toBe(true);
});

it("gh-800: with no other node, harness, or seat the retry defers and names the signature", async () => {
  const { store } = fixture();
  const only = await enrolled(store, "solo");
  await attest(store, only, READY_CAPS([{ id: "claude" }]));
  const stuck = await store.createTask(task());
  const failed = await store.pollNodeJob(only.token, only.session.session_id, 0);
  expect(failed.agent_id).toBe("claude@solo");
  await store.finishNodeJob(only.token, only.session.session_id, failed.id, failed.lease_token, "failed", codexMiss("/x/only"));
  backdateJob(store, failed.id);
  const again = await store.pollNodeJob(only.token, only.session.session_id, 0);
  expect(again.empty).toBe(true);
  expect(again.match.skipped.error_signature).toBeGreaterThanOrEqual(1);
  const parked = store.db.prepare("SELECT reason FROM dispatch_deferrals WHERE task_id=?").get(stuck.id) as any;
  expect(parked.reason).toContain("error_signature:");
  expect(parked.reason).toContain("CODEX_HOME");
  expect((store.db.prepare("SELECT COUNT(*) c FROM jobs WHERE task_id=?").get(stuck.id) as any).c).toBe(1);
  expect((store.db.prepare("SELECT status FROM tasks WHERE id=?").get(stuck.id) as any).status).toBe("open");
});

it("gh-800: a same-harness retry rotates to a different seat", async () => {
  const { store } = fixture();
  const p = JSON.parse(readFileSync(policyFile, "utf8"));
  p.watch = { codex_seats: ["/home/alan/.codex-seat-gmail", "/home/alan/.codex-seat-covasant"] };
  p.dispatch.harness_order = ["codex"];
  writeFileSync(policyFile, JSON.stringify(p));
  const node = await enrolled(store, "box");
  await attest(store, node, READY_CAPS([{ id: "codex" }]));
  const t = await store.createTask(task());
  const j1 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j1.agent_id).toBe("codex@box");
  await store.finishNodeJob(node.token, node.session.session_id, j1.id, j1.lease_token, "failed", codexMiss("/home/alan/.codex-seat-gmail"));
  backdateJob(store, j1.id);
  const j2 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j2.task_id).toBe(t.id);
  expect(j2.agent_id).toBe("codex@box");
  expect(j2.node_spec.env.CODEX_HOME).toBe("/home/alan/.codex-seat-covasant");
  expect(j2.node_spec.env.UW_SEAT).toBe("covasant");
});

it("gh-800: a repeated placement moves to another node instead of deferring", async () => {
  const { store } = fixture();
  const a = await enrolled(store, "box");
  const b = await enrolled(store, "other");
  await attest(store, a, READY_CAPS([{ id: "claude" }]));
  await attest(store, b, READY_CAPS([{ id: "claude" }]));
  const t = await store.createTask(task());
  const j1 = await store.pollNodeJob(a.token, a.session.session_id, 0);
  expect(j1.agent_id).toBe("claude@box");
  await store.finishNodeJob(a.token, a.session.session_id, j1.id, j1.lease_token, "failed", codexMiss("/x/a"));
  backdateJob(store, j1.id);
  const skip = await store.pollNodeJob(a.token, a.session.session_id, 0);
  expect(skip.empty).toBe(true);
  expect(store.db.prepare("SELECT task_id FROM dispatch_deferrals WHERE task_id=?").get(t.id)).toBeUndefined();
  const j2 = await store.pollNodeJob(b.token, b.session.session_id, 0);
  expect(j2.task_id).toBe(t.id);
  expect(j2.agent_id).toBe("claude@other");
});

it("gh-800: a work failure does not trip the breaker", async () => {
  const { store } = fixture();
  setDispatch({ harness_order: ["codex"] });
  const node = await enrolled(store, "box");
  await attest(store, node, READY_CAPS([{ id: "codex" }]));
  for (let n = 0; n < 2; n++) {
    await store.createTask(task());
    const j = await store.pollNodeJob(node.token, node.session.session_id, 0);
    await store.finishNodeJob(node.token, node.session.session_id, j.id, j.lease_token, "failed", "AssertionError: expected 1 to equal 2");
    backdateJob(store, j.id);
  }
  expect((store.db.prepare("SELECT COUNT(*) c FROM error_signatures").get() as any).c).toBe(0);
  // The two failed tasks are still open and older, so the next poll may
  // resume one of them. Either way the harness stays codex — a work failure
  // does not trip the pair or force a placement change.
  const j3 = await store.pollNodeJob(node.token, node.session.session_id, 0);
  expect(j3.empty).toBeUndefined();
  expect(j3.agent_id).toBe("codex@box");
});
