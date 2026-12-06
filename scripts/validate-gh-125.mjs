#!/usr/bin/env node
// gh-125 post-deploy validation: blocked tasks return to open once their
// blockers finish (unless an escalation is unresolved), unblock_task MCP
// tool, and the sweeper safety net. Run from a checkout of the deployed
// build after `npm run build`:
//
//   node scripts/validate-gh-125.mjs                 # scratch SQLite store
//   DATABASE_URL=postgres://scratch node scripts/validate-gh-125.mjs --pg
//
// Requirements: Node 18+, built dist/. Fixtures: the script creates its own
// scratch store and a temp watch.unblock policy and deletes the temp dir when
// done. It never touches the deployed board: the cases create and close
// tasks, which would pollute a shared store. With --pg, point DATABASE_URL at
// a throwaway database, never production.
//
// Each case prints PASS/FAIL; exit code is non-zero on any FAIL.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, createServer } from "../dist/server.js";

const dir = mkdtempSync(join(tmpdir(), "uw-validate-gh125-"));
const policyOn = join(dir, "policy-on.json");
const policyOff = join(dir, "policy-off.json");
writeFileSync(policyOn, JSON.stringify({ dod: {}, enforcement: "observe",
  watch: { unblock: { enabled: true, rules: [{ dep_satisfied: true, action: "reopen" }] } } }));
writeFileSync(policyOff, JSON.stringify({ dod: {}, enforcement: "observe" }));
process.env.UNDERWRIGHT_POLICY = policyOn;

let failed = 0;
const report = (ok, name, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const usePg = process.argv.includes("--pg");
if (usePg && !process.env.DATABASE_URL) { console.log("FAIL --pg needs DATABASE_URL (a scratch database)"); process.exit(1); }
// openStore prefers DATABASE_URL; drop an inherited one so the default mode
// can never write fixtures into a deployed Postgres store.
if (!usePg) delete process.env.DATABASE_URL;
const store = await openStore(join(dir, "scratch.db"));
const run = `v${Date.now().toString(36)}`;
const status = async id => (await store.getTask(id))?.status;
const finish = async id => {
  await store.reportEvidence({ task_id: id, agent_id: "validator", kind: "test_run", exit_code: 0, ac_ids: ["ac"] });
  return store.completeTask(id, "validator");
};

try {
  // 1. Positive: completing the last blocker reopens a DB-blocked dependent.
  const a = await store.createTask({ id: `${run}-a`, title: "blocker" });
  const dep = await store.createTask({ id: `${run}-dep`, title: "dependent", blocked_by: [a.id] });
  await store.setTaskStatus(dep.id, "blocked", "validator");
  await finish(a.id);
  report(await status(dep.id) === "open", "positive: completing the blocker reopens a status=blocked dependent", `status=${await status(dep.id)}`);

  // 2. Negative: an unresolved blocked-artifact escalation holds the block.
  const b = await store.createTask({ id: `${run}-b`, title: "blocker" });
  const esc = await store.createTask({ id: `${run}-esc`, title: "escalated", blocked_by: [b.id] });
  const art = await store.postArtifact({ task_id: esc.id, agent_id: "validator", kind: "blocked", content: "no harness available; needs a human" });
  await store.setTaskStatus(esc.id, "blocked", "validator");
  await finish(b.id);
  report(await status(esc.id) === "blocked", "negative: unresolved escalation keeps the dependent blocked", `status=${await status(esc.id)}`);

  // 3. Negative: unblock_task refuses the escalation without force, and unfinished blockers always.
  const refused = await store.unblockTask(esc.id, "validator");
  report(/unresolved blocked artifact/.test(refused?.error ?? ""), "negative: unblockTask without force is refused for an escalation", refused?.error ?? JSON.stringify(refused));
  const c = await store.createTask({ id: `${run}-c`, title: "open blocker" });
  const waiting = await store.createTask({ id: `${run}-wait`, title: "waiting", blocked_by: [c.id] });
  await store.setTaskStatus(waiting.id, "blocked", "validator");
  const unfinished = await store.unblockTask(waiting.id, "validator", true);
  report(/unfinished blockers/.test(unfinished?.error ?? "") && await status(waiting.id) === "blocked",
    "negative: unblockTask refuses (even with force) while blockers are unfinished", unfinished?.error ?? JSON.stringify(unfinished));

  // 4. Positive: force resolves the escalation and reopens.
  const forced = await store.unblockTask(esc.id, "validator", true);
  report(forced?.status === "open" && forced?.resolved_escalation === art.id && await status(esc.id) === "open",
    "positive: unblockTask force resolves the escalation and reopens", JSON.stringify(forced));

  // 5. Positive/negative: sweeper reopens tasks whose blockers closed while reopening was off.
  process.env.UNDERWRIGHT_POLICY = policyOff;
  const d = await store.createTask({ id: `${run}-d`, title: "blocker" });
  const late = await store.createTask({ id: `${run}-late`, title: "late", blocked_by: [d.id] });
  await store.setTaskStatus(late.id, "blocked", "validator");
  await store.setTaskStatus(d.id, "done", "github-sync");
  const offSweep = await store.sweepBlockedDependents("validator");
  report(await status(late.id) === "blocked" && !offSweep.reopened.includes(late.id), "negative: sweep is a no-op without watch.unblock dep_satisfied policy");
  process.env.UNDERWRIGHT_POLICY = policyOn;
  const onSweep = await store.sweepBlockedDependents("validator");
  report(onSweep.reopened.includes(late.id) && await status(late.id) === "open", "positive: sweep reopens a blocked task whose dependencies all closed", JSON.stringify(onSweep));
  report(await status(waiting.id) === "blocked" && !onSweep.reopened.includes(waiting.id), "negative: sweep leaves a task with an unfinished blocker blocked");

  // 6. Positive: the MCP surface exposes unblock_task.
  const tools = Object.keys(createServer(store).server._registeredTools ?? {});
  report(tools.includes("unblock_task"), "positive: MCP server registers unblock_task", tools.includes("unblock_task") ? "" : `tools: ${tools.join(",")}`);
} catch (error) {
  report(false, "validator crashed", error?.stack ?? String(error));
} finally {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} case(s) FAILED` : "\nall gh-125 cases PASS");
process.exit(failed ? 1 : 0);
