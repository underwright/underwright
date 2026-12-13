#!/usr/bin/env node
// gh-600 post-deploy validation: forecast-informed dispatch.
// Builds throwaway SqliteStores against a temp policy (dispatch enabled,
// forecast_deferral default-on), enrolls a temp node, and drives the real
// ingest → poll path:
//   positive: a metewright `forecast` signal lands in seat_forecasts and is
//             surfaced through the CapacityProvider seam (seatForecasts).
//   positive: two quota_usage reads of one window derive a local forecast
//             (source=derived) — no metewright forecast needed.
//   positive: a single-harness node whose seat is projected to run dry inside
//             the job window skips `deferred_projected_exhaustion` (queryable
//             via match.skipped + an audit row) — no job formed.
//   positive: with a second harness that has headroom, the task is re-routed
//             there (forecast_rerouted audited).
//   negative: a seat forecast to exhaust well after the job window admits
//             normally.
//   negative: a low-confidence forecast is ignored (admits normally).
//   negative: no forecast data at all degrades to current-state matching.
// Requirements: `npm run build` first (imports dist/). No network, no shared
// state — every case uses a fresh temp DB that is deleted on exit. Prints
// PASS/FAIL per case, exits non-zero on any failure.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "uw-validate-600-"));
const policyPath = join(dir, "policy.json");
writeFileSync(policyPath, JSON.stringify({
  schema_version: 1,
  dispatch: {
    enabled: true,
    default_workspace: "underwright",
    workspaces: { "underwright/underwright": "underwright" },
    harness_order: ["claude", "codex"],
  },
}));
process.env.UNDERWRIGHT_POLICY = policyPath;
process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const { SqliteStore } = await import("../dist/store.js");
const { localCapacityProvider, providerForecasts } = await import("../dist/capacity.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const hash = (s) => createHash("sha256").update(s).digest("hex");
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
let seq = 0;
const forecastObs = (provider, projectedMs, confidence = "high") => ({
  node: "metewright-host",
  observations: [{
    idempotency_key: `v600-f-${++seq}`,
    observed_at: iso(),
    identity: { provider, account: "acct", seat: "seat-1", observer: { node: "metewright-host" } },
    signal: {
      type: "forecast",
      window: { duration: "5h" },
      facts: { burn_rate_per_hour: 20, projected_exhausted_at: projectedMs == null ? null : iso(projectedMs), confidence },
    },
  }],
});
const quotaObs = (provider, used, observedAt, resetAt) => ({
  node: "metewright-host",
  observations: [{
    idempotency_key: `v600-q-${++seq}`,
    observed_at: observedAt,
    identity: { provider, account: "acct", seat: "seat-1", observer: { node: "metewright-host" } },
    signal: { type: "quota_usage", unit: "percent", window: { duration: "5h" }, facts: { used, limit: 100, reset_at: resetAt } },
  }],
});

let n = 0;
async function scenario(harnesses, fn) {
  const store = new SqliteStore(join(dir, `store-${++n}.db`));
  try {
    const secret = randomBytes(32).toString("hex");
    const e = await store.createNodeEnrollment({ version: 1, name: `validator-node-${n}`, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
    await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "admin");
    const issued = await store.exchangeNodeEnrollment(e.id, secret);
    const session = await store.startNodeSession(issued.token);
    const caps = await store.putNodeCapabilities(issued.token, session.session_id, 1, {
      protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"],
      harnesses: harnesses.map((id) => ({ id, installed: true, auth_status: "ready", quota: { state: "available" } })),
    });
    if (caps.error) throw new Error(`node caps: ${caps.error}`);
    const newTask = (title) => store.createTask({ title, estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
    const poll = () => store.pollNodeJob(issued.token, session.session_id, 0);
    await fn({ store, newTask, poll });
  } finally {
    try { store.close?.(); } catch {}
  }
}
const audit = async (store, action, taskId) =>
  (await store.nodeQuery("SELECT data FROM events WHERE action=? AND entity_id=?", [action, taskId]));

try {
  // Positive: forecast reaches the board + provider seam; derived forecasts too.
  await scenario(["claude"], async ({ store }) => {
    await store.ingestObservations(forecastObs("claude", 10 * 60_000));
    const rows = await store.nodeQuery("SELECT * FROM seat_forecasts WHERE provider='claude'", []);
    check("forecast signal lands in seat_forecasts", rows.length === 1 && rows[0].source === "metewright" && rows[0].confidence === 0.9 && !!rows[0].projected_exhausted_at, JSON.stringify(rows[0] ?? null));
    const snap = await store.capacitySnapshot(Date.now());
    const fc = providerForecasts(localCapacityProvider, snap, { provider: "claude" });
    check("CapacityProvider exposes projected_exhausted_at + confidence", fc.length === 1 && fc[0].confidence === 0.9 && fc[0].projected_exhausted_at === rows[0].projected_exhausted_at && fc[0].provenance.fresh === true, JSON.stringify(fc[0] ?? null));
    const ev = await store.nodeQuery("SELECT 1 x FROM events WHERE entity_type='seat' AND action='forecast_exhaustion'", []);
    check("projection appearance is audited (seat.forecast_exhaustion)", ev.length === 1);

    const reset = iso(4 * 3_600_000);
    await store.ingestObservations(quotaObs("codex", 40, iso(-30 * 60_000), reset));
    await store.ingestObservations(quotaObs("codex", 70, iso(), reset));
    const derived = await store.nodeQuery("SELECT * FROM seat_forecasts WHERE provider='codex'", []);
    const burn = derived[0]?.burn_rate_per_hour;
    check("local provider derives a forecast from two quota reads", derived.length === 1 && derived[0].source === "derived" && Math.abs(burn - 60) < 1 && !!derived[0].projected_exhausted_at, JSON.stringify(derived[0] ?? null));
  });

  // Positive: only harness projected dry inside the job window → skip.
  await scenario(["claude"], async ({ store, newTask, poll }) => {
    await store.ingestObservations(forecastObs("claude", 10 * 60_000));
    const task = await newTask("exhausting seat");
    const p = await poll();
    check("seat projected to exhaust inside job window is skipped", p.empty === true && p.match?.skipped?.deferred_projected_exhaustion === 1, JSON.stringify(p.match?.skipped ?? {}));
    check("no job formed for the deferred task", (await store.nodeQuery("SELECT COUNT(*) c FROM jobs WHERE task_id=?", [task.id]))[0].c === 0);
    const rows = await audit(store, "deferred_projected_exhaustion", task.id);
    check("skip reason queryable as deferred_projected_exhaustion audit row", rows.length === 1 && JSON.parse(rows[0].data).harnesses?.includes("claude"), rows[0]?.data);
    await poll();
    check("audit row deduped across polls", (await audit(store, "deferred_projected_exhaustion", task.id)).length === 1);
  });

  // Positive: ranked down — re-routed to a harness with headroom.
  await scenario(["claude", "codex"], async ({ store, newTask, poll }) => {
    await store.ingestObservations(forecastObs("claude", 10 * 60_000));
    const task = await newTask("reroute me");
    const p = await poll();
    const job = (await store.nodeQuery("SELECT agent_id FROM jobs WHERE task_id=?", [task.id]))[0];
    check("exhausting harness ranked out; task dispatches on the other", p.task_id === task.id && String(job?.agent_id).startsWith("codex"), `agent=${job?.agent_id} skipped=${JSON.stringify(p.match?.skipped ?? {})}`);
    check("forecast_rerouted audited", (await audit(store, "forecast_rerouted", task.id)).length === 1);
  });

  // Negative: forecast with headroom beyond the job window admits normally.
  await scenario(["claude"], async ({ store, newTask, poll }) => {
    await store.ingestObservations(forecastObs("claude", 48 * 3_600_000));
    const task = await newTask("headroom");
    const p = await poll();
    check("seat with headroom admits normally", p.task_id === task.id && !p.match?.skipped?.deferred_projected_exhaustion, JSON.stringify(p.match?.skipped ?? {}));
  });

  // Negative: low-confidence forecast is ignored.
  await scenario(["claude"], async ({ store, newTask, poll }) => {
    await store.ingestObservations(forecastObs("claude", 10 * 60_000, "low"));
    const task = await newTask("low confidence");
    const p = await poll();
    check("low-confidence forecast does not defer", p.task_id === task.id, JSON.stringify(p.match?.skipped ?? {}));
  });

  // Negative: no forecast data → current-state matching (no metewright dependency).
  await scenario(["claude"], async ({ store, newTask, poll }) => {
    const task = await newTask("no forecast");
    const p = await poll();
    check("missing forecast data degrades to current-state matching", p.task_id === task.id
      && (await store.nodeQuery("SELECT COUNT(*) c FROM seat_forecasts", []))[0].c === 0, JSON.stringify(p.match?.skipped ?? {}));
  });
} catch (err) {
  check("validator ran without error", false, String(err?.stack ?? err));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n${failed.length} case(s) failed` : "\nAll cases passed");
process.exit(failed.length ? 1 : 0);
