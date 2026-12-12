import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";
import { chooseReviewer, familyHarnesses, harnessFamily, implementerFromRecords } from "../src/dispatcher.js";
import { SWEEPER_ACTOR } from "../src/delivery.js";
import { completionReview, type Policy } from "../src/policy.js";

// gh-90: completion auto-spawns a linked review task (pipeline stage),
// routed to a different harness family, at most one per (task, review_kind).

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const SPEC = "https://github.com/underwright/underwright/issues/9090";
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
const cleanup: (() => unknown)[] = [];

const BASE_POLICY = {
  dod: {},
  enforcement: "observe",
  lifecycle: { enabled: true, pipelines: {} as Record<string, unknown> },
  dispatcher: { enabled: true, idle_minutes: 60, review: { require_different_harness: true, prefer_stronger: false, require_tier_floor: false } },
  dispatch: {
    enabled: true,
    default_workspace: "underwright",
    workspaces: { "underwright/underwright": "underwright" },
    harness_order: ["claude", "claude-code", "codex"],
  },
};

function writePolicy(pol: object) {
  const dir = mkdtempSync(join(tmpdir(), "uw-auto-review-pol-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
  writeFileSync(process.env.UNDERWRIGHT_POLICY, JSON.stringify(pol));
}

beforeEach(() => writePolicy(BASE_POLICY));
afterEach(async () => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  for (const f of cleanup.splice(0).reverse()) await f();
});

describe("completionReview (pure pipeline rule)", () => {
  const pol = (lifecycle?: object): Policy => ({
    dod: {}, enforcement: "observe",
    ...(lifecycle ? { lifecycle } : {}),
  } as Policy);

  it("positive: lifecycle on → code review for features, design review for architecture/design", () => {
    expect(completionReview({ type: "feature" }, pol({ enabled: true }))).toEqual({ kind: "code", source: "pipeline" });
    expect(completionReview({ type: "bug" }, pol({}))).toEqual({ kind: "code", source: "pipeline" });
    expect(completionReview({ type: "architecture" }, pol({ enabled: true }))).toEqual({ kind: "design", source: "pipeline" });
    expect(completionReview({ type: "design" }, pol({ enabled: true }))).toEqual({ kind: "design", source: "pipeline" });
  });

  it("per-type and default pipeline overrides", () => {
    const lc = { enabled: true, pipelines: { docs: { review: false }, spike: { review_kind: "design" }, default: { review_kind: "design" } } };
    expect(completionReview({ type: "docs" }, pol(lc))).toBeNull();
    expect(completionReview({ type: "spike" }, pol(lc))?.kind).toBe("design");
    expect(completionReview({ type: "feature" }, pol(lc))?.kind).toBe("design");
    const off = { enabled: true, pipelines: { default: { review: false }, bug: { review: true } } };
    expect(completionReview({ type: "feature" }, pol(off))).toBeNull();
    expect(completionReview({ type: "bug" }, pol(off))?.kind).toBe("code");
  });

  it("negative: no lifecycle block, lifecycle.enabled=false, review-of-review and process tasks never spawn", () => {
    expect(completionReview({ type: "feature" }, pol())).toBeNull();
    expect(completionReview({ type: "feature" }, pol({ enabled: false }))).toBeNull();
    for (const type of ["review", "groom", "triage", "retro", "deploy"]) {
      expect(completionReview({ type }, pol({ enabled: true }))).toBeNull();
    }
    expect(completionReview({ type: "feature", review_of: "x" }, pol({ enabled: true }))).toBeNull();
  });

  it("rubric review.auto still opts a repo in when the lifecycle is off (gh-155)", () => {
    const rubric = { review: { auto: true, types: ["bug"] } };
    expect(completionReview({ type: "bug" }, pol(), rubric)).toEqual({ kind: "code", source: "rubric" });
    expect(completionReview({ type: "feature" }, pol(), rubric)).toBeNull();
  });
});

describe("harness families (gh-68 / gh-90)", () => {
  it("aliases fold into one family", () => {
    expect(harnessFamily("claude-code@a")).toBe("claude");
    expect(harnessFamily("claude-sdk")).toBe("claude");
    expect(harnessFamily("command-code@b")).toBe("cmdc");
    expect(harnessFamily("antigravity@c")).toBe("agy");
    expect(harnessFamily("codex@d")).toBe("codex");
    expect([...familyHarnesses("claude@x", ["claude", "claude-code", "codex", "cmdc"])].sort()).toEqual(["claude", "claude-code"]);
    expect(familyHarnesses(null, ["claude"]).size).toBe(0);
  });

  it("chooseReviewer never picks the implementer's family when separation is required", () => {
    const args = { max: 0, requireDifferentHarness: true, preferStronger: false, designReview: false };
    expect(chooseReviewer({ ...args, implementer: "claude@a", agents: [{ id: "claude-code@b", workload: 0 }, { id: "codex@c", workload: 9 }] })).toBe("codex@c");
    // negative: only same-family candidates → nobody (review stays open)
    expect(chooseReviewer({ ...args, implementer: "claude@a", agents: [{ id: "claude-code@b", workload: 0 }, { id: "claude-sdk@c", workload: 0 }] })).toBeNull();
  });
});

type Factory = () => Promise<any>;
const sqlite: Factory = async () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-auto-review-"));
  const store = new SqliteStore(join(dir, "t.db"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanup.push(() => store.close());
  return store;
};
const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
const pg: Factory = async () => {
  const store = await PgStore.connect(PG_URL!);
  cleanup.push(() => (store as any).close?.());
  return store;
};

const backends: [string, Factory, boolean][] = [["sqlite", sqlite, false], ["postgres", pg, !PG_URL]];

for (const [name, make, skip] of backends) {
  describe.skipIf(skip)(`auto-spawn on completion (${name})`, () => {
    const uniq = () => randomBytes(4).toString("hex");

    async function finished(store: any, implementer: string, over: Record<string, unknown> = {}) {
      const t = await store.createTask({ title: `ship ${uniq()}`, spec_ref: SPEC, type: "feature", estimate: "M", ac_ids: ["ac1"], ...over });
      expect((await store.claimTask(t.id, implementer)).error).toBeUndefined();
      await store.reportEvidence({ task_id: t.id, agent_id: implementer, kind: "test_run", output: "ok", exit_code: 0, ac_ids: ["ac1"] });
      return t;
    }
    const reviewsOf = async (store: any, id: string) => {
      const ids = ((await store.getTask(id)).reviews ?? []) as string[];
      return Promise.all(ids.map(r => store.getTask(r)));
    };

    it("auto-spawn: completing a feature creates one linked code review, audited", async () => {
      const store = await make();
      const t = await finished(store, "claude@impl");
      expect((await store.completeTask(t.id, "claude@impl")).completed).toBe(t.id);
      const reviews = await reviewsOf(store, t.id);
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({ type: "review", review_of: t.id, review_kind: "code", spec_ref: SPEC, created_by: "pipeline" });
      const audit = (await store.auditLog(500)) as any[];
      const ev = audit.find(e => e.entity_id === t.id && e.action === "review_spawned");
      expect(ev).toBeTruthy();
      expect(typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data).toMatchObject({ review_id: reviews[0].id, review_kind: "code" });
    });

    it("auto-spawn: architecture work gets a design review", async () => {
      const store = await make();
      const t = await finished(store, "codex@impl", { type: "architecture" });
      await store.completeTask(t.id, "codex@impl");
      const reviews = await reviewsOf(store, t.id);
      expect(reviews.map(r => r.review_kind)).toEqual(["design"]);
    });

    it("negative: completing a review, or a type opted out by pipeline, spawns nothing", async () => {
      writePolicy({ ...BASE_POLICY, lifecycle: { enabled: true, pipelines: { docs: { review: false } } } });
      const store = await make();
      const d = await finished(store, "claude@impl", { type: "docs" });
      await store.completeTask(d.id, "claude@impl");
      expect(await reviewsOf(store, d.id)).toHaveLength(0);

      const t = await finished(store, "claude@impl");
      await store.completeTask(t.id, "claude@impl");
      const [review] = await reviewsOf(store, t.id);
      await store.releaseTask(review.id, (await store.getTask(review.id)).claim?.agent_id ?? "x");
      expect((await store.claimTask(review.id, "codex@rev")).error).toBeUndefined();
      await store.reportEvidence({ task_id: review.id, agent_id: "codex@rev", kind: "review", output: "LGTM", exit_code: 0, ac_ids: ["ac1"] });
      expect((await store.completeTask(review.id, "codex@rev")).completed).toBe(review.id);
      expect(await reviewsOf(store, review.id)).toHaveLength(0);
    });

    it("negative: lifecycle.enabled=false (and no rubric) spawns nothing", async () => {
      writePolicy({ ...BASE_POLICY, lifecycle: { enabled: false } });
      const store = await make();
      const t = await finished(store, "claude@impl");
      await store.completeTask(t.id, "claude@impl");
      expect(await reviewsOf(store, t.id)).toHaveLength(0);
    });

    it("idempotent: retried completion, reopen+recomplete and a prior manual review never double-spawn", async () => {
      const store = await make();
      const t = await finished(store, "claude@impl");
      await store.completeTask(t.id, "claude@impl");
      await store.completeTask(t.id, "claude@impl"); // retry on a done task
      expect(await reviewsOf(store, t.id)).toHaveLength(1);

      // reopen → recomplete: the existing (even finished) review of this kind satisfies the stage
      const [review] = await reviewsOf(store, t.id);
      await store.setTaskStatus(review.id, "done", "codex@rev");
      await store.setTaskStatus(t.id, "open", "human"); // reopened for rework
      expect((await store.claimTask(t.id, "claude@impl")).error).toBeUndefined();
      await store.completeTask(t.id, "claude@impl");
      expect(await reviewsOf(store, t.id)).toHaveLength(1);

      // a manual review created before completion is reused, not duplicated
      const u = await finished(store, "claude@impl");
      const manual = await store.createTask({ title: "manual review", type: "review", review_of: u.id, review_kind: "code", estimate: "M", ac_ids: ["ac1"] });
      expect(manual.error).toBeUndefined();
      await store.completeTask(u.id, "claude@impl");
      const us = await reviewsOf(store, u.id);
      expect(us.map(r => r.id)).toEqual([manual.id]);
      const spawned = ((await store.auditLog(1000)) as any[]).filter(e => e.action === "review_spawned" && (e.entity_id === t.id || e.entity_id === u.id));
      expect(spawned).toHaveLength(1);
    });

    it("harness-separation (mailbox): the spawned review is dispatched to another family", async () => {
      const store = await make();
      // Recent actors are the reviewer pool: same-family claude-code and a codex agent.
      for (const a of ["claude-code@peer", "codex@peer"]) {
        const warm = await store.createTask({ title: `warm ${a} ${uniq()}`, spec_ref: SPEC, type: "chore", estimate: "S", ac_ids: ["ac1"] });
        await store.claimTask(warm.id, a);
        await store.releaseTask(warm.id, a);
      }
      const t = await finished(store, "claude@impl");
      await store.completeTask(t.id, "claude@impl");
      const [review] = await reviewsOf(store, t.id);
      expect(review.claim?.agent_id).toBe("codex@peer");
    });
  });
}

// Pull-through node dispatch (SQLite — the PG variant shares the same code path via nodeQuery).
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
async function enrolled(store: any, harnesses: string[]) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "box", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  const r = await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"], features: [],
    harnesses: harnesses.map(id => ({ id, installed: true, auth_status: "ready", quota: { state: "available" } })),
  });
  expect(r.error).toBeUndefined();
  return { token: issued.token, session_id: session.session_id };
}

async function pendingReview(store: any) {
  writePolicy({ ...BASE_POLICY, dispatcher: { ...BASE_POLICY.dispatcher, enabled: false } });
  const t = await store.createTask({ title: "impl", spec_ref: SPEC, type: "feature", estimate: "M", ac_ids: ["ac1"] });
  await store.claimTask(t.id, "claude@impl");
  await store.reportEvidence({ task_id: t.id, agent_id: "claude@impl", kind: "test_run", output: "ok", exit_code: 0, ac_ids: ["ac1"] });
  await store.completeTask(t.id, "claude@impl");
  const [rid] = (await store.getTask(t.id)).reviews;
  expect((await store.getTask(rid)).status).toBe("open");
  return rid as string;
}

describe("harness-separation (pull-through dispatch)", () => {
  it("positive: a claude-implemented review dispatches to codex even though claude is first in harness_order", async () => {
    const store = await sqlite();
    const rid = await pendingReview(store);
    const node = await enrolled(store, ["claude", "claude-code", "codex"]);
    const job = await store.pollNodeJob(node.token, node.session_id, 0);
    expect(job.task_id).toBe(rid);
    expect(job.node_spec.payload.harness).toBe("codex");
  });

  it("negative: a node with only claude-family harnesses never takes the review", async () => {
    const store = await sqlite();
    const rid = await pendingReview(store);
    const node = await enrolled(store, ["claude", "claude-code"]);
    const job = await store.pollNodeJob(node.token, node.session_id, 0);
    expect(job.empty).toBe(true);
    expect(job.match.skipped.no_harness).toBe(1);
    expect((await store.getTask(rid)).status).toBe("open");
  });

  it("separation off: require_different_harness=false lets the same family take it", async () => {
    const store = await sqlite();
    const rid = await pendingReview(store);
    writePolicy({ ...BASE_POLICY, dispatcher: { enabled: false, review: { require_different_harness: false } } });
    const node = await enrolled(store, ["claude"]);
    const job = await store.pollNodeJob(node.token, node.session_id, 0);
    expect(job.task_id).toBe(rid);
  });
});

describe("delivery retry (gh-90 review finding)", () => {
  it("negative→positive: a spawn failure rolls the receipt back; the daemon's normal redelivery retries it and spawns exactly once", async () => {
    writePolicy({ ...BASE_POLICY, dispatcher: { ...BASE_POLICY.dispatcher, enabled: false } });
    const store = await sqlite();
    const node = await enrolled(store, ["codex"]);
    const t = await store.createTask({ title: "deliver", spec_ref: SPEC, type: "feature", estimate: "M", ac_ids: ["ac1"] });
    const job = await store.pollNodeJob(node.token, node.session_id, 0);
    expect(job.task_id).toBe(t.id);
    store.reportEvidence({ task_id: t.id, agent_id: job.agent_id, kind: "test_run", output: "ok", exit_code: 0, ac_ids: ["ac1"] });

    const real = (store as any).spawnCompletionReview.bind(store);
    (store as any).spawnCompletionReview = () => { throw new Error("injected spawn crash"); };
    await expect(Promise.resolve().then(() => store.finishNodeJob(node.token, node.session_id, job.id, job.lease_token, "done", "delivered")))
      .rejects.toThrow(/injected/);
    // Negative: no half-delivered state — not in_review without its review.
    expect((await store.getTask(t.id)).status).not.toBe("in_review");
    expect((await store.getTask(t.id)).reviews ?? []).toHaveLength(0);
    expect((store as any).db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id).status).toBe("running");

    // Daemon recovery path: back off, poll again — the running job is redelivered.
    (store as any).spawnCompletionReview = real;
    const again = await store.pollNodeJob(node.token, node.session_id, 0);
    expect(again.id).toBe(job.id);
    const done = await store.finishNodeJob(node.token, node.session_id, again.id, again.lease_token, "done", "delivered");
    expect(done.error).toBeUndefined();
    expect((await store.getTask(t.id)).status).toBe("in_review");
    expect((await store.getTask(t.id)).reviews).toHaveLength(1);

    // Idempotent receipt retry never double-spawns.
    const retry = await store.finishNodeJob(node.token, node.session_id, again.id, again.lease_token, "done", "delivered");
    expect(retry.idempotent).toBe(true);
    expect((await store.getTask(t.id)).reviews).toHaveLength(1);
  });

  it("atomic: a failure mid-spawn (after the review insert) rolls back — no partial review; the retry creates one, audited", async () => {
    writePolicy({ ...BASE_POLICY, dispatcher: { ...BASE_POLICY.dispatcher, enabled: false } });
    const store = await sqlite();
    const node = await enrolled(store, ["codex"]);
    const t = await store.createTask({ title: "deliver2", spec_ref: SPEC, type: "feature", estimate: "M", ac_ids: ["ac1"] });
    const job = await store.pollNodeJob(node.token, node.session_id, 0);
    store.reportEvidence({ task_id: t.id, agent_id: job.agent_id, kind: "test_run", output: "ok", exit_code: 0, ac_ids: ["ac1"] });

    const realLog = (store as any).log.bind(store);
    (store as any).log = (...a: any[]) => { if (a[2] === "review_spawned") throw new Error("injected audit failure"); return realLog(...a); };
    await expect(Promise.resolve().then(() => store.finishNodeJob(node.token, node.session_id, job.id, job.lease_token, "done", "delivered")))
      .rejects.toThrow(/injected/);
    const orphans = (store as any).db.prepare("SELECT id FROM tasks WHERE review_of=?").all(t.id);
    expect(orphans).toHaveLength(0);

    (store as any).log = realLog;
    await store.finishNodeJob(node.token, node.session_id, job.id, job.lease_token, "done", "delivered");
    expect((await store.getTask(t.id)).reviews).toHaveLength(1);
    const spawned = (store as any).db.prepare("SELECT 1 FROM events WHERE entity_id=? AND action='review_spawned'").all(t.id);
    expect(spawned).toHaveLength(1);
  });
});

describe("implementer identity on the delivery path (gh-90 round-4 review)", () => {
  it("pure: sweeper/pipeline actors are never the implementer; the delivering job and evidence author are", () => {
    expect(implementerFromRecords({ completedBy: SWEEPER_ACTOR, deliveredBy: "claude@box" })).toBe("claude@box");
    expect(implementerFromRecords({ completedBy: "pipeline", evidenceAuthor: "claude-code@box", createdBy: "github-sync" })).toBe("claude-code@box");
    expect(implementerFromRecords({ completedBy: "rubric", createdBy: "human" })).toBeNull();
    // A real completer still wins over the delivering job.
    expect(implementerFromRecords({ completedBy: "codex@x", deliveredBy: "claude@box" })).toBe("codex@x");
  });

  async function deliveredBySweeper(store: any) {
    writePolicy({ ...BASE_POLICY, dispatcher: { ...BASE_POLICY.dispatcher, enabled: false } });
    // Implementer node: claude only. The worker reports evidence but never claims or completes.
    const impl = await enrolled(store, ["claude"]);
    const t = await store.createTask({ title: "deliver-unclaimed", spec_ref: SPEC, type: "feature", estimate: "M", ac_ids: ["ac1"] });
    const job = await store.pollNodeJob(impl.token, impl.session_id, 0);
    expect(job.task_id).toBe(t.id);
    expect(harnessFamily(job.agent_id)).toBe("claude");
    await store.reportEvidence({ task_id: t.id, agent_id: job.agent_id, kind: "test_run", output: "ok", exit_code: 0, ac_ids: ["ac1"] });
    await store.finishNodeJob(impl.token, impl.session_id, job.id, job.lease_token, "done", "delivered");
    expect((await store.getTask(t.id)).status).toBe("in_review");
    const [rid] = (await store.getTask(t.id)).reviews;
    return { t, rid: rid as string };
  }

  it("positive: an unclaimed delivered task's review routes away from the delivering family, before and after the sweeper closes it", async () => {
    const store = await sqlite();
    const { t, rid } = await deliveredBySweeper(store);
    const res = await store.completeTask(t.id, SWEEPER_ACTOR, true);
    expect(res.error).toBeUndefined();
    expect((await store.getTask(t.id)).status).toBe("done");
    const mixed = await enrolled(store, ["claude", "claude-code", "codex"]);
    const job = await store.pollNodeJob(mixed.token, mixed.session_id, 0);
    expect(job.task_id).toBe(rid);
    expect(job.node_spec.payload.harness).toBe("codex");
  });

  it("negative: a claude-only node never takes the review of a claude-delivered task (no claim, sweeper-closed)", async () => {
    const store = await sqlite();
    const { t, rid } = await deliveredBySweeper(store);
    await store.completeTask(t.id, SWEEPER_ACTOR, true);
    const claudeOnly = await enrolled(store, ["claude", "claude-code"]);
    const job = await store.pollNodeJob(claudeOnly.token, claudeOnly.session_id, 0);
    expect(job.empty).toBe(true);
    expect((await store.getTask(rid)).status).toBe("open");
  });
});
