/** gh-443 post-deploy validation: mirror tasks never materialize as agent jobs.
 *  Positive: ordinary task dispatches + accepts agent jobs normally.
 *  Negative: mirror task is refused at job creation (audit event) and never
 *  receives a dispatch/next-task assignment.
 *  Exits non-zero on any failure. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { SqliteStore } = await import("../dist/store.js");
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh443-"));
const policyPath = join(dir, "policy.json");
writeFileSync(policyPath, JSON.stringify({
  dod: { default: { evidence: ["test_run"] } },
  enforcement: "observe",
  dispatcher: { enabled: true, max_tasks_per_agent: 0, idle_minutes: 0 },
}));
process.env.UNDERWRIGHT_POLICY = policyPath;

const store = new SqliteStore(join(dir, "store.db"));
const ready = (title, extra = {}) => store.createTask({ title, ac_ids: ["ac"], type: "feature", estimate: "S", severity: "normal", ...extra });

const mirror = await ready("mirror", {
  priority: 0,
  spec_ref: "uw-mirror:kraftina:task-val001",
  description: "Mirror of /home/alan/code/kraftina task task-val001 — work happens on the source board.",
});
const normal = await ready("normal", { priority: 1 });
const done = await ready("done", { priority: 2 });

// negative: job creation for the mirror is refused, with exactly one audit event
const refused = await store.submitJob({
  task_id: mirror.id, agent_id: "uw-watch", type: "agent",
  agent: { executable: "claude", prompt: "x" },
});
check("negative: agent job for mirror task refused at creation", Boolean(refused.error) && /mirror/.test(refused.error), String(refused.error ?? "").slice(0, 80));
const skips = (await store.auditLog(50)).filter(e => e.action === "mirror_route_skip" && e.entity_id === mirror.id);
check("negative: exactly one mirror_route_skip audit event per rejection", skips.length === 1, `count=${skips.length}`);

// negative: completing an unrelated task dispatches the normal task, never the mirror
await store.reportEvidence({ task_id: done.id, agent_id: "agent-A", kind: "test_run", exit_code: 0, ac_ids: ["ac"] });
const result = await store.completeTask(done.id, "agent-A");
check("negative: mirror never wins dispatch despite highest priority", result.dispatched?.task_id === normal.id, `dispatched=${result.dispatched?.task_id}`);
check("negative: mirror stays unclaimed", (await store.getTask(mirror.id)).claim === null);
const mail = await store.inbox("agent-A");
check("negative: no next-task mail for the mirror", !mail.some(m => m.task_id === mirror.id));

// positive: ordinary tasks accept agent jobs and dispatch as before
const accepted = await store.submitJob({
  task_id: normal.id, agent_id: "uw-watch", type: "agent",
  agent: { executable: "claude", prompt: "x" },
});
check("positive: ordinary task accepts agent jobs", accepted.status === "queued" && !accepted.error);
check("positive: ordinary task was dispatched + mailed", mail.some(m => m.task_id === normal.id && m.body.startsWith("your next task:")));

// positive: the legitimate path survives — node jobs CAN be created for the
// mirror (routing to source-workspace nodes is untouched)
// positive: with a source-workspace-capable node enrolled, the mirror task
// DOES route — submit_node_task has no mirror gate by design.
const { createHash, randomBytes } = await import("node:crypto");
const hash = x => createHash("sha256").update(x).digest("hex");
const secret = randomBytes(32).toString("hex");
const enr = await store.createNodeEnrollment({ version: 1, name: "src-node", device_secret_hash: hash(secret), platform: "linux", arch: "x64" });
await store.approveNodeEnrollment(enr.id, enr.code, { allowed_task_types: ["run-script"], workspace_ids: ["kraftina"] }, "admin");
const issued = await store.exchangeNodeEnrollment(enr.id, secret);
const nodeJob = await store.submitNodeTask({
  target_node_id: issued.node_id,
  task_id: mirror.id,
  node_spec: { version: 1, kind: "run-script", workspace_id: "kraftina", payload: { script: "true" } },
  agent_id: "validate",
});
check("positive: mirror task routes to a source-workspace node (submit_node_task unaffected)",
  Boolean(nodeJob?.id ?? nodeJob?.job_id) && !nodeJob.error, JSON.stringify(nodeJob).slice(0, 90));

await store.close();
rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILURES` : "\nALL PASS");
process.exit(failures ? 1 : 0);
