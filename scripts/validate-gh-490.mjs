#!/usr/bin/env node
// gh-490 post-deploy validation: reset-window scheduling.
// Writes a temp policy (dispatch.reset_deferral: threshold 80%, horizon 60m,
// urgent_below_priority 2), enrolls a temp node with a ready claude harness,
// and drives the real poll path:
//   positive: a deferrable (priority-2) task routed to a seat at 95% used
//             whose window resets in 30m parks in dispatch_deferrals — no job
//             formed, deferred_reset audit row written.
//   negative: an urgent (priority-1) task on the same constrained seat
//             dispatches immediately; a seat under threshold defers nothing.
//   positive: once the window resets the parked deferral expires, clears,
//             and the task dispatches (deferral_expired audit row).
// Requirements: `npm run build` first (imports dist/). Prints PASS/FAIL,
// exits non-zero on any failure.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "uw-validate-490-"));
const policyPath = join(dir, "policy.json");
writeFileSync(policyPath, JSON.stringify({
  schema_version: 1,
  dispatch: {
    enabled: true,
    default_workspace: "underwright",
    workspaces: { "underwright/underwright": "underwright" },
    harness_order: ["claude"],
    reset_deferral: { threshold: 80, horizon_minutes: 60, urgent_below_priority: 2 },
  },
}));
process.env.UNDERWRIGHT_POLICY = policyPath;
process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const { SqliteStore } = await import("../dist/store.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const hash = (s) => createHash("sha256").update(s).digest("hex");
const quotaObs = (used, resetAt, key) => ({
  node: "metewright-host",
  observations: [{
    idempotency_key: key,
    observed_at: new Date().toISOString(),
    identity: { provider: "claude", account: "acct", seat: "seat-1", observer: { node: "metewright-host" } },
    signal: { type: "quota_usage", facts: { used, limit_kind: "tokens", ...(resetAt ? { reset_at: resetAt } : {}) }, window: { duration: "5h" } },
  }],
});

const db = join(dir, "store.db");
const store = new SqliteStore(db);
const RealDate = Date;
let clockOffset = 0;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length) super(...args);
    else super(RealDate.now() + clockOffset);
  }
  static now() { return RealDate.now() + clockOffset; }
};
try {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "validator-node", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  const caps = await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  check("node enrolled + harness attested", !caps.error, caps.error ?? "ready");

  // Case 1 (positive): deferrable task on a near-spent seat parks for reset.
  const resetAt = new Date(Date.now() + 10 * 60_000).toISOString();
  await store.ingestObservations(quotaObs(95, resetAt, "v490-1"));
  const task = await store.createTask({ title: "deferrable", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
  const poll1 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("deferrable task deferred (no job formed)", poll1.empty === true && poll1.match?.skipped?.deferred_reset === 1, JSON.stringify(poll1.match?.skipped ?? {}));
  const parked = await store.nodeQuery("SELECT * FROM dispatch_deferrals WHERE task_id=?", [task.id]);
  check("dispatch_deferrals row parks task until reset", parked.length === 1 && String(parked[0].defer_until).includes(resetAt.slice(0, 16)), parked[0]?.defer_until);
  check("deferred_reset audit row written", (await store.nodeQuery("SELECT 1 x FROM events WHERE action='deferred_reset' AND entity_id=?", [task.id])).length === 1);

  // Case 2 (negative): urgent priority on the same seat dispatches anyway.
  const urgent = await store.createTask({ title: "urgent", estimate: "M", ac_ids: ["ac-1"], priority: 1, spec_ref: "https://github.com/underwright/underwright/issues/1" });
  // Free the task from its parked state first so only the urgent one is live.
  await store.setTaskStatus(task.id, "blocked", "validator");
  const poll2 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("urgent task dispatches despite constrained seat", poll2.task_id === urgent.id, `leased ${poll2.task_id}`);
  check("urgent lease carried no deferral", (await store.nodeQuery("SELECT COUNT(*) c FROM dispatch_deferrals WHERE task_id=?", [urgent.id]))[0].c === 0);

  // Case 3 (negative): a seat under threshold defers nothing.
  await store.finishNodeJob(issued.token, session.session_id, poll2.id, poll2.lease_token, "done", "validated urgent dispatch");
  await store.setTaskStatus(urgent.id, "blocked", "validator");
  await store.ingestObservations(quotaObs(20, resetAt, "v490-3"));
  const roomy = await store.createTask({ title: "roomy seat", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
  const poll3 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("under-threshold seat dispatches (no deferral)", poll3.task_id === roomy.id, `skipped=${JSON.stringify(poll3.match?.skipped ?? {})}`);

  // Case 4 (positive): release after reset — expired park clears, job forms.
  await store.finishNodeJob(issued.token, session.session_id, poll3.id, poll3.lease_token, "done", "validated headroom dispatch");
  await store.setTaskStatus(roomy.id, "blocked", "validator");
  await store.ingestObservations(quotaObs(95, resetAt, "v490-4"));
  const waiting = await store.createTask({ title: "waits for reset", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
  expect_empty: {
    const p = await store.pollNodeJob(issued.token, session.session_id, 0);
    if (p.empty !== true) { check("task parks before reset", false, "job formed early"); break expect_empty; }
    check("task parks before reset", true);
  }
  // Seat reports a fresh window after reset; the parked deadline passes.
  await store.ingestObservations(quotaObs(2, new Date(Date.now() + 4 * 3600_000).toISOString(), "v490-5"));
  clockOffset = 10 * 60_000 + 1;
  await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  const poll5 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("post-reset task dispatches", poll5.task_id === waiting.id, `skipped=${JSON.stringify(poll5.match?.skipped ?? {})}`);
  check("expired deferral cleared + audited", (await store.nodeQuery("SELECT COUNT(*) c FROM dispatch_deferrals WHERE task_id=?", [waiting.id]))[0].c === 0
    && (await store.nodeQuery("SELECT 1 x FROM events WHERE action='deferral_expired' AND entity_id=?", [waiting.id])).length === 1);
  const wakes = (await store.listOutboxEvents({ types: ["wait.resolved"] })).events;
  check("reset publishes wait.resolved", wakes.some(e => e.task_id === waiting.id));
} finally {
  globalThis.Date = RealDate;
  try { store.close?.(); } catch {}
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter(r => !r.ok);
console.log(failed.length ? `\n${failed.length} case(s) failed` : "\nAll cases passed");
process.exit(failed.length ? 1 : 0);
