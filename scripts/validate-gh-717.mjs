/** gh-717 validation: dispatch head-of-line starvation.
 *  Dep-blocked tasks used to fill the ranked 25-task candidate window
 *  (ranking boosts unblockers) so runnable tasks behind them never dispatched.
 *
 *  Positive: 30 dep-blocked tasks (each with a dependent) outrank one runnable
 *    task → a node poll leases a job for the runnable task.
 *  Positive: a review task blocked_by its in_review subject still dispatches.
 *  Negative: tasks with an unfinished blocker never dispatch; blocked count
 *    still reported as match.skipped.blocked_deps.
 *
 *  Hermetic — drives dist/store.js SqliteStore in a temp dir with a temp
 *  policy. No live board, no network. Requires: npm run build.
 *  Run: node scripts/validate-gh-717.mjs
 *  Post-deploy (manual, leader with telemetry on): dispatch.match spans should
 *  no longer show skipped_blocked_deps == considered with formed:false while
 *  runnable groomed tasks exist. */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "uw-validate-717-"));
process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
writeFileSync(process.env.UNDERWRIGHT_POLICY, JSON.stringify({
  dod: {}, enforcement: "observe",
  dispatch: { enabled: true, default_workspace: "underwright", workspaces: { "underwright/underwright": "underwright" }, harness_order: ["claude"] },
}));
const { SqliteStore } = await import("../dist/store.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};
const hash = (s) => createHash("sha256").update(s).digest("hex");
const task = (over = {}) => ({ title: "t", estimate: "M", ac_ids: ["ac-1"], spec_ref: "https://github.com/underwright/underwright/issues/1", ...over });

async function nodeFor(store, name = "node") {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["underwright"], repository_ids: [] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  await store.putNodeCapabilities(issued.token, session.session_id, 1, {
    protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"], features: ["launch-model-flag"],
    harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
  });
  return { token: issued.token, sid: session.session_id };
}

try {
  // ---- starvation: >window dep-blocked tasks rank above a runnable one -----
  {
    const store = new SqliteStore(join(dir, "a.db"));
    const n = await nodeFor(store);
    const runnable = await store.createTask(task({ title: "runnable", priority: 3 }));
    const blocker = await store.createTask(task({ title: "held blocker", priority: 3 }));
    await store.claimTask(blocker.id, "someone@else");
    for (let i = 0; i < 30; i++) {
      const t = await store.createTask(task({ title: `blocked ${i}`, priority: 0 }));
      store.updateTask(t.id, { blocked_by: [blocker.id] }, "validate");
      await store.createTask(task({ title: `dependent ${i}`, priority: 0, blocked_by: [t.id] }));
    }
    const r1 = await store.pollNodeJob(n.token, n.sid, 0);
    check("positive: runnable task dispatches past 60 dep-blocked tasks", r1.task_id === runnable.id, `task_id=${r1.task_id ?? "none"} empty=${r1.empty}`);
    const r2 = await store.pollNodeJob(n.token, n.sid, 0, undefined, r1.id ? [r1.id] : []);
    const jobs = store.nodeQuery("SELECT COUNT(*) c FROM jobs WHERE task_id<>?", [runnable.id])[0].c;
    check("negative: no dep-blocked task dispatches", r2.empty === true && jobs === 0, `empty=${r2.empty} other_jobs=${jobs}`);
    check("negative: blocked tasks still reported in skipped.blocked_deps", r2.match?.skipped?.blocked_deps === 60, JSON.stringify(r2.match?.skipped));
    store.close();
  }
  // ---- review dep rule: in_review subject satisfies a review's dep ---------
  {
    const store = new SqliteStore(join(dir, "b.db"));
    const n = await nodeFor(store);
    const subj = await store.createTask(task({ title: "subject" }));
    await store.reportEvidence({ task_id: subj.id, agent_id: "a", kind: "test_run", output: "ok" });
    await store.setTaskStatus(subj.id, "in_review", "a");
    const review = await store.createTask(task({ title: "review", type: "review", review_of: subj.id, review_kind: "code" }));
    store.updateTask(review.id, { blocked_by: [subj.id] }, "validate");
    const normal = await store.createTask(task({ title: "normal", blocked_by: [subj.id] }));
    const r1 = await store.pollNodeJob(n.token, n.sid, 0);
    check("positive: review task with in_review subject dispatches", r1.task_id === review.id, `task_id=${r1.task_id ?? "none"}`);
    const r2 = await store.pollNodeJob(n.token, n.sid, 0, undefined, r1.id ? [r1.id] : []);
    const jobs = store.nodeQuery("SELECT COUNT(*) c FROM jobs WHERE task_id=?", [normal.id])[0].c;
    check("negative: non-review task blocked on in_review subject stays blocked", r2.empty === true && jobs === 0, `empty=${r2.empty} jobs=${jobs}`);
    store.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `FAIL: ${failures} check(s) failed` : "PASS: all gh-717 checks");
process.exit(failures ? 1 : 0);
