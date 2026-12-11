import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/store.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// gh-155 acceptance: end-to-end through the store using the covasant/Aura
// rubric exactly as shipped in underwright.policy.json.
//   AC evidence_match — block refuses, warn annotates
//   AC aura-launch-agent-job-spec-contains-the-rubric
//   AC completed-aura-task-spawns-a-review-of-review (claimed by a non-implementer harness)

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const SHIPPED = JSON.parse(readFileSync(join(__dirname, "..", "underwright.policy.json"), "utf8"));
const AURA_RUBRIC = SHIPPED.rubrics["covasant/Aura"];
const AURA = "https://github.com/covasant/Aura/issues/4242";
const IMPL = "claude@laptop";

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
let policyFile = "";
function writePolicy(p: object) { writeFileSync(policyFile, JSON.stringify(p)); }
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-rubric-acc-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  policyFile = join(dir, "policy.json");
  process.env.UNDERWRIGHT_POLICY = policyFile;
});
afterEach(() => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach(f => f());
});

function store(): any {
  const dir = mkdtempSync(join(tmpdir(), "uw-rubric-acc-db-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const s = new SqliteStore(join(dir, "t.db"));
  cleanup.push(() => s.close());
  return s;
}

const VALIDATOR = { kind: "test_run", pattern: "scripts/validate/\\d+\\.py", desc: "no scripts/validate/<n>.py run cited" };

function claimedFeature(s: any) {
  const t = s.createTask({ title: "aura feature", spec_ref: AURA, type: "feature", estimate: "M", ac_ids: ["ac1"] });
  expect(s.claimTask(t.id, IMPL).error).toBeUndefined();
  s.reportEvidence({ task_id: t.id, agent_id: IMPL, kind: "test_run",
    command: "uv run pytest tests/", output: "12 passed", exit_code: 0, ac_ids: ["ac1"] });
  return t;
}

describe("AC evidence_match", () => {
  it("block enforcement refuses completion without a matching row, accepts once one is recorded", () => {
    writePolicy({ dod: {}, enforcement: "observe", rubrics: { "covasant/Aura": {
      enforcement: "block", dod: { types: ["feature"], evidence_match: [VALIDATOR] } } } });
    const s = store();
    const t = claimedFeature(s);
    // NEG: only a pytest run — no validator evidence in the record
    const denied = s.completeTask(t.id, IMPL);
    expect(denied.error).toContain("no scripts/validate/<n>.py run cited");
    expect(s.getTask(t.id).status).not.toBe("done");
    // POS: a validator run in the record satisfies the check
    s.reportEvidence({ task_id: t.id, agent_id: IMPL, kind: "test_run",
      command: "python scripts/validate/4242.py --selftest", output: "PASS", exit_code: 0, ac_ids: ["ac1"] });
    const ok = s.completeTask(t.id, IMPL);
    expect(ok.error).toBeUndefined();
    expect(ok.completed).toBe(t.id);
  });

  it("evidence of the wrong kind does not satisfy the match", () => {
    writePolicy({ dod: {}, enforcement: "observe", rubrics: { "covasant/Aura": {
      enforcement: "block", dod: { types: ["feature"], evidence_match: [VALIDATOR] } } } });
    const s = store();
    const t = claimedFeature(s);
    s.reportEvidence({ task_id: t.id, agent_id: IMPL, kind: "smoke_test",
      command: "python scripts/validate/4242.py", output: "PASS", exit_code: 0 });
    expect(s.completeTask(t.id, IMPL).error).toContain("no scripts/validate/<n>.py run cited");
  });

  it("warn enforcement completes and annotates the result and audit log", () => {
    writePolicy({ dod: {}, enforcement: "observe", rubrics: { "covasant/Aura": {
      enforcement: "warn", dod: { types: ["feature"], evidence_match: [VALIDATOR] } } } });
    const s = store();
    const t = claimedFeature(s);
    const res = s.completeTask(t.id, IMPL);
    expect(res.completed).toBe(t.id);
    expect(res.warnings).toContain("no scripts/validate/<n>.py run cited");
  });

  it("severity:warn match under the shipped Aura block rubric annotates without blocking", () => {
    writePolicy({ dod: {}, enforcement: "observe", rubrics: { "covasant/Aura": { ...AURA_RUBRIC, review: undefined } } });
    const s = store();
    const t = claimedFeature(s);
    const res = s.completeTask(t.id, IMPL);
    expect(res.completed).toBe(t.id);
    expect(res.warnings.join(" ")).toContain("scripts/validate/");
    const ev = s.db.prepare("SELECT * FROM events WHERE entity_id=? AND action='completed'").get(t.id);
    expect(JSON.parse(ev.data).dod_warnings?.join(" ")).toContain("scripts/validate/");
  });
});

// --- node fixture (pull-through dispatch), mirrors test/node-dispatch.test.ts
const hash = (x: string) => createHash("sha256").update(x).digest("hex");
async function enrolledNode(s: any) {
  const secret = randomBytes(32).toString("hex");
  const e = await s.createNodeEnrollment({ version: 1, name: "node", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await s.approveNodeEnrollment(e.id, e.code,
    { allowed_task_types: ["launch-agent"], workspace_ids: ["aura4", "underwright"], repository_ids: [] }, "admin");
  const issued = await s.exchangeNodeEnrollment(e.id, secret);
  const session = await s.startNodeSession(issued.token);
  const caps = await s.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"], features: [],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  expect(caps.error).toBeUndefined();
  return { token: issued.token, session_id: session.session_id };
}
const DISPATCH = {
  enabled: true, default_workspace: "underwright",
  workspaces: { "covasant/Aura": "aura4", "underwright/underwright": "underwright" },
  harness_order: ["claude"],
};

describe("AC aura-launch-agent-job-spec-contains-the-rubric", () => {
  it("launch-agent spec for an Aura task carries the shipped Aura rubric prompt", async () => {
    writePolicy({ dod: {}, enforcement: "observe", dispatch: DISPATCH, rubrics: { "covasant/Aura": AURA_RUBRIC } });
    const s = store();
    const node = await enrolledNode(s);
    const t = await s.createTask({ title: "aura", spec_ref: AURA, type: "feature", estimate: "M", ac_ids: ["ac1"] });
    const leased = await s.pollNodeJob(node.token, node.session_id, 0);
    expect(leased.task_id).toBe(t.id);
    expect(leased.node_spec.kind).toBe("launch-agent");
    expect(leased.node_spec.workspace_id).toBe("aura4");
    expect(leased.node_spec.payload.prompt).toContain(AURA_RUBRIC.prompt);
    expect(leased.node_spec.payload.prompt).toContain("scripts/validate/");
  });

  it("a non-Aura task's launch spec does not carry the Aura rubric", async () => {
    writePolicy({ dod: {}, enforcement: "observe", dispatch: DISPATCH, rubrics: { "covasant/Aura": AURA_RUBRIC } });
    const s = store();
    const node = await enrolledNode(s);
    const t = await s.createTask({ title: "uw", spec_ref: "https://github.com/underwright/underwright/issues/1",
      type: "feature", estimate: "M", ac_ids: ["ac1"] });
    const leased = await s.pollNodeJob(node.token, node.session_id, 0);
    expect(leased.task_id).toBe(t.id);
    expect(leased.node_spec.payload.prompt).not.toContain("AURA RUBRIC");
  });
});

describe("AC completed-aura-task-spawns-a-review-of-review", () => {
  const policy = () => ({
    dod: {}, enforcement: "observe",
    dispatcher: { enabled: true, idle_minutes: 60, max_tasks_per_agent: 0,
      review: { require_different_harness: true, prefer_stronger: false, require_tier_floor: false } },
    rubrics: { "covasant/Aura": AURA_RUBRIC },
  });

  it("completion spawns a review_of task with the rubric checklist, claimed by a different harness", () => {
    writePolicy(policy());
    const s = store();
    // a codex agent and another claude agent are active on the board
    const other = s.createTask({ title: "warm", type: "docs", estimate: "S", ac_ids: ["x"] });
    s.claimTask(other.id, "codex@yoga");
    s.claimTask(s.createTask({ title: "warm2", type: "docs", estimate: "S", ac_ids: ["x"] }).id, "claude@desk");
    const t = claimedFeature(s);
    s.reportEvidence({ task_id: t.id, agent_id: IMPL, kind: "test_run",
      command: "python scripts/validate/4242.py --selftest", output: "PASS", exit_code: 0, ac_ids: ["ac1"] });
    const res = s.completeTask(t.id, IMPL);
    expect(res.completed).toBe(t.id);

    const reviews = s.getTask(t.id).reviews;
    expect(reviews).toHaveLength(1);
    const r = s.getTask(reviews[0]);
    expect(r.type).toBe("review");
    expect(r.review_of).toBe(t.id);
    expect(r.description).toBe(AURA_RUBRIC.review.checklist);
    // routed via chooseReviewer: different harness than the implementer
    expect(r.claim?.agent_id).toBe("codex@yoga");
    expect(r.claim.agent_id.split("@")[0]).not.toBe(IMPL.split("@")[0]);
    // the implementer cannot claim its own review (reviewIndependenceError)
    s.releaseTask(r.id, "codex@yoga");
    expect(String(s.claimTask(r.id, IMPL).error)).toContain("implemented");
  });

  it("a task type outside review.types spawns no review", () => {
    writePolicy(policy());
    const s = store();
    const t = s.createTask({ title: "aura docs", spec_ref: AURA, type: "docs", estimate: "S", ac_ids: ["ac1"] });
    s.claimTask(t.id, IMPL);
    s.reportEvidence({ task_id: t.id, agent_id: IMPL, kind: "test_run", output: "ok", exit_code: 0, ac_ids: ["ac1"] });
    expect(s.completeTask(t.id, IMPL).completed).toBe(t.id);
    expect(s.getTask(t.id).reviews).toHaveLength(0);
  });
});
