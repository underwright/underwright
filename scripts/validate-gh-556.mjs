#!/usr/bin/env node
// gh-556 post-deploy validation: CapacityProvider seam.
//   positive (each provider): configure capacity.provider = local | metewright,
//     drive a real dispatch quota check through the store, and assert the
//     provider interface yields the same decision shape. A job-result
//     provider_quota mark gates dispatch identically under both providers; the
//     Metewright provider additionally gates on fresh pushed seat_states while
//     the local provider does not (proving the implementations are distinct
//     behind the same interface).
//   negative: capacity.provider = "bogus" fails closed at config load and at
//     provider resolution instead of silently dispatching.
// Requirements: `npm run build` first. Prints PASS/FAIL, exits non-zero on fail.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const hash = (s) => createHash("sha256").update(s).digest("hex");
const future = (ms) => new Date(Date.now() + ms).toISOString();

const { SqliteStore } = await import("../dist/store.js");
const { loadPolicy } = await import("../dist/policy.js");
const { resolveCapacityProvider } = await import("../dist/capacity.js");
const { resetMetewrightAdapter } = await import("../dist/metewright.js");

const dir = mkdtempSync(join(tmpdir(), "uw-validate-556-"));
process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

function writePolicy(capacity) {
  const policyPath = join(dir, `policy-${capacity.provider}.json`);
  writeFileSync(policyPath, JSON.stringify({
    schema_version: 1,
    dispatch: {
      enabled: true, default_workspace: "underwright",
      workspaces: { "underwright/underwright": "underwright" },
      harness_order: ["claude"],
    },
    capacity,
  }));
  process.env.UNDERWRIGHT_POLICY = policyPath;
  return policyPath;
}

async function enrollClaudeNode(store) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "v556-node", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  return { ...issued, session };
}

const seatObs = (state, key) => ({
  node: "mw-host",
  observations: [{
    idempotency_key: key, observation_id: `obs-${key}`,
    observed_at: new Date().toISOString(),
    identity: { provider: "claude", account: "acct", seat: "s1", observer: { node: "mw-host", harness: "claude" } },
    signal: { type: "seat_state", facts: { state } },
  }],
});

const stores = [];
try {
  for (const id of ["local", "metewright"]) {
    resetMetewrightAdapter();
    writePolicy(id === "metewright"
      ? { provider: "metewright", metewright: { enabled: true, stale_after_minutes: 30 } }
      : { provider: "local" });

    const provider = resolveCapacityProvider(loadPolicy());
    check(`[${id}] policy resolves provider id`, provider.id === id, `id=${provider.id}`);

    const store = new SqliteStore(join(dir, `store-${id}.db`));
    stores.push(store);
    const node = await enrollClaudeNode(store);

    // Decision shape: the interface returns the documented facts for every provider.
    const snapshot = { now: Date.now(), seats: [], windows: [], providerQuota: [], billingCaps: [], returnEstimates: [], roster: {} };
    const availability = provider.seatAvailability(snapshot, { provider: "claude", account: "acct", seat: "s1" });
    const windows = provider.quotaWindows(snapshot, { provider: "claude", account: "acct", seat: "s1" });
    const lease = provider.allocationLease({ id: "task-shape" }, { provider: "claude", account: "acct", seat: "s1" });
    const shapeOk =
      availability.provider === "claude" && availability.seat === "s1" &&
      ["usable", "constrained", "unknown"].includes(availability.availability) &&
      availability.provenance && typeof availability.provenance.fresh === "boolean" && typeof availability.provenance.confidence === "number" &&
      Array.isArray(windows) && lease.allocation_id === "uw-alloc:task-shape" && lease.task_id === "task-shape" && lease.provenance;
    check(`[${id}] interface decision shape (seatAvailability/quotaWindows/allocationLease)`, !!shapeOk,
      `availability=${availability.availability} provenance=${availability.provenance?.source}`);

    // Positive: a job-result provider_quota mark gates dispatch through the interface.
    store.markQuotaExhausted("claude", future(3_600_000), "val-556", "rate_limit");
    const task = await store.createTask({ title: `${id} gated`, estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
    const gated = await store.pollNodeJob(node.token, node.session.session_id, 0);
    check(`[${id}] dispatch quota gate closes on provider_quota (identical shape)`, gated.empty === true,
      JSON.stringify(gated.match?.skipped ?? {}));

    // Clear the mark → dispatch works unchanged.
    await store.nodeQuery("DELETE FROM provider_quota", []);
    store.lastDispatchAttempt?.clear?.();
    const leased = await store.pollNodeJob(node.token, node.session.session_id, 0);
    check(`[${id}] dispatch resumes after the gate opens`, leased.task_id === task.id, `leased=${leased.task_id ?? "(none)"}`);
  }

  // Distinct implementations behind the seam: a fresh pushed dead seat gates
  // the Metewright provider but is ignored by the local provider. Fresh store
  // so no earlier lease interferes with the observation.
  for (const id of ["local", "metewright"]) {
    resetMetewrightAdapter();
    writePolicy(id === "metewright"
      ? { provider: "metewright", metewright: { enabled: true, stale_after_minutes: 30 } }
      : { provider: "local" });

    const store = new SqliteStore(join(dir, `seat-store-${id}.db`));
    stores.push(store);
    const node = await enrollClaudeNode(store);
    await store.ingestObservations(seatObs("expired", `v556-seat-${id}`));
    const t2 = await store.createTask({ title: `${id} pushed`, estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
    const polled = await store.pollNodeJob(node.token, node.session.session_id, 0);
    if (id === "metewright") {
      check("[metewright] fresh pushed expired seat gates dispatch", polled.empty === true, JSON.stringify(polled.match?.skipped ?? {}));
    } else {
      check("[local] local provider ignores pushed seat_states (distinct impl)", polled.task_id === t2.id, `leased=${polled.task_id ?? "(none)"}`);
    }
  }

  // Negative: unknown provider fails closed at config load and at resolution.
  const bogusPath = join(dir, "policy-bogus.json");
  writeFileSync(bogusPath, JSON.stringify({ capacity: { provider: "bogus" } }));
  let loadRejected = false;
  let loadMessage = "";
  try { loadPolicy(bogusPath); }
  catch (error) { loadRejected = true; loadMessage = error instanceof Error ? error.message : String(error); }
  check("negative: capacity.provider=bogus rejects at config load", loadRejected, loadMessage);

  let resolveRejected = false;
  try { resolveCapacityProvider({ capacity: { provider: "bogus" } }); }
  catch { resolveRejected = true; }
  check("negative: unknown provider fails closed at resolution (no silent fallback)", resolveRejected);
} finally {
  for (const store of stores) { try { store.close?.(); } catch {} }
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter(r => !r.ok);
console.log(failed.length ? `\n${failed.length} case(s) failed` : "\nAll cases passed");
process.exit(failed.length ? 1 : 0);
