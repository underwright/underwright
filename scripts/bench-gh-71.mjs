/** gh-71 benchmark: how long does each lease-sweeper step hold the SQLite
 *  write lock on a production-sized board?
 *
 *  Seeds a DB shaped like the minipc board that hit `database is locked`
 *  (31 MB, large events/evidence/artifacts tables, a few hundred in_review
 *  tasks, a stream of dispatcher "your next task" mail), then times every
 *  sweeper step. Each step runs in a BEGIN IMMEDIATE transaction, so its
 *  wall time is the time other connections (stdio MCP servers) wait.
 *
 *  Usage: npm run build && node scripts/bench-gh-71.mjs [scale]
 *  Prints one line per step plus the DB size. Seeding uses a raw
 *  better-sqlite3 connection for speed — fixture setup, not a store path. */
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

export function seedBoard(path, scale = 1) {
  const n = (x) => Math.round(x * scale);
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  // messages.created_at uses the column default format (datetime('now')).
  const sqlTs = (msAgo) => iso(msAgo).replace("T", " ").slice(0, 19);
  const blob = "x".repeat(3000);
  db.transaction(() => {
    const task = db.prepare("INSERT INTO tasks (id,title,description,status,created_at,updated_at) VALUES (?,?,?,?,?,?)");
    const ev = db.prepare("INSERT INTO evidence (id,task_id,agent_id,kind,command,output,ac_ids,created_at) VALUES (?,?,?,?,?,?,?,?)");
    const art = db.prepare("INSERT INTO artifacts (id,task_id,agent_id,kind,title,content,created_at) VALUES (?,?,?,?,?,?,?)");
    const evt = db.prepare("INSERT INTO events (entity_type,entity_id,action,actor,data,created_at) VALUES (?,?,?,?,?,?)");
    const msg = db.prepare("INSERT INTO messages (to_agent,from_agent,task_id,body,created_at) VALUES (?,?,?,?,?)");
    const tasks = n(3000);
    const inReview = n(300);
    const agents = Array.from({ length: 40 }, (_, i) => `agent-${i}@host`);
    for (let i = 0; i < tasks; i++) {
      const id = `t-${i}`;
      const status = i < inReview ? "in_review" : i % 3 === 0 ? "done" : "open";
      task.run(id, `task ${i}`, blob.slice(0, 400), status, iso(86400e3), iso(3600e3));
      // Delivered work: evidence on every in_review task and most done ones.
      if (i < inReview || status === "done") {
        for (let k = 0; k < 2; k++) ev.run(`ev-${i}-${k}`, id, agents[i % 40], "test_run", "npm test", blob, '["a"]', iso(7200e3));
      }
      for (let k = 0; k < 2; k++) art.run(`art-${i}-${k}`, id, agents[i % 40], k ? "note" : "spec", "t", blob, iso(9000e3));
    }
    for (let i = 0; i < n(150000); i++) {
      const a = agents[i % 40];
      const action = ["claimed", "progress", "artifact", "evidence", "completed", "updated"][i % 6];
      evt.run("task", `t-${i % tasks}`, action, a, "{}", iso((i % 2000) * 60e3));
    }
    for (let i = 0; i < n(20000); i++) {
      const mine = i % 4 === 0;
      msg.run(agents[i % 40], mine ? "dispatcher" : agents[(i + 1) % 40], `t-${i % tasks}`,
        mine ? `your next task: t-${i % tasks}` : "hello", sqlTs(3 * 3600e3));
    }
  })();
  db.close();
}

export async function benchSweeps(path, policyPath) {
  process.env.UNDERWRIGHT_POLICY = policyPath;
  const { SqliteStore } = await import("../dist/store.js");
  const store = new SqliteStore(path);
  const steps = [
    ["sweepExpiredClaims", () => store.sweepExpiredClaims()],
    ["sweepIdleDispatches", () => store.sweepIdleDispatches()],
    ["sweepExpiredNodeJobs", () => store.sweepExpiredNodeJobs()],
    ["sweepClosedTaskJobs", () => store.sweepClosedTaskJobs()],
    ["reconcileInReview", () => store.reconcileInReview("sweeper")],
    ["completeTask x5 (in_review)", () => { for (let i = 0; i < 5; i++) store.completeTask(`t-${i}`, "sweeper", true); }],
  ];
  const out = {};
  // Two passes: first is the cold one-time catch-up, second is the steady
  // state tick every minute.
  for (const pass of ["first", "steady"]) {
    for (const [name, fn] of steps) {
      const t0 = performance.now();
      fn();
      out[`${pass}:${name}`] = Math.round(performance.now() - t0);
    }
  }
  store.close();
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const scale = Number(process.argv[2] ?? 1);
  const dir = mkdtempSync(join(tmpdir(), "uw-gh71-bench-"));
  const db = join(dir, "board.db");
  const policy = join(dir, "policy.json");
  writeFileSync(policy, JSON.stringify({ dispatcher: { enabled: true, idle_minutes: 30, max_tasks_per_agent: 0 } }));
  try {
    process.env.UNDERWRIGHT_POLICY = policy;
    const { SqliteStore } = await import("../dist/store.js");
    new SqliteStore(db).close(); // create schema
    seedBoard(db, scale);
    console.log(`db size: ${(statSync(db).size / 1e6).toFixed(1)} MB (scale ${scale})`);
    const res = await benchSweeps(db, policy);
    for (const [k, v] of Object.entries(res)) console.log(`${k.padEnd(32)} ${String(v).padStart(7)} ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
