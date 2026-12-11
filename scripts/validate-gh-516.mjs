#!/usr/bin/env node
// gh-436 post-deploy validation: Metewright quota-aware dispatch adapter.
// Temp policy (capacity.metewright.enabled, dispatch on, claude+codex harness order),
// temp SqliteStore, enrolled node with a ready claude harness. Drives the
// real ingest → gate → poll path:
//   ac1 positive: fresh `expired` seat_state → provider gated → poll returns
//     empty (no harness to run).
//   ac2 positive: a fresher `available` observation ungates → task dispatches.
//   ac3 positive: a quota-classified job failure lands a schema-valid
//     failure_observation in observation_journal, deduped by idempotency key.
//   ac4 negative: a stale dead-seat observation never gates (degraded mode),
//     and with the adapter disabled nothing gates at all.
// Requirements: `npm run build` first. Prints PASS/FAIL, exits non-zero on fail.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "uw-validate-436-"));
const policyPath = join(dir, "policy.json");
const policy = {
  schema_version: 1,
  dispatch: {
    enabled: true, default_workspace: "underwright",
    workspaces: { "underwright/underwright": "underwright" },
    harness_order: ["claude"],
  },
  capacity: { metewright: { enabled: true, stale_after_minutes: 30 } },
};
writeFileSync(policyPath, JSON.stringify(policy));
process.env.UNDERWRIGHT_POLICY = policyPath;
process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const { SqliteStore } = await import("../dist/store.js");
const { mergeObservedQuota } = await import("../dist/node-dispatch.js");
const { quotaAllows } = await import("../dist/node-protocol.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const hash = (s) => createHash("sha256").update(s).digest("hex");
const seatObs = (state, key, observed_at) => ({
  node: "mw-host",
  observations: [{
    idempotency_key: key, observation_id: `obs-${key}`,
    observed_at: observed_at ?? new Date().toISOString(),
    identity: { provider: "claude", account: "acct", seat: "s1", observer: { node: "mw-host", harness: "claude" } },
    signal: { type: "seat_state", facts: { state } },
  }],
});

const store = new SqliteStore(join(dir, "store.db"));
try {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "v436-node", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  check("node enrolled + claude attested ready", true);

  // ac1: fresh expired seat → harness gated → nothing to poll
  await store.ingestObservations(seatObs("expired", "v436-1"));
  const task = await store.createTask({ title: "waits", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
  const poll1 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("ac1: fresh expired seat removes harness from eligibility", poll1.empty === true, JSON.stringify(poll1.match?.skipped ?? {}));

  // merged caps show the gate carries state+reset for the gate itself
  const merged = JSON.parse(mergeObservedQuota(JSON.stringify({ harnesses: [{ id: "claude", installed: true, auth_status: "ready" }] }), await store.observedExhaustedProviders()));
  check("ac1: merged quota refuses (quotaAllows=false)", quotaAllows(merged.harnesses[0].quota) === false, JSON.stringify(merged.harnesses[0].quota));

  // ac2: fresher available obs → eligibility restored, task dispatches
  await store.ingestObservations(seatObs("available", "v436-2"));
  const poll2 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("ac2: fresh available restores eligibility", poll2.task_id === task.id, `leased=${poll2.task_id}`);

  // ac3: quota-classified failure exports a schema-valid observation
  await store.finishNodeJob(issued.token, session.session_id, poll2.id, poll2.lease_token, "failed", "You've hit your 5-hour limit. Try again later.");
  const jrows = await store.nodeQuery("SELECT doc FROM observation_journal WHERE signal_type='failure_observation'", []);
  const doc = jrows.length ? JSON.parse(jrows[0].doc) : null;
  check("ac3: failure_observation journaled", jrows.length === 1 && doc?.schema_version === "metewright.observation.v1",
    doc ? `${doc.signal.facts.class} key=${doc.idempotency_key}` : "no row");
  check("ac3: class + idempotency key derived from job", doc?.signal?.facts?.class === "rate_limited" && doc?.idempotency_key === `uw-failure:${poll2.id}:rate_limited`);
  // replayed export dedups on the key
  const r2 = await store.ingestObservations({ observations: [doc] });
  check("ac3: replay dedups on idempotency key", r2.duplicates === 1 && (await store.nodeQuery("SELECT COUNT(*) c FROM observation_journal WHERE signal_type='failure_observation'", []))[0].c === 1);

  // ac4: stale dead seat never gates (degraded mode). Back-date the failed
  // job out of the recent_failure (5m) and per-(node,harness) backoff (15m)
  // windows — those are intended cooldowns, not what this case exercises.
  await store.nodeQuery("UPDATE jobs SET finished_at = datetime('now','-1 hour')", []);
  await store.nodeQuery("DELETE FROM seat_states", []);
  await store.nodeQuery("DELETE FROM provider_quota", []);
  await store.ingestObservations(seatObs("exhausted", "v436-4", new Date(Date.now() - 2 * 3600_000).toISOString()));
  const t2 = await store.createTask({ title: "still goes", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
  const poll3 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("ac4: stale dead seat never gates (degraded mode)", !!poll3.task_id, `leased=${poll3.task_id} skipped=${JSON.stringify(poll3.match?.skipped ?? {})}`);

  // ac4b: adapter disabled → seat rows ingest but never gate
  writeFileSync(policyPath, JSON.stringify({ ...policy, capacity: { metewright: { enabled: false } } }));
  await store.ingestObservations(seatObs("expired", "v436-5"));
  const t3 = await store.createTask({ title: "adapter off", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
  const poll4 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("ac4: adapter off → seats ingest but dispatch unaffected", !!poll4.task_id, `leased=${poll4.task_id} skipped=${JSON.stringify(poll4.match?.skipped ?? {})}`);
} finally {
  try { store.close?.(); } catch {}
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter(r => !r.ok);
console.log(failed.length ? `\n${failed.length} case(s) failed` : "\nAll cases passed");
process.exit(failed.length ? 1 : 0);
