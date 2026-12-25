#!/usr/bin/env node
/** gh-624 validation: scheduled weekly velocity digest with separate lanes.
 *
 *  Positive: velocity-report.mjs prints the weekly table and exits 0.
 *  Positive: task.points_closed is emitted for complete_task and for a sync closure.
 *  Positive: the digest entry in underwright.policy.json fires at its cadence and
 *    posts one artifact on its designated task, with agent and sync points in
 *    separate columns.
 *  Negative: a second tick in the same slot posts nothing.
 *  Negative: a digest aimed at a missing task fails its slot and posts nothing.
 *  Negative: velocity-report.mjs rejects a bad --weeks with a non-zero exit.
 *
 *  Hermetic: scratch SQLite in a temp dir, removed on exit. No live board, no
 *  network. Requires: npm run build. Run: node scripts/validate-gh-624.mjs
 *  Post-deploy on the leader: node scripts/velocity-report.mjs --weeks 4, and
 *  after Monday 09:00 UTC get_task gh-624 lists a "Velocity digest" artifact. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "uw-validate-624-"));
process.env.UNDERWRIGHT_POLICY = join(dir, "absent.json"); // DEFAULT_POLICY: no DoD gate on the fixtures
const { SqliteStore } = await import("../dist/store.js");
const { createScheduler } = await import("../dist/scheduler.js");
const { initTelemetry } = await import("../dist/telemetry.js");
const { weekStart } = await import("../dist/velocity.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${!ok && detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const report = (...args) => spawnSync(process.execPath, [join(root, "scripts/velocity-report.mjs"), ...args], { encoding: "utf8" });

const dbPath = join(dir, "board.db");
const store = new SqliteStore(dbPath);
try {
  const metricsFile = join(dir, "telemetry.jsonl");
  initTelemetry({ backend: "file", file: metricsFile });
  const entry = JSON.parse(readFileSync(join(root, "underwright.policy.json"), "utf8")).schedule
    .find(e => e.action.hook === "velocity-digest");
  check("repo policy schedules velocity-digest", Boolean(entry?.action.task_id));
  const target = entry?.action.task_id ?? "gh-624";

  store.createTask({ id: target, title: "digest target" });
  store.createTask({ id: "by-agent", title: "agent work", estimate: "M" });
  store.createTask({ id: "by-sync", title: "synced closure", estimate: "L" });
  store.claimTask("by-agent", "claude@fixture");
  store.reportEvidence({ task_id: "by-agent", agent_id: "claude@fixture", kind: "test_run", exit_code: 0, output: "ok" });
  await store.completeTask("by-agent", "claude@fixture");
  store.setTaskStatus("by-sync", "done", "github-sync");

  const metrics = readFileSync(metricsFile, "utf8").trim().split("\n").map(l => JSON.parse(l)).filter(m => m.name === "task.points_closed");
  check("task.points_closed emitted for both completion paths",
    JSON.stringify(metrics.map(m => [m.task_id, m.value, m.lane])) === JSON.stringify([["by-agent", 5, "agent"], ["by-sync", 8, "sync"]]),
    JSON.stringify(metrics));

  // Next Monday 09:00 UTC, so the closures above fall in the latest full week.
  const monday = weekStart(Date.now()) + 7 * 86_400_000 + 9 * 3_600_000;
  const run = async (schedule) => {
    const s = createScheduler(store, { policy: { dod: {}, enforcement: "observe", schedule }, now: () => monday, onError: () => {} });
    return s.tick(monday);
  };
  await run([entry]);
  const digests = () => store.listArtifacts(target).filter(a => a.title.startsWith("Velocity digest"));
  check("scheduled digest posted on the designated task", digests().length === 1);
  const content = digests()[0]?.content ?? "";
  check("digest separates agent (5 pts) and sync (8 pts) lanes", /\| 1 \| 5 \| 1 \| 8 \| 13 \|/.test(content), content);
  await run([entry]);
  check("negative: same slot does not post twice", digests().length === 1);

  await run([{ name: "bad-target", cron: entry.cron, action: { ...entry.action, task_id: "missing" } }]);
  const bad = store.lastScheduleFiring("bad-target");
  check("negative: missing target task fails the slot", bad?.status === "failed" && /missing not found/.test(bad.detail), JSON.stringify(bad));

  const ok = report("--db", dbPath, "--weeks", "4");
  check("velocity-report prints the weekly table, exit 0", ok.status === 0 && /\| 1 \| 5 \| 1 \| 8 \| 13 \|/.test(ok.stdout), ok.stderr + ok.stdout);
  const rejected = report("--db", dbPath, "--weeks", "zero");
  check("negative: velocity-report rejects a bad --weeks", rejected.status === 2, `exit ${rejected.status}`);
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `FAIL (${failures})` : "PASS (all)");
process.exit(failures ? 1 : 0);
