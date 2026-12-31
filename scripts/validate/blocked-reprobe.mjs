#!/usr/bin/env node
/** gh-796: blocked-flow impediments.
 *
 *  Check 4 is the acceptance gate: over a 7d window, unblocked + reopened
 *  events are at least 25% of blocked inflow once transient auto-blocks can
 *  leave on their own. The population is a fresh store (the live board's
 *  historical 471:18 ratio is the bug this sweep fixes; #645 owns that stock).
 *
 *  Checks:
 *    1. A task auto-blocked by timeout reopens with no human touch after the
 *       dispatch budget exceeds the ceiling that killed it. The event trail
 *       records status:open, reopened, actor transient-reprobe.
 *    2. On that same sweep, a needs-human blocked artifact does not reopen.
 *    3. Inside the backoff window a timeout auto-block stays parked and
 *       writes no reprobe event.
 *    4. unblocked + reopened >= 25% of blocked inflow over 7d.
 *    5. The digest names blocked stock by age and class. After the sweep the
 *       weekly line reports the transient class empty, and the next sweep
 *       reopens nothing.
 *
 *  Run: npm run build && node scripts/validate/velocity-impediments.mjs
 *  Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const root = fileURLToPath(new URL("../../", import.meta.url));
for (const f of ["store.js", "blocked-reprobe.js", "digest.js"]) {
  if (!existsSync(join(root, "dist", f))) {
    console.log(`INCONCLUSIVE: dist/${f} missing — run \`npm run build\` first`);
    process.exit(2);
  }
}

const dir = mkdtempSync(join(tmpdir(), "uw-impediments-"));
const policyPath = join(dir, "policy.json");
writeFileSync(policyPath, JSON.stringify({
  dod: {},
  enforcement: "observe",
  dispatch: { timeouts: { S: 1800, M: 3600, L: 7200, XL: 14400 } },
}));
process.env.UNDERWRIGHT_POLICY = policyPath;

const { SqliteStore } = await import(pathToFileURL(join(root, "dist", "store.js")).href);

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

function dataOf(event) {
  if (!event) return {};
  return typeof event.data === "string" ? JSON.parse(event.data) : (event.data ?? {});
}

function insertTimeouts(dbPath, taskId) {
  const db = new Database(dbPath);
  const dedupe = `dispatch:${taskId}`;
  for (let i = 1; i <= 3; i++) {
    db.prepare(`INSERT INTO jobs (id,task_id,agent_id,type,command,dedupe_key,status,outcome_reason,finished_at,result_metadata)
      VALUES (?,?,?,'node','',?,'failed',?,?,?)`).run(
      `${taskId}-j${i}`, taskId, "grok@dell", dedupe, "timeout", `2026-12-13T0${i}:00:00.000Z`, '{"timeout_ms":600000}',
    );
  }
  db.close();
}

async function autoBlockTimeout(store, dbPath, title) {
  const t = await store.createTask({ title, estimate: "M" });
  insertTimeouts(dbPath, t.id);
  await store.dispatchFailStreakCeiling(
    { task_id: t.id, agent_id: "grok@dell", dedupe_key: `dispatch:${t.id}` },
    "validate", `${t.id}-j3`, "timeout");
  return t;
}

function flowOf(events) {
  let blocked = 0, unblocked = 0, reopened = 0;
  for (const e of events) {
    if (e.entity_type !== "task") continue;
    const data = dataOf(e);
    if (e.action === "blocked") blocked++;
    else if (e.action === "unblocked") unblocked++;
    else if (e.action === "status:open" && data.reopened) reopened++;
  }
  return { blocked, unblocked, reopened, ratio: blocked > 0 ? (unblocked + reopened) / blocked : null };
}

try {
  const behaviorDb = join(dir, "behavior.db");
  const behavior = new SqliteStore(behaviorDb);
  const early = await autoBlockTimeout(behavior, behaviorDb, "inside backoff");
  const tooSoon = await behavior.sweepTransientBlocks(Date.now() + 60_000);
  const earlyStillBlocked = (await behavior.getTask(early.id)).status === "blocked"
    && !tooSoon.reopened.some(r => r.task_id === early.id)
    && !tooSoon.held.some(r => r.task_id === early.id);
  const earlyProbes = behavior.auditLog(100).filter(e => e.entity_id === early.id && e.action === "transient_reprobe");
  check("check 3: timeout auto-block stays parked inside the backoff window", earlyStillBlocked && earlyProbes.length === 0,
    `status=${(await behavior.getTask(early.id)).status} probes=${earlyProbes.length}`);

  const timeout = await autoBlockTimeout(behavior, behaviorDb, "timeout clears");
  const human = await behavior.createTask({ title: "needs a person" });
  const blockedStatus = await behavior.setTaskStatus(human.id, "blocked", "agent");
  await behavior.postArtifact({
    task_id: human.id, agent_id: "agent", kind: "blocked", title: "needs-human",
    content: "needs-human: the spec contradicts itself",
  });
  const swept = await behavior.sweepTransientBlocks(Date.now() + 20 * 60_000);
  const timeoutTask = await behavior.getTask(timeout.id);
  const humanTask = await behavior.getTask(human.id);
  const openEvent = behavior.auditLog(400).find(e => e.entity_id === timeout.id && e.action === "status:open");
  const openData = dataOf(openEvent);
  const trailOk = !!openEvent
    && openEvent.actor === "transient-reprobe"
    && openData.reopened === true
    && openData.from === "blocked"
    && String(openData.reason).includes("transient timeout cleared")
    && String(openData.reason).includes("exceeds the 600s ceiling");
  check("check 1: timeout auto-block reopens after the ceiling clears, with an audit trail",
    timeoutTask.status === "open" && swept.reopened.some(r => r.task_id === timeout.id) && trailOk,
    `status=${timeoutTask.status} actor=${openEvent?.actor ?? "none"} reason=${JSON.stringify(openData.reason ?? null)}`);
  const humanReopened = behavior.auditLog(400).some(e => e.entity_id === human.id && e.action === "status:open");
  check("check 2: needs-human artifact does not auto-reopen on the same sweep",
    !blockedStatus.error && humanTask.status === "blocked" && !swept.reopened.some(r => r.task_id === human.id) && !humanReopened,
    `status=${humanTask.status} reopened=${swept.reopened.map(r => r.task_id).join(",") || "none"}`);
  behavior.close();

  const flowDb = join(dir, "flow.db");
  const flow = new SqliteStore(flowDb);
  const timeouts = [];
  for (let i = 0; i < 4; i++) timeouts.push(await autoBlockTimeout(flow, flowDb, `timeout cohort ${i}`));
  for (let i = 0; i < 4; i++) {
    const t = await flow.createTask({ title: `human cohort ${i}` });
    await flow.setTaskStatus(t.id, "blocked", "agent");
    await flow.postArtifact({ task_id: t.id, agent_id: "agent", kind: "blocked", content: "needs-human: stay parked" });
  }
  const before = await flow.digest({ since: "7d" });
  const namedBefore = before.blocked_stock.oldest_transient?.cause === "timeout"
    && before.summary.includes("Weekly: oldest transient class is timeout")
    && before.summary.includes("Blocked stock by age:")
    && before.summary.includes("Blocked stock by class:");
  const sweptFlow = await flow.sweepTransientBlocks(Date.now() + 20 * 60_000);
  const after = await flow.digest({ since: "7d" });
  const counted = flowOf(after.events);
  const ratioOk = counted.blocked > 0 && counted.ratio != null && counted.ratio >= 0.25
    && counted.reopened === 4 && counted.blocked === 8;
  check("check 4: unblocked+reopened >= 25% of blocked inflow over 7d", ratioOk,
    `blocked=${counted.blocked} unblocked=${counted.unblocked} reopened=${counted.reopened} ratio=${counted.ratio == null ? "n/a" : counted.ratio.toFixed(2)} window=${after.since}`);
  const timeoutsOpen = (await Promise.all(timeouts.map(t => flow.getTask(t.id)))).every(t => t.status === "open");
  const again = await flow.sweepTransientBlocks(Date.now() + 20 * 60_000 + 60_000);
  const stayed = again.reopened.length === 0 && after.summary.includes("Weekly: transient auto-block stock is empty.");
  check("check 5: digest names blocked stock by age and class; transient stock stays empty after the sweep",
    namedBefore && timeoutsOpen && stayed && sweptFlow.reopened.length === 4,
    `namedBefore=${namedBefore} reopenNow=${sweptFlow.reopened.length} reopenNext=${again.reopened.length}`);
  console.log("--- digest after sweep ---");
  console.log(after.summary);
  console.log("--- check 1 event ---");
  console.log(JSON.stringify({ actor: openEvent?.actor, action: openEvent?.action, data: openData }));
  flow.close();
} catch (error) {
  console.log(`FAIL  runner threw — ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  failures++;
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.log(`FAIL  ${failures} check(s)`);
  process.exit(1);
}
console.log("PASS  velocity-impediments");
process.exit(0);
