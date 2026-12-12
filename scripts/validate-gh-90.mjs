#!/usr/bin/env node
// gh-90 post-deploy validation: completion auto-spawns a review task.
// Writes a temp policy with the lifecycle on and an empty temp SQLite store,
// then drives the real completion and poll paths:
//   positive: complete_task on a feature spawns one linked code review,
//             audited as review_spawned with its review_kind.
//   positive: architecture work spawns a design review.
//   positive: a node with claude + codex takes a claude-implemented review
//             as codex, even though claude is first in harness_order.
//   negative: retrying complete_task and reopening then recompleting do not
//             double-spawn.
//   negative: completing the review itself spawns no review-of-review.
//   negative: a node with only claude-family harnesses (claude, claude-code)
//             never takes that review.
//   negative: lifecycle.enabled=false spawns nothing.
//   positive/negative (delivery path): a claude worker delivers a task with
//             evidence but no claim/complete_task; the sweeper closes it.
//             A claude-only node never takes its review; a mixed node takes
//             it as codex (the sweeper is never treated as the implementer).
// Requirements: `npm run build` first (imports dist/). No network, no shared
// state; the temp dir is removed on exit. Prints PASS/FAIL per case and exits
// non-zero on any failure.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "uw-validate-90-"));
const policyPath = join(dir, "policy.json");
const basePolicy = {
  dod: {}, enforcement: "observe",
  lifecycle: { enabled: true, pipelines: {} },
  dispatcher: { enabled: false, review: { require_different_harness: true } },
  dispatch: {
    enabled: true,
    default_workspace: "underwright",
    workspaces: { "underwright/underwright": "underwright" },
    harness_order: ["claude", "claude-code", "codex"],
  },
};
const writePolicy = (p) => writeFileSync(policyPath, JSON.stringify(p));
writePolicy(basePolicy);
process.env.UNDERWRIGHT_POLICY = policyPath;
process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";

const { SqliteStore } = await import("../dist/store.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const hash = (s) => createHash("sha256").update(s).digest("hex");
const SPEC = "https://github.com/underwright/underwright/issues/90";
let n = 0;

function finished(store, impl, type = "feature") {
  const t = store.createTask({ title: `gh-90 probe ${++n}`, spec_ref: SPEC, type, estimate: "M", ac_ids: ["ac1"] });
  store.claimTask(t.id, impl);
  store.reportEvidence({ task_id: t.id, agent_id: impl, kind: "test_run", output: "ok", exit_code: 0, ac_ids: ["ac1"] });
  return t;
}
const reviews = (store, id) => (store.getTask(id).reviews ?? []).map((r) => store.getTask(r));

async function node(store, name, harnesses) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "validator");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 2, supported_operation_kinds: ["launch-agent"], features: [],
    harnesses: harnesses.map((id) => ({ id, installed: true, auth_status: "ready", quota: { state: "available" } })),
  });
  return { token: issued.token, sid: session.session_id };
}

try {
  // ── auto-spawn ────────────────────────────────────────────────
  let store = new SqliteStore(join(dir, "a.db"));
  const t = finished(store, "claude@impl");
  const done = store.completeTask(t.id, "claude@impl");
  const rs = reviews(store, t.id);
  check("auto-spawn: completion creates one linked code review",
    done.completed === t.id && rs.length === 1 && rs[0].type === "review" && rs[0].review_of === t.id && rs[0].review_kind === "code",
    JSON.stringify(rs.map((r) => ({ id: r.id, kind: r.review_kind, status: r.status }))));
  const ev = store.auditLog(200).find((e) => e.entity_id === t.id && e.action === "review_spawned");
  check("auto-spawn: audited review_spawned with review_kind", !!ev && JSON.parse(ev.data).review_kind === "code", ev?.data ?? "no event");

  const a = finished(store, "codex@impl", "architecture");
  store.completeTask(a.id, "codex@impl");
  check("auto-spawn: architecture → design review", reviews(store, a.id).map((r) => r.review_kind).join() === "design");

  // ── idempotent ───────────────────────────────────────────────
  store.completeTask(t.id, "claude@impl");
  store.setTaskStatus(t.id, "open", "validator");
  store.claimTask(t.id, "claude@impl");
  store.completeTask(t.id, "claude@impl");
  check("idempotent (negative): retry + reopen/recomplete keep exactly one review", reviews(store, t.id).length === 1,
    `${reviews(store, t.id).length} review(s)`);

  // ── harness separation (pull-through) ────────────────────────
  const rid = rs[0].id;
  const sameFamily = await node(store, "claudebox", ["claude", "claude-code"]);
  // Drain everything this node will take; the codex-implemented design review
  // is fair game for claude, but the claude-implemented review never is.
  const taken = [];
  for (let i = 0; i < 4; i++) {
    const j = await store.pollNodeJob(sameFamily.token, sameFamily.sid, 0, undefined, taken.map((x) => x.id));
    if (j.empty) break;
    taken.push(j);
  }
  check("harness-separation (negative): claude-family-only node never takes a claude-implemented review",
    !taken.some((j) => j.task_id === rid),
    `took ${JSON.stringify(taken.map((j) => `${j.task_id}:${j.node_spec?.payload?.harness}`))}`);
  const mixed = await node(store, "mixedbox", ["claude", "claude-code", "codex"]);
  const job = await store.pollNodeJob(mixed.token, mixed.sid, 0, undefined);
  check("harness-separation (positive): mixed node launches the review as codex",
    job.task_id === rid && job.node_spec?.payload?.harness === "codex",
    `task=${job.task_id} harness=${job.node_spec?.payload?.harness}`);

  // ── no review-of-review ──────────────────────────────────────
  store.claimTask(rid, "codex@mixedbox");
  store.reportEvidence({ task_id: rid, agent_id: "codex@mixedbox", kind: "review", output: "LGTM", exit_code: 0, ac_ids: ["ac1"] });
  store.completeTask(rid, "codex@mixedbox");
  check("negative: completing a review spawns no review-of-review", reviews(store, rid).length === 0);
  store.close();

  // ── delivery path: unclaimed delivery, sweeper close ─────────
  store = new SqliteStore(join(dir, "c.db"));
  const implNode = await node(store, "implbox", ["claude"]);
  const d = store.createTask({ title: `gh-90 probe ${++n}`, spec_ref: SPEC, type: "feature", estimate: "M", ac_ids: ["ac1"] });
  const dj = await store.pollNodeJob(implNode.token, implNode.sid, 0);
  store.reportEvidence({ task_id: d.id, agent_id: dj.agent_id, kind: "test_run", output: "ok", exit_code: 0, ac_ids: ["ac1"] });
  await store.finishNodeJob(implNode.token, implNode.sid, dj.id, dj.lease_token, "done", "delivered");
  store.completeTask(d.id, "sweeper", true);
  const [drid] = store.getTask(d.id).reviews ?? [];
  const claudeOnly = await node(store, "claudeonly", ["claude", "claude-code"]);
  const cj = await store.pollNodeJob(claudeOnly.token, claudeOnly.sid, 0);
  check("harness-separation (negative, delivery): claude-only node never takes the review of a claude-delivered, sweeper-closed task",
    !!drid && cj.task_id !== drid, `delivered_by=${dj.agent_id} review=${drid} took=${cj.task_id ?? "nothing"}`);
  const mixed2 = await node(store, "mixedbox2", ["claude", "claude-code", "codex"]);
  const mj = await store.pollNodeJob(mixed2.token, mixed2.sid, 0);
  check("harness-separation (positive, delivery): mixed node launches that review as codex",
    mj.task_id === drid && mj.node_spec?.payload?.harness === "codex", `task=${mj.task_id} harness=${mj.node_spec?.payload?.harness}`);
  store.close();

  // ── stage off ────────────────────────────────────────────────
  writePolicy({ ...basePolicy, lifecycle: { enabled: false } });
  store = new SqliteStore(join(dir, "b.db"));
  const off = finished(store, "claude@impl");
  store.completeTask(off.id, "claude@impl");
  check("negative: lifecycle.enabled=false spawns nothing", reviews(store, off.id).length === 0);
  store.close();
} catch (err) {
  check("validator ran without throwing", false, err?.stack ?? String(err));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`${failed ? "FAIL" : "PASS"} gh-90: ${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
