#!/usr/bin/env node
// gh-282 post-deploy validation: the sweeper must never complete a task, and
// the completion gate refuses while a blocked signal is the freshest state.
//
// Positive legs:
//   1. complete_task succeeds for a normally delivered task (gate open)
//   2. a blocked ledger entry followed by fresh evidence re-opens the gate
// Negative legs:
//   3. the sweeper leaves an evidence-satisfied in_review task untouched
//      (previously it fired `completed` — the gh-5018 regression)
//   4. a blocked ledger entry newer than latest evidence refuses completion
//   5. a blocked artifact newer than latest evidence refuses completion
//   6. no 'completed' event is ever emitted by a sweep tick
//
// Usage: node scripts/validate-gh-282.mjs   (scratch DB)

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? ` — ${detail}` : ""}`);
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh282-"));
const { SqliteStore } = await import("../dist/store.js");
const { startLeaseSweeper } = await import("../dist/sweeper.js");
const store = new SqliteStore(join(dir, "store.db"));
const raw = (id) => store.db.prepare("SELECT status FROM tasks WHERE id=?").get(id).status;

const delivered = () => {
  const t = store.createTask({ title: "epic", ac_ids: ["a"] });
  store.reportEvidence({ task_id: t.id, agent_id: "agent", kind: "test_run", ac_ids: ["a"], output: "ok" });
  store.db.prepare("UPDATE tasks SET status='in_review' WHERE id=?").run(t.id);
  return t.id;
};

// 1: positive — normal delivered task completes
const ok = delivered();
check("positive: delivered task completes via complete_task",
  store.completeTask(ok, "closer").completed === ok, raw(ok));

// 2: positive — blocked then re-delivered completes
const re = delivered();
store.recordProgress({ task_id: re, agent_id: "agent", status: "blocked", summary: "pause" });
store.reportEvidence({ task_id: re, agent_id: "agent", kind: "test_run", ac_ids: ["a"], output: "re-delivered" });
check("positive: fresh evidence after a block re-opens the gate",
  store.completeTask(re, "closer").completed === re, raw(re));

// 3+6: negative — sweeper never completes
const swept = delivered();
const stop = startLeaseSweeper(store, 60_000, () => {});
await stop();
check("negative: sweeper leaves evidence-satisfied in_review task open", raw(swept) === "in_review", raw(swept));
const completedEvents = store.db.prepare("SELECT COUNT(*) n FROM events WHERE action='completed' AND actor='sweeper'").get().n;
check("negative: sweep emits no 'completed' events", completedEvents === 0, String(completedEvents));

// 4: negative — blocked ledger newer than evidence
const bl = delivered();
store.recordProgress({ task_id: bl, agent_id: "agent", status: "blocked", summary: "dispatch paused" });
check("negative: blocked ledger entry refuses completion",
  /blocked/.test(store.completeTask(bl, "closer").error ?? ""), raw(bl));

// 5: negative — blocked artifact newer than evidence
const ba = delivered();
store.db.prepare("UPDATE evidence SET created_at='2026-01-01T00:00:00.000Z' WHERE task_id=?").run(ba);
store.postArtifact({ task_id: ba, agent_id: "agent", kind: "blocked", content: "stuck" });
check("negative: blocked artifact refuses completion",
  /blocked/.test(store.completeTask(ba, "closer").error ?? ""), raw(ba));

store.close();
rmSync(dir, { recursive: true, force: true });
console.log(results.every(Boolean) ? "ALL PASS" : "FAILURES PRESENT");
process.exit(results.every(Boolean) ? 0 : 1);
