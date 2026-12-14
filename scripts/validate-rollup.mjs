/** gh-655 validation: IStore.eventRollup (analytics substrate).
 *  Positive: seeded events with known truth → hourly + daily bucketed counts
 *  (completions, points, job outcomes) match, including late-UTC-evening rows
 *  that a session-timezone bucketer would shift to the wrong day.
 *  Negative: an empty window returns zero-filled buckets, not an error; a
 *  garbage window returns { error } instead of throwing.
 *  Runs SQLite always, and PgStore too when DATABASE_URL is set.
 *  Exits non-zero on any failure. Requires `npm run build`. */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

const { SqliteStore } = await import("../dist/store.js");
const { PgStore } = await import("../dist/pstore.js");
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};

const dir = mkdtempSync(join(tmpdir(), "uw-gh655-"));
process.env.UNDERWRIGHT_POLICY = join(dir, "no-policy.json");

async function run(backend) {
  const dbPath = join(dir, `${backend}.db`);
  const store = backend === "sqlite" ? new SqliteStore(dbPath) : await PgStore.connect(process.env.DATABASE_URL);
  const exec = async (sql, params) => {
    if (backend === "sqlite") { const db = new Database(dbPath); try { db.prepare(sql).run(...params); } finally { db.close(); } return; }
    let i = 0;
    await store.sql.unsafe(sql.replace(/\?/g, () => `$${++i}`), params);
  };
  const year = 2100 + Math.floor(Math.random() * 7000);
  const uid = Math.random().toString(36).slice(2, 10);
  const day = `${year}-06-30`, next = `${year}-07-01`;
  const ev = (type, id, action, at) =>
    exec("INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES (?,?,?,'validate','{}',?)", [type, id, action, at]);

  const feat = (await store.createTask({ id: `vf-${uid}`, title: "feature", estimate: "M" })).id;
  const tri = (await store.createTask({ id: `vt-${uid}`, title: "triage", type: "triage" })).id;
  await exec("INSERT INTO jobs (id, task_id, agent_id, type, command) VALUES (?,?,'validate','agent','')", [`vj-${uid}`, feat]);
  // truth: day 1 → 2 completions (feature M=5, triage=1), 1 done, 1 failed, 1 blocked
  //        day 2 → 1 done at 00:05
  await ev("task", feat, "completed", `${day}T09:00:00Z`);
  await ev("task", tri, "status:done", `${day}T23:59:00Z`);
  await ev("job", `vj-${uid}`, "done", `${day}T09:30:00Z`);
  await ev("job", `vj-${uid}`, "failed", `${day}T22:00:00Z`);
  await ev("task", tri, "blocked", `${day}T23:00:00Z`);
  await ev("job", `vj-${uid}`, "done", `${next}T00:05:00Z`);
  await ev("task", feat, "claimed", `${day}T08:00:00Z`); // noise

  const r = await store.eventRollup({ from: day, to: `${year}-07-02` });
  check(`${backend} positive: one call returns hourly + daily series`, !r.error && r.hourly?.length === 48 && r.daily?.length === 2,
    r.error ?? `${r.hourly?.length}h/${r.daily?.length}d`);
  const d0 = r.daily?.[0], d1 = r.daily?.[1];
  check(`${backend} positive: day 1 matches seeded truth`,
    d0?.completions === 2 && d0?.points_closed === 6 && d0?.jobs.done === 1 && d0?.jobs.failed === 1 && d0?.jobs.blocked === 1,
    JSON.stringify(d0 && { c: d0.completions, p: d0.points_closed, j: d0.jobs }));
  check(`${backend} positive: 00:05 UTC lands on day 2, 23:59 UTC stays on day 1`,
    d1?.bucket === `${next}T00:00:00Z` && d1?.jobs.done === 1 && d1?.completions === 0);
  const h23 = r.hourly?.find(p => p.bucket === `${day}T23:00:00Z`);
  check(`${backend} positive: hour 23 has the triage closure + blocked outcome, typed`,
    h23?.completions === 1 && h23?.jobs.blocked === 1 && h23?.by_type?.triage?.completions === 1);

  const empty = await store.eventRollup({ from: `${year + 1}-01-01`, to: `${year + 1}-01-01T06:00:00Z` });
  check(`${backend} negative: empty window returns zeros, not an error`,
    !empty.error && empty.hourly.length === 6 && empty.hourly.every(p => p.completions === 0 && p.jobs.done === 0)
      && empty.totals.completions === 0, empty.error ?? "");
  const bad = await store.eventRollup({ from: "not-a-date" });
  check(`${backend} negative: garbage window → { error }`, typeof bad.error === "string", bad.error);
  await store.close();
}

try {
  await run("sqlite");
  if (process.env.DATABASE_URL) await run("postgres");
  else console.log("SKIP: postgres (DATABASE_URL unset)");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
