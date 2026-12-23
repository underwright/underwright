#!/usr/bin/env node
// Validation for gh-669 (epic lanes, phase A): policy.dispatch.lanes caps
// live jobs per cluster at dispatch formation.
//
// Positive: two tasks in cluster lane-x with lanes.lane-x.max_inflight=1 —
//   in-flight never exceeds the cap; the sibling waits as skip_lane_cap and
//   dispatches once the first job finishes. Board `lanes` rollup matches.
// Negative: a lane with no cap (lane-y) and unclustered work dispatch in
//   parallel — the cap does not leak outside its lane.
//
// Requires: `npm run build` (imports dist/). No server/network: uses a
// throwaway SQLite fixture + policy file in a temp dir, removed on exit.
// Usage: node scripts/validate-lanes.mjs   (exit 0 = all PASS)
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
const dir = mkdtempSync(join(tmpdir(), "uw-validate-lanes-"));
const policyPath = join(dir, "policy.json");
writeFileSync(policyPath, JSON.stringify({
  dod: {}, enforcement: "observe",
  dispatch: {
    enabled: true, default_workspace: "underwright",
    workspaces: { "underwright/underwright": "underwright" }, harness_order: ["claude"],
    lanes: { "lane-x": { max_inflight: 1 } },
  },
  model_routing: { enabled: false },
}));
process.env.UNDERWRIGHT_POLICY = policyPath;
const { SqliteStore } = await import("../dist/store.js");

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? `  — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sha = (s) => createHash("sha256").update(s).digest("hex");

const store = new SqliteStore(join(dir, "store.db"));
try {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name: "lanes", device_secret_hash: sha(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "validator");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 8, supported_operation_kinds: ["launch-agent"], features: ["launch-model-flag"],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  const poll = (held) => store.pollNodeJob(issued.token, session.session_id, 0, undefined, held);
  const mk = (title, cluster) => store.createTask({ title, estimate: "M", ac_ids: ["ac-1"], ...(cluster ? { cluster } : {}),
    spec_ref: "https://github.com/underwright/underwright/issues/669" });
  const liveIn = (ids) => store.nodeQuery(
    `SELECT COUNT(DISTINCT task_id) c FROM jobs WHERE status IN ('queued','running') AND task_id IN (${ids.map(() => "?").join(",")})`, ids)[0].c;

  // ── positive: lane-x serializes ──
  const x1 = await mk("x1", "lane-x"); const x2 = await mk("x2", "lane-x");
  const j1 = await poll([]);
  check(j1.task_id === x1.id, "lane-x first task dispatches", JSON.stringify(j1));
  const w = await poll([j1.id]);
  check(w.empty === true && w.match?.skipped?.lane_cap === 1, "lane-x sibling waits with skip_lane_cap", JSON.stringify(w.match));
  check(liveIn([x1.id, x2.id]) === 1, "lane-x in-flight ≤ cap (1)");
  let lx = store.board().lanes.find((l) => l.cluster === "lane-x");
  check(lx?.total === 2 && lx?.in_flight === 1 && lx?.max_inflight === 1, "board lanes rollup matches live state", JSON.stringify(lx));
  await store.finishNodeJob(issued.token, session.session_id, j1.id, j1.lease_token, "done", "UW-RESULT ok");
  const j2 = await poll([j1.id]);
  check(j2.task_id === x2.id, "lane-x sibling dispatches after first finishes", JSON.stringify(j2));

  // ── negative: uncapped lane + unclustered work stay parallel ──
  const y1 = await mk("y1", "lane-y"); const y2 = await mk("y2", "lane-y"); const free = await mk("free", "");
  const held = [j1.id, j2.id]; const formed = [];
  for (let i = 0; i < 3; i++) { const j = await poll(held); if (j.empty) break; held.push(j.id); formed.push(j.task_id); }
  check(formed.includes(y1.id) && formed.includes(y2.id), "uncapped lane-y dispatches both tasks in parallel", JSON.stringify(formed));
  check(formed.includes(free.id), "unclustered task unaffected by lane caps", JSON.stringify(formed));
  check(liveIn([y1.id, y2.id]) === 2, "lane-y in-flight = 2 (no cap)");
  const ly = store.board().lanes.find((l) => l.cluster === "lane-y");
  check(ly?.in_flight === 2 && ly?.max_inflight === null, "board shows lane-y uncapped with 2 in flight", JSON.stringify(ly));
} catch (err) {
  console.log(`FAIL  validator crashed: ${err?.stack ?? err}`);
  failures++;
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks PASS");
process.exit(failures ? 1 : 0);
