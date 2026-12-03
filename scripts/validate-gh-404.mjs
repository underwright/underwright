#!/usr/bin/env node
// gh-404 validation: the usage capture link end-to-end on the built dist.
//
//   positive: a launch-agent job whose harness emits a claude JSON envelope
//             finishes with result_metadata.usage, and task_usage for the
//             parent task returns jobs_with_usage > 0 with totals matching
//   positive: cache breakdown + per-model detail survive normalization
//   negative: a plain-text harness job carries NO usage key and the rollup
//             never fabricates zeros
//
// Usage: npm run build && node scripts/validate-gh-404.mjs
import { mkdtempSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash } from "node:crypto";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
if (!existsSync(join(root, "dist", "node-executors.js"))) { console.error("run npm run build first"); process.exit(1); }
const { createExecutorRegistry } = await import(join(root, "dist", "node-executors.js"));
const { SqliteStore } = await import(join(root, "dist", "store.js"));
const { extractUsage, sumUsage } = await import(join(root, "dist", "usage.js"));

const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass });
  console.log(`${pass ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
}

const dir = mkdtempSync(join(tmpdir(), "uw-val-gh404-"));
const hash = x => createHash("sha256").update(x).digest("hex");

function fakeCli(name, body) {
  const p = join(dir, name);
  writeFileSync(p, `#!/usr/bin/env node\n${body}`);
  chmodSync(p, 0o755);
  return p;
}

const envelope = JSON.stringify({
  type: "result", subtype: "success",
  result: "Implemented the feature; tests pass.",
  total_cost_usd: 0.0312,
  usage: { input_tokens: 2100, output_tokens: 450, cache_read_input_tokens: 12000, cache_creation_input_tokens: 700 },
  modelUsage: { "claude-sonnet-4": { inputTokens: 2100, outputTokens: 450, costUSD: 0.0312 } },
});
const claude = fakeCli("claude", `console.log(${JSON.stringify(envelope)});`);
const grok = fakeCli("grok", `console.log('plain human text, no machine envelope');`);

const ws = join(dir, "ws");
writeFileSync(join(dir, "marker"), "x");
import("node:fs").then(fs => fs.mkdirSync(ws, { recursive: true }));
await new Promise(r => setTimeout(r, 50));

const cfg = {
  workspaces: { w1: ws },
  harnesses: {
    claude: { executable: claude, args: ["-p", "--dangerously-skip-permissions"] },
    grok: { executable: grok, args: ["--single"] },
  },
};
const policy = { allowed_task_types: ["launch-agent"], workspace_ids: ["w1"], repository_ids: [] };
const reg = createExecutorRegistry(policy, cfg);
const launch = (harness) => ({ id: "j-" + harness, type: "launch-agent", params: { workspace_id: "w1", harness, prompt: "do the thing" } });

// --- executor-level capture ---
const rc = await reg.execute(launch("claude"));
check(
  "positive: claude-json job carries canonical usage in result metadata",
  rc.metadata?.usage?.input_tokens === 2100 && rc.metadata?.usage?.total_cost_usd === 0.0312,
  JSON.stringify(rc.metadata?.usage ?? null),
);
check(
  "positive: human-readable result preserved (envelope text, not raw JSON)",
  rc.result.includes("Implemented the feature") && !rc.result.trim().startsWith('{"type":"result"'),
  "",
);
check(
  "positive: cache breakdown + per-model detail captured",
  rc.metadata?.usage?.cache_read_input_tokens === 12000 && rc.metadata?.usage?.models?.["claude-sonnet-4"]?.cost_usd === 0.0312,
  "",
);

const rg = await reg.execute(launch("grok"));
check(
  "negative: plain-text harness job carries no usage key (never fabricated zeros)",
  rg.metadata?.usage === undefined && rg.result.includes("plain human text"),
  "",
);

// --- board rollup end-to-end ---
const store = new SqliteStore(":memory:");
await store.createTask({ id: "t-val", title: "x", spec_ref: "x", ac_ids: ["a"], type: "feature", estimate: "S" });
const secret = randomBytes(32).toString("hex");
const e = await store.createNodeEnrollment({ version: 1, name: "n", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["run-script"], workspace_ids: ["ws-1"] }, "admin");
const issued = await store.exchangeNodeEnrollment(e.id, secret);
const session = await store.startNodeSession(issued.token);
await store.submitNodeTask({ target_node_id: issued.node_id, task_id: "t-val", node_spec: { version: 1, kind: "run-script", workspace_id: "ws-1", payload: { argv: ["true"] } } });
const leased = await store.pollNodeJob(issued.token, session.session_id, 0);
const fin = await store.finishNodeJob(issued.token, session.session_id, leased.id, leased.lease_token, "done", rc.result, { usage: rc.metadata.usage });
const tu = await store.taskUsage("t-val");
check(
  "positive: finishNodeJob with result_metadata.usage lights up task_usage (jobs_with_usage > 0, totals match)",
  !fin.error && tu.jobs_with_usage === 1 && tu.input_tokens === 2100 && Math.abs(tu.cost_usd - 0.0312) < 1e-9,
  `jobs_with_usage=${tu.jobs_with_usage} input=${tu.input_tokens} cost=${tu.cost_usd}`,
);
check(
  "positive: rollup preserves cache totals and model names",
  tu.cache_read_input_tokens === 12000 && tu.models.includes("claude-sonnet-4"),
  `cache_read=${tu.cache_read_input_tokens} models=${tu.models}`,
);
await store.close();

// --- normalization never fabricates ---
check(
  "negative: empty usage-shaped noise normalizes to undefined",
  extractUsage({ usage: {} }) === undefined && sumUsage([undefined]).jobs_with_usage === 0,
  "",
);

const failed = results.filter(r => !r.pass);
console.log(failed.length ? `\n${failed.length} FAILURES` : "\nALL PASS");
process.exit(failed.length ? 1 : 0);
