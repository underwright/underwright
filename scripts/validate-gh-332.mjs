#!/usr/bin/env node
// gh-332 post-deploy validation: estimate-scaled launch timeouts + timeout
// outcome_reason. Run from a checkout with `npm run build` done, against the
// deployed control-plane store:
//
//   DATABASE_URL=postgres://...  node scripts/validate-gh-332.mjs [--since ISO] [--node-config FILE]
//   UNDERWRIGHT_DB=/path/underwright.db node scripts/validate-gh-332.mjs [--since ISO]
//
// --since        only inspect launch-agent jobs created at/after this time
//                (default: last 24h; set it to the deploy time)
// --node-config  also check a node's executor config ceiling (timeoutMs)
//
// Each case prints PASS/FAIL/SKIP; exit code is non-zero on any FAIL.
import { openStore } from "../dist/store.js";
import { nodeSpecSchema, nodeOutcomeReason, nodeJobGraceMs, NODE_JOB_GRACE_MAX_MS } from "../dist/node-protocol.js";
import { effectiveTimeoutMs } from "../dist/node-executors.js";
import { launchTimeoutSeconds, loadPolicy } from "../dist/policy.js";
import { readFileSync } from "node:fs";

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const since = arg("--since") ?? new Date(Date.now() - 24 * 3600 * 1000).toISOString();
const nodeConfig = arg("--node-config");
let failed = 0;
const report = (ok, name, detail = "") => {
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  if (ok === false) failed++;
  console.log(`${tag} ${name}${detail ? ` — ${detail}` : ""}`);
};

// --- offline (code-level) cases: catch a stale build being deployed --------
report(effectiveTimeoutMs(14_400_000, 7200) === 7_200_000, "positive: L budget (7200s) is not capped at 600s under a 4h node ceiling");
report(effectiveTimeoutMs(600_000, 7200) === 600_000, "negative: node ceiling still caps a larger spec budget (Math.min)");
report(nodeSpecSchema.safeParse({ version: 1, kind: "launch-agent", timeout_seconds: 7200, payload: {} }).success, "positive: protocol accepts timeout_seconds=7200");
report(!nodeSpecSchema.safeParse({ version: 1, kind: "launch-agent", timeout_seconds: 99999, payload: {} }).success, "negative: protocol rejects timeout_seconds above 14400");
report(nodeOutcomeReason("failed", { outcome_reason: "timeout" }) === "timeout", "positive: timeout metadata maps to outcome_reason=timeout");
report(nodeOutcomeReason("failed", { outcome_reason: "rm -rf" }) === null && nodeOutcomeReason("done", { outcome_reason: "timeout" }) === null,
  "negative: unknown reasons and done jobs record no outcome_reason");

report(nodeJobGraceMs({ timeout_seconds: 7200 }) > 7_200_000, "positive: stall grace outlasts an L job's 2h budget (not the old 30m cap)");
report(nodeJobGraceMs({}) === NODE_JOB_GRACE_MAX_MS && nodeJobGraceMs('{"timeout_seconds":600}') === NODE_JOB_GRACE_MAX_MS,
  "negative: jobs without a long budget keep the 30m grace ceiling");

// --- deployed store cases --------------------------------------------------
const store = await openStore(process.env.UNDERWRIGHT_DB ?? "underwright.db");
try {
  const policy = loadPolicy();
  // SQLite created_at is datetime('now') ("YYYY-MM-DD HH:MM:SS"); Postgres takes ISO.
  const createdSince = process.env.DATABASE_URL ? since : since.replace("T", " ").replace(/\.\d+Z?$|Z$/, "");
  const rows = await store.nodeQuery(
    `SELECT j.id, j.node_spec, j.created_at, t.estimate FROM jobs j LEFT JOIN tasks t ON t.id = j.task_id
     WHERE j.type='node' AND j.dedupe_key LIKE 'dispatch:%' AND j.created_at >= ? ORDER BY j.created_at DESC LIMIT 200`,
    [createdSince],
  );
  if (!rows.length) report(null, "positive: dispatched launch-agent jobs carry estimate-scaled timeout_seconds", `no dispatch jobs since ${since}`);
  else {
    const bad = [];
    for (const r of rows) {
      let spec = {};
      try { spec = typeof r.node_spec === "string" ? JSON.parse(r.node_spec) : r.node_spec ?? {}; } catch {}
      if (spec.kind !== "launch-agent") continue;
      const want = launchTimeoutSeconds(r.estimate, policy);
      if (spec.timeout_seconds !== want) bad.push(`${r.id} estimate=${r.estimate} timeout_seconds=${spec.timeout_seconds ?? "missing"} want=${want}`);
    }
    report(bad.length === 0, `positive: ${rows.length} dispatched launch-agent jobs since ${since} carry estimate-scaled timeout_seconds`,
      bad.slice(0, 5).join("; "));
  }

  const timeouts = await store.nodeQuery(
    `SELECT id, outcome_reason, result FROM jobs WHERE type='node' AND status='failed' AND finished_at >= ? ORDER BY finished_at DESC LIMIT 500`,
    [since],
  );
  // A job whose output shows the executor timeout marker must be tagged.
  const untagged = timeouts.filter(r => /\ntimed out after \d+s\n/.test(r.result ?? "") && r.outcome_reason !== "timeout");
  const tagged = timeouts.filter(r => r.outcome_reason === "timeout");
  report(untagged.length === 0, "negative: no timed-out job since deploy is left untagged (indistinguishable from a crash)",
    untagged.slice(0, 5).map(r => `${r.id}:${r.outcome_reason ?? "null"}`).join(", "));
  report(tagged.length ? true : null, "positive: timeout deaths recorded as outcome_reason=timeout",
    tagged.length ? `${tagged.length} job(s), e.g. ${tagged[0].id}` : "no timeout deaths since deploy (nothing to observe)");
} finally {
  await store.close?.();
}

if (nodeConfig) {
  const cfg = JSON.parse(readFileSync(nodeConfig, "utf8"));
  const ceiling = cfg.timeoutMs;
  report(ceiling === undefined || ceiling >= 7_200_000, `node ceiling ${nodeConfig} timeoutMs=${ceiling ?? "unset"} lets L tasks (7200s) run`,
    ceiling !== undefined && ceiling < 7_200_000 ? "raise timeoutMs (e.g. `underwright node config set timeoutMs 14400000`)" : "");
}

console.log(failed ? `\n${failed} FAIL` : "\nALL PASS");
process.exit(failed ? 1 : 0);
