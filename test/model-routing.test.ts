import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { escalateTier, getDispatchPolicy, getModelRouting, loadPolicy, modelForHarness, ownershipPaths, pathsOverlap, tierForTask } from "../src/policy.js";
import { matchTaskToNode, planModelEscalation } from "../src/node-dispatch.js";
import { createExecutorRegistry, type NodeTask } from "../src/node-executors.js";

// gh-152: the CHECKED-IN policy must route the way AGENTS.md advertises.
const root = fileURLToPath(new URL("..", import.meta.url));
const shipped = () => getModelRouting(loadPolicy(join(root, "underwright.policy.json")));

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));

it("shipped claude mapping carries a model flag for every tier (claude-model-flag)", () => {
  const r = shipped();
  expect(r.enabled).toBe(true);
  expect(modelForHarness(r, "claude", "light")).toEqual({ tier: "light", model: "haiku", model_flag: "--model" });
  expect(modelForHarness(r, "claude", "standard")).toEqual({ tier: "standard", model: "sonnet", model_flag: "--model" });
  expect(modelForHarness(r, "claude", "heavy")).toEqual({ tier: "heavy", model: "opus", model_flag: "--model" });
  // Audit: every harness with a models row either has a flag, or gets no
  // model at all — never a recorded model the CLI never receives.
  for (const h of Object.keys(r.models ?? {})) {
    const m = modelForHarness(r, h, "light");
    if (m.model) expect(m.model_flag, h).toBeTruthy();
  }
  expect(modelForHarness(r, "codex", "light").model).toBeUndefined();   // omnigent wrapper: no flag
});

it("executor passes the routed claude model to the CLI argv (claude-model-flag)", async () => {
  const ws = mkdtempSync(join(tmpdir(), "uw-mr-exec-")); dirs.push(ws);
  const policy = { allowed_task_types: ["launch-agent"] as any, workspace_ids: ["w1"], repository_ids: [] as string[] };
  const cfg = { workspaces: { w1: ws }, harnesses: { claude: { executable: "/bin/echo", args: ["-p"] } } };
  const r = shipped();
  const routed = modelForHarness(r, "claude", tierForTask({ estimate: "S" }, r));
  const t: NodeTask = { id: "t1", type: "launch-agent", params: { workspace_id: "w1", harness: "claude", prompt: "PROMPT", model: routed.model, model_flag: routed.model_flag } };
  const res = await createExecutorRegistry(policy, cfg as any).execute(t);
  expect(res.status).toBe("done");
  expect(res.result.trim()).toBe("--model haiku -p PROMPT");
});

it("shipped policy routes core-store ownership heavy (core-store-path-tier)", () => {
  const r = shipped();
  for (const p of ["src/store.ts", "src/pstore.ts", "src/schema.ts", "src/**", "src/", "./src/store.ts"])
    expect(tierForTask({ type: "feature", estimate: "S", ac_count: 1, paths: [p] }, r), p).toBe("heavy");
  expect(tierForTask({ type: "feature", estimate: "S", ac_count: 1, paths: ["docs/**"] }, r)).toBe("light");
  expect(tierForTask({ type: "feature", estimate: "S", ac_count: 1 }, r)).toBe("light");
  expect(ownershipPaths('{"paths":["src/store.ts"]}')).toEqual(["src/store.ts"]);
  expect(ownershipPaths({ paths: ["a", 1] })).toEqual(["a"]);
  expect(ownershipPaths("not json")).toEqual([]);
  expect(pathsOverlap("src/store.ts", "src/storefront.ts")).toBe(false);
});

it("disabled routing yields no tier/model/flag from the matcher (model-routing-disable)", () => {
  const routing = { ...shipped(), enabled: false };
  const dispatch = getDispatchPolicy({ dod: {}, enforcement: "observe", dispatch: { enabled: true, default_workspace: "underwright", harness_order: ["claude"] } } as any);
  const node = {
    name: "n",
    policy: { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] },
    capabilitiesJson: JSON.stringify({ features: ["launch-model-flag"], harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] }),
    capabilitiesObservedAt: new Date().toISOString(),
  };
  // escalation state is ignored too: disabled routing never parks needs_human
  const res: any = matchTaskToNode(
    { id: "t", title: "x", type: "feature", estimate: "L", ac_ids: '["a"]', spec_ref: null, priority: 0, updated_at: "", escalations: 5, escalation_exhausted: true },
    node, dispatch, routing,
  );
  expect(res.skip).toBeUndefined();
  expect(res.match.harness).toBe("claude");
  expect(res.match.tier).toBeUndefined();
  expect(res.match.model).toBeUndefined();
  expect(res.match.model_flag).toBeUndefined();
  // same inputs, routing on: concrete heavy model, and exhausted → needs_human
  expect((matchTaskToNode({ id: "t", title: "x", type: "feature", estimate: "L", ac_ids: '["a"]', spec_ref: null, priority: 0, updated_at: "" }, node, dispatch, shipped()) as any).match.model).toBe("opus");
  expect((matchTaskToNode({ id: "t", title: "x", type: "feature", estimate: "L", ac_ids: '["a"]', spec_ref: null, priority: 0, updated_at: "", escalation_exhausted: true }, node, dispatch, shipped()) as any).skip).toBe("needs_human");
});

it("escalation ladder: one step per attempt, bounded at the top tier (stronger-model-escalation)", () => {
  const r = shipped();
  expect(escalateTier("light", 0, r)).toEqual({ tier: "light", exhausted: false });
  expect(escalateTier("light", 1, r)).toEqual({ tier: "standard", exhausted: false });
  expect(escalateTier("light", 2, r)).toEqual({ tier: "heavy", exhausted: false });
  expect(escalateTier("light", 3, r)).toEqual({ tier: "heavy", exhausted: true });
  expect(escalateTier("heavy", 1, r).exhausted).toBe(true);

  const t = { title: "x", estimate: "S", ac_ids: ["a"] };
  const p1 = planModelEscalation(t, "job-1", [], r);
  expect(p1).toMatchObject({ action: "model_escalated", from: "light", to: "standard", steps: 1 });
  const ev = (p: any) => ({ action: p.action, data: JSON.stringify({ job: p.job }) });
  expect(planModelEscalation(t, "job-1", [ev(p1)], r).action).toBe("duplicate");      // same attempt
  const p2 = planModelEscalation(t, "job-2", [ev(p1)], r);
  expect(p2).toMatchObject({ action: "model_escalated", from: "standard", to: "heavy", steps: 2 });
  const p3 = planModelEscalation(t, "job-3", [ev(p1), ev(p2)], r);
  expect(p3).toMatchObject({ action: "model_escalation_exhausted", from: "heavy" });
  expect(planModelEscalation(t, "job-4", [ev(p1), ev(p2), ev(p3)], r).action).toBe("duplicate"); // human told once
});

// Postgres parity (gh-152): same escalation semantics in PgStore. Needs a
// dedicated test database — never point this at a production store.
it.skipIf(!process.env.UNDERWRIGHT_TEST_DATABASE_URL)("PgStore: needs-stronger-model escalates once per attempt and exhausts to the human (stronger-model-escalation)", async () => {
  const saved = process.env.UNDERWRIGHT_POLICY;
  process.env.UNDERWRIGHT_POLICY = join(root, "underwright.policy.json");
  const { PgStore } = await import("../src/pstore.js");
  const store: any = await PgStore.connect(process.env.UNDERWRIGHT_TEST_DATABASE_URL!);
  try {
    const t = await store.createTask({ title: "pg escalation", estimate: "S", ac_ids: ["a"], ownership: { paths: ["docs/**"] } });
    const marker = () => store.postArtifact({ task_id: t.id, agent_id: "claude@pg", kind: "blocked", content: "needs-stronger-model" });
    // no dispatch job: all markers share the "none" attempt → one step only
    expect((await marker()).escalation).toEqual({ status: "escalated", from: "light", to: "standard", steps: 1 });
    expect((await marker()).escalation.status).toBe("duplicate");
    expect((await Promise.all([marker(), marker()])).map((r: any) => r.escalation.status)).toEqual(["duplicate", "duplicate"]);
    const core = await store.createTask({ title: "pg core", estimate: "S", ac_ids: ["a"], ownership: { paths: ["src/store.ts"] } });
    const top = await store.postArtifact({ task_id: core.id, agent_id: "claude@pg", kind: "blocked", content: "needs-stronger-model" });
    expect(top.escalation).toEqual({ status: "exhausted", tier: "heavy" });      // core-store path → heavy → top tier
    const human = (await store.inbox("human", false)) as any[];
    expect(human.filter(m => m.task_id === core.id || JSON.stringify(m).includes(core.id))).toHaveLength(1);
  } finally {
    await store.close();
    if (saved === undefined) delete process.env.UNDERWRIGHT_POLICY; else process.env.UNDERWRIGHT_POLICY = saved;
  }
}, 30000);
