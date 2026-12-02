#!/usr/bin/env node
// Post-deploy validation for gh-152 (model-routing policy controls +
// stronger-model escalation). Runs against the built dist/ and a policy file
// (default: ./underwright.policy.json, or pass a path). Uses a throwaway
// SQLite store — no shared state is touched.
//
//   npm run build && node scripts/validate-gh-152.mjs [policy.json]
//
// Prints PASS/FAIL per case; exits non-zero on any failure.
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const policyPath = resolve(process.argv[2] ?? "underwright.policy.json");
const { getModelRouting, loadPolicy, modelForHarness, tierForTask } = await import(resolve("dist/policy.js"));
const { SqliteStore } = await import(resolve("dist/store.js"));

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed++;
};

const routing = getModelRouting(loadPolicy(policyPath));

// positive: claude gets a concrete model AND the flag to pass it
const claudeS = modelForHarness(routing, "claude", tierForTask({ estimate: "S" }, routing));
check("claude S task ships --model haiku", claudeS.model === "haiku" && claudeS.model_flag === "--model", JSON.stringify(claudeS));
// positive: core-store ownership routes heavy even for S
const coreTier = tierForTask({ type: "feature", estimate: "S", ac_count: 1, paths: ["src/store.ts"] }, routing);
check("S task owning src/store.ts routes heavy", coreTier === "heavy", coreTier);
// negative: a non-core S task is not pushed heavy
const docsTier = tierForTask({ type: "feature", estimate: "S", ac_count: 1, paths: ["docs/**"] }, routing);
check("S task owning docs/** stays light", docsTier === "light", docsTier);
// negative: a harness with no flag records no model it can't receive
const codex = modelForHarness(routing, "codex", "light");
check("codex (no flag) gets no recorded model", !codex.model, JSON.stringify(codex));

// escalation + disable through a real store
const dir = mkdtempSync(join(tmpdir(), "uw-validate-152-"));
const savedPolicy = process.env.UNDERWRIGHT_POLICY;
try {
  const pol = JSON.parse(readFileSync(policyPath, "utf8"));
  const tmpPolicy = join(dir, "policy.json");
  writeFileSync(tmpPolicy, JSON.stringify(pol));
  process.env.UNDERWRIGHT_POLICY = tmpPolicy;
  const store = new SqliteStore(join(dir, "store.db"));
  try {
    const t = store.createTask({ title: "validate gh-152", estimate: "S", ac_ids: ["a"] });
    const mark = (content = "needs-stronger-model") => store.postArtifact({ task_id: t.id, agent_id: "validator@local", kind: "blocked", content });
    const e1 = mark().escalation;
    check("needs-stronger-model escalates light → standard", e1?.status === "escalated" && e1.from === "light" && e1.to === "standard", JSON.stringify(e1));
    const e2 = mark().escalation;
    check("repeat marker in same attempt does not double-step", e2?.status === "duplicate" && e2.tier === "standard", JSON.stringify(e2));
    const e3 = mark("blocked on review").escalation;
    check("plain blocked artifact does not escalate", e3 === undefined, JSON.stringify(e3));

    const core = store.createTask({ title: "validate gh-152 core", estimate: "S", ac_ids: ["a"], ownership: { paths: ["src/store.ts"] } });
    const top = store.postArtifact({ task_id: core.id, agent_id: "validator@local", kind: "blocked", content: "needs-stronger-model" }).escalation;
    const human = store.inbox("human").filter(m => String(m.body ?? "").includes(core.id));
    check("top-tier marker goes to the human exactly once", top?.status === "exhausted" && human.length === 1, `${JSON.stringify(top)} msgs=${human.length}`);
  } finally { store.close(); }

  // negative: disabled routing must not resolve a model at all
  pol.model_routing = { ...(pol.model_routing ?? {}), enabled: false };
  const off = getModelRouting(pol);
  check("model_routing.enabled=false reports disabled", off.enabled === false);
} finally {
  if (savedPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY; else process.env.UNDERWRIGHT_POLICY = savedPolicy;
  rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks PASSED");
process.exit(failed ? 1 : 0);
