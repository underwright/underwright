#!/usr/bin/env node
// gh-566 post-deploy validation: seat return-to-rotation ETAs in dispatch.
// Writes a temp policy (dispatch enabled, capacity.metewright enabled for the
// push channel), enrolls a temp node with a ready claude harness, and drives
// the real poll path:
//   positive: a seat marked out with a return ETA parks dependent work in
//             dispatch_deferrals (reason seat_return:*) — no job formed, no
//             busy re-poll; seat.returning rides the outbox; the ETA is
//             visible on the board seat roster.
//   positive: an early live report releases the deferral and the task
//             dispatches; seat.returned + deferral_expired are audited.
//   positive: ETA passage alone also reopens the gate — the parked task
//             dispatches on schedule without a new observation.
// Requirements: `npm run build` first (imports dist/). Prints PASS/FAIL,
// exits non-zero on any failure.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "uw-validate-566-"));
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
  capacity: { metewright: { enabled: true, stale_after_minutes: 30 } },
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
const future = (ms) => new Date(Date.now() + ms).toISOString();
const seatObs = (state, returnsAt, key) => ({
  node: "metewright-host",
  observations: [{
    idempotency_key: key,
    observed_at: new Date().toISOString(),
    identity: { provider: "claude", account: "acct", seat: "seat-1", observer: { node: "metewright-host" } },
    signal: { type: "seat_state", facts: { state, ...(returnsAt ? { returns_at: returnsAt, confidence: "high" } : {}) } },
  }],
});
const seatEvents = async (store) =>
  (await store.listOutboxEvents({ after: 0, limit: 500 })).events.filter((e) => e.type.startsWith("seat."));

const db = join(dir, "store.db");
const store = new SqliteStore(db);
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

  // Case 1 (positive): seat out with a return ETA defers dependent work.
  const eta = future(30 * 60_000);
  await store.ingestObservations(seatObs("exhausted", eta, "v566-1"));
  const task = await store.createTask({ title: "waits for the seat", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
  const poll1 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("seat-out-with-ETA defers dispatch (no job formed)", poll1.empty === true && poll1.match?.skipped?.deferred_seat_return === 1, JSON.stringify(poll1.match?.skipped ?? {}));
  const parked = await store.nodeQuery("SELECT * FROM dispatch_deferrals WHERE task_id=?", [task.id]);
  check("dispatch_deferrals row parks task until the ETA", parked.length === 1 && String(parked[0].defer_until).includes(eta.slice(0, 16)) && parked[0].reason.startsWith("seat_return:"), parked[0]?.reason);
  check("deferred_seat_return audit row written", (await store.nodeQuery("SELECT 1 x FROM events WHERE action='deferred_seat_return' AND entity_id=?", [task.id])).length === 1);
  check("seat.returning rides the outbox", (await seatEvents(store)).some((ev) => ev.type === "seat.returning" && ev.payload.returns_at === eta));

  const board = await store.board();
  const seatRow = board.seats.find((s) => s.provider === "claude" && s.seat === "seat-1");
  check("board seat roster shows the ETA", seatRow?.state === "exhausted" && String(seatRow?.returns_at).includes(eta.slice(0, 16)), JSON.stringify(seatRow));

  const poll2 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("deferral holds across polls (no busy-spin, no job)", poll2.empty === true && (await store.nodeQuery("SELECT COUNT(*) c FROM jobs WHERE task_id=?", [task.id]))[0].c === 0);

  // Case 2 (positive): early live report releases the deferral.
  await store.ingestObservations(seatObs("available", null, "v566-2"));
  const poll3 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("early return releases deferral; task dispatches", poll3.task_id === task.id, `skipped=${JSON.stringify(poll3.match?.skipped ?? {})}`);
  check("deferral cleared + seat.returned emitted", (await store.nodeQuery("SELECT COUNT(*) c FROM dispatch_deferrals", []))[0].c === 0
    && (await seatEvents(store)).some((ev) => ev.type === "seat.returned"));
  check("estimate cleared from seat_return_estimates", (await store.nodeQuery("SELECT COUNT(*) c FROM seat_return_estimates", []))[0].c === 0);

  // Case 3 (positive): ETA passage alone reopens the gate on schedule.
  await store.nodeQuery("DELETE FROM jobs", []);
  await store.nodeQuery("DELETE FROM tasks", []);
  const eta2 = future(30 * 60_000);
  await store.ingestObservations(seatObs("exhausted", eta2, "v566-3"));
  const waiting = await store.createTask({ title: "waits for eta", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1" });
  check("second task parks on the ETA", (await store.pollNodeJob(issued.token, session.session_id, 0)).empty === true
    && (await store.nodeQuery("SELECT COUNT(*) c FROM dispatch_deferrals WHERE task_id=?", [waiting.id]))[0].c === 1);
  await store.nodeQuery("UPDATE seat_return_estimates SET returns_at=?", [new Date(Date.now() - 1000).toISOString()]);
  const poll5 = await store.pollNodeJob(issued.token, session.session_id, 0);
  check("ETA passage reopens the gate; task dispatches", poll5.task_id === waiting.id, `skipped=${JSON.stringify(poll5.match?.skipped ?? {})}`);
} finally {
  try { store.close?.(); } catch {}
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n${failed.length} case(s) failed` : "\nAll cases passed");
process.exit(failed.length ? 1 : 0);
