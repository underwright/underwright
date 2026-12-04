#!/usr/bin/env node
// gh-443 post-deploy validation: uw-mirror tasks route to the SOURCE board's
// workspace and can never be leased into a mirror-repo (underwright) worktree.
// Run from a checkout with `npm run build` done:
//
//   node scripts/validate-gh-443.mjs
//
// Drives a scratch SqliteStore + scratch dispatch policy — no control-plane
// access, no side effects outside a temp dir.
//
//   positive: a uw-mirror task whose source maps to a dispatch workspace is
//             leased to a node approved for that workspace, with the SOURCE
//             workspace_id in the spec
//   positive: dispatch.mirror_workspaces overrides reach a source that has
//             no identity mapping
//   negative: a mirror task is never leased to a node approving only the
//             mirror repo's default workspace (the gh-443 bug)
//   negative: a mirror task with an unmapped source stays queued across
//             repeated sweeps — exactly one mirror_unrouted routing-skip per
//             sweep, zero job rows, no audit writes
//
// Each case prints PASS/FAIL; exit code is non-zero on any FAIL.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
if (!existsSync(join(root, "dist", "store.js"))) { console.error("run npm run build first"); process.exit(1); }
const { SqliteStore } = await import(join(root, "dist", "store.js"));

process.env.UNDERWRIGHT_DISPATCH_THROTTLE_MS = "0";
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failed++;
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh443-"));
const policyPath = join(dir, "policy.json");
const writePolicy = (extra = {}) => writeFileSync(policyPath, JSON.stringify({
  dod: {}, enforcement: "observe",
  dispatch: {
    enabled: true,
    default_workspace: "underwright",
    workspaces: { "underwright/underwright": "underwright", "alandennis1024/kraftina": "kraftina" },
    harness_order: ["claude", "codex"],
    ...extra,
  },
}));
writePolicy();
process.env.UNDERWRIGHT_POLICY = policyPath;

const store = new SqliteStore(join(dir, "board.db"));
const hash = s => createHash("sha256").update(s).digest("hex");
const caps = { protocol_version: 1, max_concurrency: 4, supported_operation_kinds: ["launch-agent"],
  features: ["launch-model-flag"], harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }] };

async function node(name, workspace_ids) {
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({ version: 1, name, device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
  await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: ["launch-agent"], workspace_ids, repository_ids: [] }, "admin");
  const issued = await store.exchangeNodeEnrollment(e.id, secret);
  const session = await store.startNodeSession(issued.token);
  const r = await store.putNodeCapabilities(issued.token, session.session_id, 1, caps);
  if (r.error) throw new Error(`attest failed: ${r.error}`);
  return { token: issued.token, session_id: session.session_id };
}
const mirrorTask = ref => store.createTask({ title: `mirror ${ref}`, estimate: "M", ac_ids: ["ac-1"], spec_ref: ref });
const jobCount = taskId => store.db.prepare("SELECT COUNT(*) c FROM jobs WHERE task_id=?").get(taskId).c;
const eventCount = () => store.db.prepare("SELECT COUNT(*) c FROM events").get().c;
const finish = (n, j) => store.finishNodeJob(n.token, n.session_id, j.id, j.lease_token, "done", "validated");

try {
  const srcNode = await node("src-host", ["underwright", "kraftina"]);

  // --- positive: mirror task reaches a source-workspace node ---------------
  const t1 = await mirrorTask("uw-mirror:kraftina:task-40a0ec8c");
  const leased = await store.pollNodeJob(srcNode.token, srcNode.session_id, 0);
  check("positive: uw-mirror:kraftina leased to a kraftina-approved node",
    leased.task_id === t1.id && leased.node_spec?.workspace_id === "kraftina" && leased.node_spec?.payload?.workspace_id === "kraftina",
    JSON.stringify(leased.node_spec?.workspace_id));
  await finish(srcNode, leased);   // release the held job for the next case

  // --- positive: mirror_workspaces override --------------------------------
  writePolicy({ mirror_workspaces: { ghostboard: "kraftina" } });
  const t2 = await mirrorTask("uw-mirror:ghostboard:task-override");
  const leased2 = await store.pollNodeJob(srcNode.token, srcNode.session_id, 0);
  check("positive: dispatch.mirror_workspaces maps an unmapped source",
    leased2.task_id === t2.id && leased2.node_spec?.workspace_id === "kraftina",
    JSON.stringify(leased2.node_spec?.workspace_id));
  await finish(srcNode, leased2);
  writePolicy();                   // back to no overrides

  // --- negative: never leased into an underwright worktree -----------------
  const t3 = await mirrorTask("uw-mirror:kraftina:task-61376e92");
  const uwOnly = await node("uw-only-host", ["underwright"]);
  let skipOk = true;
  for (let i = 0; i < 3; i++) {
    const res = await store.pollNodeJob(uwOnly.token, uwOnly.session_id, 0);
    if (!res.empty || res.match?.skipped?.no_workspace !== 1) skipOk = false;
  }
  check("negative: underwright-only node skips uw-mirror:kraftina every sweep (never leased into an underwright worktree)",
    skipOk && jobCount(t3.id) === 0, `jobs=${jobCount(t3.id)}`);

  // --- negative: unmapped source stays queued, one skip per sweep ----------
  const t4 = await mirrorTask("uw-mirror:ghostboard:task-4b3e6166");
  const eventsBefore = eventCount();
  let unroutedOk = true;
  for (let i = 0; i < 3; i++) {
    const res = await store.pollNodeJob(uwOnly.token, uwOnly.session_id, 0);
    if (!res.empty || res.match?.skipped?.mirror_unrouted !== 1) unroutedOk = false;
  }
  check("negative: unmapped source emits exactly one mirror_unrouted skip per sweep, no jobs, no audit writes",
    unroutedOk && jobCount(t4.id) === 0 && eventCount() === eventsBefore,
    `jobs=${jobCount(t4.id)} newEvents=${eventCount() - eventsBefore}`);
  const status = store.db.prepare("SELECT status FROM tasks WHERE id=?").get(t4.id).status;
  check("negative: unrouted mirror task stays open (queued)", status === "open", status);
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? "SOME FAILED" : "ALL PASS");
process.exit(failed ? 1 : 0);
