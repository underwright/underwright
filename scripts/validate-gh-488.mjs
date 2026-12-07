#!/usr/bin/env node
// gh-488 post-deploy validation: expired seats auto-create remediation tasks.
// Self-contained by default (temp SqliteStore + real recordSeatState path);
// --db PATH runs against a deployed sqlite store instead.
//
//   node scripts/validate-gh-488.mjs            # temp store
//   node scripts/validate-gh-488.mjs --db PATH  # deployed store
//
// Cases: (1) an expired report creates exactly one open seat-auth task with
// the seat identity + remediation hint; (2) repeat reports create no dup
// (negative); (3) a non-expired report auto-closes it with a recovery
// artifact. Prints PASS/FAIL, exits non-zero on failure.
import { rmSync } from "node:fs";

const args = process.argv.slice(2);
const dbArg = args.includes("--db") ? args[args.indexOf("--db") + 1] : null;

const { SqliteStore } = await import("../dist/store.js");
const db = dbArg ?? `/tmp/uw-validate-488-${process.pid}.db`;
if (!dbArg) for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
const store = new SqliteStore(db);

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const seat = { provider: "validate-gh488", account: "acct", seat: "s1", node: "validator" };
const title = `seat-auth: ${seat.provider}/${seat.account}/${seat.seat} @ ${seat.node}`;
const tasks = async () => (await store.listTasks()).filter(t => t.title === title);

try {
  // Case 1 (positive): expired report → exactly one open task, identity + hint.
  await store.recordSeatState({ ...seat, state: "expired", detail: "no credentials" });
  const opened = await tasks();
  check("expired report opens one seat-auth task", opened.length === 1 && opened[0].status === "open",
    `${opened.length} task(s)`);
  const detail = await store.getTask(opened[0]?.id);
  check("task carries identity + remediation hint",
    /validate-gh488:acct:s1:validator/.test(detail?.description ?? "") && /auth|login/i.test(detail?.description ?? ""),
    (detail?.description ?? "").slice(0, 90));

  // Case 2 (negative): repeats while expired → no duplicates.
  await store.recordSeatState({ ...seat, state: "expired" });
  await store.recordSeatState({ ...seat, state: "expired" });
  check("repeat reports create no duplicate", (await tasks()).length === 1);

  // Case 3 (positive): non-expired report auto-closes with a recovery note.
  await store.recordSeatState({ ...seat, state: "available" });
  const closed = await tasks();
  check("recovery auto-closes the task", closed.length === 1 && closed[0].status === "done", closed[0]?.status);
  const artifacts = await store.listArtifacts(closed[0]?.id);
  check("close carries a recovery artifact", JSON.stringify(artifacts).includes("seat recovered"));

  // Case 4: a fresh expiry reopens a new task (manual/auto close does not latch).
  await store.recordSeatState({ ...seat, state: "expired" });
  const after = await tasks();
  check("re-expiry opens a fresh task", after.length === 2 && after.filter(t => t.status !== "done").length === 1,
    `${after.length} task(s)`);
} finally {
  try { store.close?.(); } catch {}
  if (!dbArg) for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
}

const failed = results.filter(r => !r.ok);
console.log(failed.length ? `\n${failed.length} case(s) failed` : "\nAll cases passed");
process.exit(failed.length ? 1 : 0);
