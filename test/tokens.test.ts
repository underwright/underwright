import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { getDispatchPolicy, getModelRouting, tierForTask } from "../src/policy.js";
import { matchTaskToNode, type DispatchTask } from "../src/node-dispatch.js";
import {
  getTokenEstimatePolicy, predictTokens, tokenAccuracy,
  TOKEN_ESTIMATE_BASELINES, TOKEN_TYPE_FACTORS,
  type CalibrationSample,
} from "../src/tokens.js";

// task-6c902a20: token-cost prediction at triage — heuristic stamp,
// empirical calibration, dispatch model selection + budget gate.

const cleanup: (() => void)[] = [];
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
let policyFile = "";

function writePolicy(p: Record<string, unknown>) {
  writeFileSync(policyFile, JSON.stringify(p));
}

function fixture(policy: Record<string, unknown> = { dod: {}, enforcement: "observe" }) {
  const dir = mkdtempSync(join(tmpdir(), "uw-tokens-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writePolicy(policy);
  const store: any = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close());
  return { store };
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "uw-tokens-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  policyFile = join(dir, "policy.json");
  process.env.UNDERWRIGHT_POLICY = policyFile;
});

afterEach(() => {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY;
  else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  cleanup.splice(0).reverse().forEach((f) => f());
});

const CFG = getTokenEstimatePolicy({});

describe("getTokenEstimatePolicy", () => {
  it("defaults to enabled with the builtin table, factors and min_samples 3", () => {
    const cfg = getTokenEstimatePolicy({});
    expect(cfg.enabled).toBe(true);
    expect(cfg.table).toEqual(TOKEN_ESTIMATE_BASELINES);
    expect(cfg.type_factors).toEqual(TOKEN_TYPE_FACTORS);
    expect(cfg.min_samples).toBe(3);
  });

  it("honours enabled:false, table/type_factors overrides and min_samples", () => {
    const cfg = getTokenEstimatePolicy({
      token_estimates: {
        enabled: false,
        table: { XL: { low: 2_000_000, high: 4_000_000 }, S: { low: 1, high: 3 } },
        type_factors: { bug: 2 },
        min_samples: 5,
      },
    });
    expect(cfg.enabled).toBe(false);
    expect(cfg.table.XL).toEqual({ low: 2_000_000, high: 4_000_000 });
    expect(cfg.table.S).toEqual({ low: 1, high: 3 });           // valid override wins
    expect(cfg.table.M).toEqual(TOKEN_ESTIMATE_BASELINES.M);    // untouched merge
    expect(cfg.type_factors.bug).toBe(2);
    expect(cfg.min_samples).toBe(5);
  });

  it("ignores malformed entries", () => {
    const cfg = getTokenEstimatePolicy({
      token_estimates: { table: { S: { low: 9, high: 3 }, M: "junk" }, type_factors: { docs: -1, x: "y" }, min_samples: 0 },
    });
    expect(cfg.table.S).toEqual(TOKEN_ESTIMATE_BASELINES.S);    // low>high rejected
    expect(cfg.table.M).toEqual(TOKEN_ESTIMATE_BASELINES.M);
    expect(cfg.type_factors.docs).toBe(TOKEN_TYPE_FACTORS.docs);
    expect(cfg.min_samples).toBe(3);
  });
});

describe("predictTokens", () => {
  const samples: CalibrationSample[] = [
    { type: "feature", estimate: "M", total_tokens: 200_000 },
    { type: "feature", estimate: "M", total_tokens: 250_000 },
    { type: "feature", estimate: "M", total_tokens: 300_000 },
    { type: "docs", estimate: "M", total_tokens: 40_000 },
    { type: "feature", estimate: "S", total_tokens: 90_000 },
  ];

  it("heuristic: estimate midpoint × type factor", () => {
    expect(predictTokens({ type: "feature", estimate: "S" }, [], CFG)).toEqual({ tokens: 100_000, source: "heuristic", samples: 0 });
    expect(predictTokens({ type: "feature", estimate: "L" }, [], CFG)).toEqual({ tokens: 1_000_000, source: "heuristic", samples: 0 });
    expect(predictTokens({ type: "docs", estimate: "M" }, [], CFG)).toEqual({ tokens: 162_500, source: "heuristic", samples: 0 });
    expect(predictTokens({ type: "review", estimate: "M" }, [], CFG)).toEqual({ tokens: 130_000, source: "heuristic", samples: 0 });
  });

  it("returns null for missing or unknown estimates", () => {
    expect(predictTokens({ type: "feature", estimate: "" }, [], CFG)).toBeNull();
    expect(predictTokens({ type: "feature", estimate: undefined }, [], CFG)).toBeNull();
    expect(predictTokens({ type: "feature", estimate: "Q" }, [], CFG)).toBeNull();
  });

  it("empirical mean wins once the (type,estimate) bucket has min_samples", () => {
    const p = predictTokens({ type: "feature", estimate: "M" }, samples, CFG);
    expect(p).toEqual({ tokens: 250_000, source: "empirical", samples: 3 });
  });

  it("below min_samples the heuristic still answers (and reports the count)", () => {
    expect(predictTokens({ type: "docs", estimate: "M" }, samples, CFG)).toEqual({ tokens: 162_500, source: "heuristic", samples: 1 });
    expect(predictTokens({ type: "bug", estimate: "M" }, samples, CFG)).toEqual({ tokens: 325_000, source: "heuristic", samples: 0 });
  });
});

describe("tokenAccuracy", () => {
  it("reports predicted/actual/ratio; null until both are known", () => {
    expect(tokenAccuracy(200_000, 250_000)).toEqual({ predicted: 200_000, actual: 250_000, ratio: 1.25 });
    expect(tokenAccuracy(200_000, 0)).toBeNull();
    expect(tokenAccuracy(null, 5)).toBeNull();
    expect(tokenAccuracy(undefined, undefined)).toBeNull();
  });
});

describe("tierForTask token rules", () => {
  const routing = getModelRouting({
    model_routing: {
      enabled: true,
      default_tier: "standard",
      rules: [
        { estimate: ["L"], tier: "heavy" },
        { min_tokens: 600_000, tier: "heavy" },
        { max_tokens: 150_000, tier: "light" },
      ],
    },
  } as any);

  it("routes on the stamped token_estimate — cheap for small, strong for large", () => {
    expect(tierForTask({ estimate: "M", token_estimate: 100_000 }, routing)).toBe("light");
    expect(tierForTask({ estimate: "M", token_estimate: 700_000 }, routing)).toBe("heavy");
    expect(tierForTask({ estimate: "M", token_estimate: 400_000 }, routing)).toBe("standard");
  });

  it("estimate rules keep precedence and unstamped tasks skip token rules", () => {
    expect(tierForTask({ estimate: "L", token_estimate: 100_000 }, routing)).toBe("heavy"); // L rule first
    expect(tierForTask({ estimate: "M", token_estimate: null }, routing)).toBe("standard");
    expect(tierForTask({ estimate: "M" }, routing)).toBe("standard");
  });
});

describe("getDispatchPolicy.max_task_tokens", () => {
  it("parses the budget gate; absent or non-positive means off", () => {
    expect(getDispatchPolicy({} as any).max_task_tokens).toBe(0);
    expect(getDispatchPolicy({ dispatch: { enabled: true } } as any).max_task_tokens).toBe(0);
    expect(getDispatchPolicy({ dispatch: { max_task_tokens: 250_000 } } as any).max_task_tokens).toBe(250_000);
    expect(getDispatchPolicy({ dispatch: { max_task_tokens: -5 } } as any).max_task_tokens).toBe(0);
  });
});

const NODE = {
  name: "node",
  policy: { allowed_task_types: ["launch-agent"], workspace_ids: ["w"] },
  capabilitiesJson: JSON.stringify({
    supported_operation_kinds: ["launch-agent"],
    features: ["launch-model-flag"],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready" }],
  }),
  capabilitiesObservedAt: new Date().toISOString(),
};

const dispatchTask = (over: Partial<DispatchTask> = {}): DispatchTask => ({
  id: "task-1", title: "t", type: "feature", estimate: "M", token_estimate: 300_000,
  ac_ids: '["a"]', spec_ref: null, review_kind: null, priority: 2, updated_at: "2026-01-01T00:00:00Z", ...over,
});

describe("matchTaskToNode budget gate + token routing", () => {
  const dispatch = { ...getDispatchPolicy({} as any), enabled: true, default_workspace: "w" };

  it("skips tasks whose token_estimate exceeds dispatch.max_task_tokens", () => {
    const gated = { ...dispatch, max_task_tokens: 200_000 };
    expect(matchTaskToNode(dispatchTask({ token_estimate: 300_000 }), NODE, gated)).toEqual({ skip: "over_budget" });
    expect("match" in matchTaskToNode(dispatchTask({ token_estimate: 199_999 }), NODE, gated)).toBe(true);
    expect("match" in matchTaskToNode(dispatchTask({ token_estimate: null }), NODE, gated)).toBe(true); // unstamped: gate can't see it
  });

  it("feeds token_estimate into tier resolution for model selection", () => {
    const routing = getModelRouting({
      model_routing: {
        enabled: true, default_tier: "standard",
        rules: [{ max_tokens: 150_000, tier: "light" }],
        models: { claude: { light: "haiku", standard: "sonnet" } },
        flags: { claude: "--model" },
      },
    } as any);
    const cheap = matchTaskToNode(dispatchTask({ token_estimate: 90_000 }), NODE, dispatch, routing);
    expect("match" in cheap && cheap.match.tier).toBe("light");
    expect("match" in cheap && cheap.match.model).toBe("haiku");
    const big = matchTaskToNode(dispatchTask({ token_estimate: 400_000 }), NODE, dispatch, routing);
    expect("match" in big && big.match.model).toBe("sonnet");
  });
});

describe("SqliteStore stamping", () => {
  it("create_task stamps the heuristic token_estimate at triage", () => {
    const { store } = fixture();
    const t = store.createTask({ title: "feat", type: "feature", estimate: "M" });
    expect(t.token_estimate).toBe(325_000);
    expect(t.token_estimate_src).toBe("heuristic");
    const d = store.createTask({ title: "docs", type: "docs", estimate: "S" });
    expect(d.token_estimate).toBe(50_000);              // 100k midpoint × 0.5 docs factor
    const u = store.createTask({ title: "untriaged" });
    expect(u.token_estimate).toBeNull();                // no estimate → no stamp
  });

  it("update_task re-stamps when type or estimate moves", () => {
    const { store } = fixture();
    const t = store.createTask({ title: "x", type: "feature", estimate: "S" });
    expect(t.token_estimate).toBe(100_000);
    const bigger = store.updateTask(t.id, { estimate: "L" }, "test");
    expect(bigger.token_estimate).toBe(1_000_000);
    const docced = store.updateTask(t.id, { type: "docs", estimate: "M" }, "test");
    expect(docced.token_estimate).toBe(162_500);
    const cleared = store.updateTask(t.id, { estimate: "" }, "test");
    expect(cleared.token_estimate).toBeNull();
    expect(cleared.token_estimate_src).toBeNull();
  });

  it("token_estimates.enabled=false stamps nothing", () => {
    const { store } = fixture({ dod: {}, enforcement: "observe", token_estimates: { enabled: false } });
    const t = store.createTask({ title: "x", type: "feature", estimate: "M" });
    expect(t.token_estimate).toBeNull();
  });
});

describe("calibration from actuals", () => {
  /** Seed `n` done feature/M tasks each with one done job reporting `tokens`. */
  function seedDoneTasks(store: any, tokens: number[], type = "feature", estimate = "M") {
    tokens.forEach((total_tokens, i) => {
      const t = store.createTask({ title: `done-${i}`, type, estimate });
      store.nodeQuery(
        "INSERT INTO jobs (id,task_id,agent_id,type,status,command,result,finished_at) VALUES (?,?,?,'agent','done','',?,datetime('now'))",
        [`job-seed-${i}-${type}-${estimate}`, t.id, "a@h", JSON.stringify({ usage: { total_tokens } })],
      );
      store.nodeQuery("UPDATE tasks SET status='done' WHERE id=?", [t.id]);
    });
  }

  it("the empirical mean of completed (type,estimate) actuals refines the stamp", () => {
    const { store } = fixture();
    seedDoneTasks(store, [200_000, 250_000, 300_000]);
    const t = store.createTask({ title: "new", type: "feature", estimate: "M" });
    expect(t.token_estimate).toBe(250_000);             // mean of actuals, not the 325k heuristic
    expect(t.token_estimate_src).toBe("empirical");
    // A bucket without enough history still gets the heuristic.
    const docs = store.createTask({ title: "d", type: "docs", estimate: "M" });
    expect(docs.token_estimate).toBe(162_500);
    expect(docs.token_estimate_src).toBe("heuristic");
  });

  it("get_task shows predicted-vs-actual as the accuracy signal", () => {
    const { store } = fixture();
    const t = store.createTask({ title: "x", type: "feature", estimate: "S" }); // 100k predicted
    store.nodeQuery(
      "INSERT INTO jobs (id,task_id,agent_id,type,status,command,result,finished_at) VALUES ('job-acc',?, 'a@h','agent','done','',?,datetime('now'))",
      [t.id, JSON.stringify({ usage: { input_tokens: 90_000, output_tokens: 60_000 } })],
    );
    const g = store.getTask(t.id);
    expect(g.usage.total_tokens).toBe(150_000);
    expect(g.token_accuracy).toEqual({ predicted: 100_000, actual: 150_000, ratio: 1.5 });
  });
});

describe("policy file drives dispatch + routing end to end", () => {
  it("reads token routing rules and the budget gate from the policy file", () => {
    fixture({
      dod: {}, enforcement: "observe",
      model_routing: {
        enabled: true, default_tier: "standard",
        rules: [{ max_tokens: 100_000, tier: "light" }, { min_tokens: 800_000, tier: "heavy" }],
      },
      dispatch: { max_task_tokens: 2_000_000 },
    });
    expect(tierForTask({ estimate: "M", token_estimate: 50_000 })).toBe("light");
    expect(tierForTask({ estimate: "M", token_estimate: 900_000 })).toBe("heavy");
    expect(tierForTask({ estimate: "M", token_estimate: 300_000 })).toBe("standard");
    expect(getDispatchPolicy().max_task_tokens).toBe(2_000_000);
  });
});
