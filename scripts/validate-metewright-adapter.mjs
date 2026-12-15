#!/usr/bin/env node
/** gh-436 adapter validation: positive translation/recovery cases plus
 *  negative stale/unknown/redaction cases. Exits non-zero on any failure. */
import assert from "node:assert/strict";
import {
  buildMetewrightFailureObservation,
  mergeMetewrightQuota,
  resetMetewrightAdapter,
  updateMetewrightStatus,
} from "../dist/metewright.js";

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`PASS: ${name}`); }
  catch (error) { failures++; console.error(`FAIL: ${name}: ${error.message}`); }
}

const now = Date.now();
const iso = ms => new Date(now + ms).toISOString();
const config = {
  enabled: true,
  url: "http://metewright.invalid",
  read_token_env: "METEWRIGHT_READ_TOKEN",
  write_token_env: "METEWRIGHT_WRITE_TOKEN",
  timeout_ms: 750,
  refresh_seconds: 30,
  cache_max_age_ms: 90_000,
  seats: { codex: [{ provider: "codex", account: "work", seat: "primary" }] },
};
const caps = JSON.stringify({
  harnesses: [{ id: "codex", installed: true, auth_status: "ready", quota: { state: "available" } }],
});
const row = (state, over = {}) => ({
  identity: { provider: "codex", account: "work", seat: "primary" },
  state,
  reset_at: state === "exhausted" ? iso(3_600_000) : null,
  latest_observed_at: iso(0),
  freshness: { fresh: true, stale_after: iso(60_000) },
  ...over,
});
const doc = rows => ({ schema_version: "metewright.status.v1", generated_at: iso(0), seats: rows });

check("positive: fresh exhausted Metewright evidence closes quota", () => {
  resetMetewrightAdapter();
  updateMetewrightStatus(doc([row("exhausted")]));
  const merged = JSON.parse(mergeMetewrightQuota(caps, config, now));
  assert.equal(merged.harnesses[0].quota.state, "exhausted");
  assert.ok(merged.harnesses[0].quota.resets_at);
});

check("positive: fresher available evidence restores quota", () => {
  updateMetewrightStatus(doc([row("available", { latest_observed_at: iso(1) })]));
  const merged = JSON.parse(mergeMetewrightQuota(caps, config, now));
  assert.equal(merged.harnesses[0].quota.state, "available");
  assert.equal(merged.harnesses[0].quota.resets_at, undefined);
});

check("positive: failure observation is classified, stable, and redacted", () => {
  const observation = buildMetewrightFailureObservation({
    provider: "codex", seat: "primary", node: "node-a",
    result: "HTTP 429 Bearer abcdef123456789 /home/alan/private user@example.com",
    kind: "rate_limit", reset_at: iso(30_000), job_id: "job-v", attempt_id: "attempt-v",
    observed_at: iso(0),
  }, config, now);
  assert.equal(observation.schema_version, "metewright.observation.v1");
  assert.equal(observation.idempotency_key, "underwright/failure/job-v/attempt-v");
  assert.equal(observation.signal.type, "failure_observation");
  assert.equal(observation.signal.facts.class, "rate_limited");
  assert.ok(!observation.signal.facts.redacted_excerpt.includes("abcdef123456789"));
  assert.ok(!observation.signal.facts.redacted_excerpt.includes("/home/alan"));
  assert.ok(!observation.signal.facts.redacted_excerpt.includes("user@example.com"));
});

check("negative: stale exhausted evidence is ignored", () => {
  resetMetewrightAdapter();
  updateMetewrightStatus(doc([row("exhausted", { freshness: { fresh: false, stale_after: iso(-1) } })]));
  const merged = JSON.parse(mergeMetewrightQuota(caps, config, now));
  assert.equal(merged.harnesses[0].quota.state, "available");
});

check("negative: unknown evidence does not invent a capacity decision", () => {
  resetMetewrightAdapter();
  updateMetewrightStatus(doc([row("unknown", { reset_at: null })]));
  const merged = JSON.parse(mergeMetewrightQuota(caps, config, now));
  assert.equal(merged.harnesses[0].quota.state, "available");
});

check("negative: reset passage is not extended into a new exhausted block", () => {
  resetMetewrightAdapter();
  updateMetewrightStatus(doc([row("exhausted", { reset_at: iso(-1) })]));
  const merged = JSON.parse(mergeMetewrightQuota(caps, config, now));
  assert.equal(merged.harnesses[0].quota.resets_at, undefined);
  assert.equal(merged.harnesses[0].quota.state, "available");
});

resetMetewrightAdapter();
if (failures) {
  console.error(`FAIL: ${failures} Metewright adapter validation case(s) failed`);
  process.exit(1);
}
console.log("PASS: all Metewright adapter validation cases passed");
