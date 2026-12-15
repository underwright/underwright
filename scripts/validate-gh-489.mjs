#!/usr/bin/env node
// gh-489 post-deploy validation: billing daily-invocation caps.
// Writes a temp policy (cap=2 for perplexity-agent), opens a temp SqliteStore,
// charges two invocations → both admitted (positive); a third read of the
// observed-quota overlay shows the harness exhausted → dispatch-class refusal
// (negative); store reopen keeps the counter (positive); the cap crossing
// left exactly one billing_cap audit row. Prints PASS/FAIL, non-zero exit.
import { rmSync, writeFileSync } from "node:fs";

const db = `/tmp/uw-validate-489-${process.pid}.db`;
const policyPath = `/tmp/uw-validate-489-policy-${process.pid}.json`;
writeFileSync(policyPath, JSON.stringify({ schema_version: 1, dispatcher: { enabled: true, billing_daily_caps: { "perplexity-agent": 2 } } }));
process.env.UNDERWRIGHT_POLICY = policyPath;

const { SqliteStore } = await import("../dist/store.js");
const { mergeObservedQuota } = await import("../dist/node-dispatch.js");
const { quotaAllows } = await import("../dist/node-protocol.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
let store = new SqliteStore(db);
try {
  // Case 1 (positive): two invocations under cap=2 both admitted.
  const g1 = await store.observedExhaustedProviders();
  check("under cap: harness not gated", !g1.has("perplexity-agent"));
  await store.billingCharge("perplexity-agent");
  await store.billingCharge("perplexity-agent");
  check("two charges recorded", (await store.billingUsedToday("perplexity-agent")) === 2);

  // Case 2 (negative): cap reached → merged quota refuses like an exhausted window.
  const g2 = await store.observedExhaustedProviders();
  const merged = JSON.parse(mergeObservedQuota(
    JSON.stringify({ harnesses: [{ id: "perplexity-agent", installed: true, auth_status: "ready" }] }), g2));
  check("at cap: dispatch gate refuses (quotaAllows=false)", quotaAllows(merged.harnesses[0].quota) === false,
    JSON.stringify(merged.harnesses[0].quota));
  check("cap refusal carries a reset window", Number.isFinite(Date.parse(merged.harnesses[0].quota.resets_at ?? "")));

  // Case 3: the crossing left exactly one auditable billing_cap row.
  const rows = await store.nodeQuery("SELECT * FROM events WHERE action='billing_cap'", []);
  check("billing_cap audit row written once", rows.length === 1 && JSON.parse(rows[0].data).cap === 2, `${rows.length} row(s)`);
  store.close();

  // Case 4 (positive): counter survives a store restart.
  store = new SqliteStore(db);
  check("counter persists across restart", (await store.billingUsedToday("perplexity-agent")) === 2);
  check("gated state persists across restart", (await store.observedExhaustedProviders()).has("perplexity-agent"));
} finally {
  try { store.close?.(); } catch {}
  for (const f of [db, `${db}-wal`, `${db}-shm`, policyPath]) rmSync(f, { force: true });
}

const failed = results.filter(r => !r.ok);
console.log(failed.length ? `\n${failed.length} case(s) failed` : "\nAll cases passed");
process.exit(failed.length ? 1 : 0);
