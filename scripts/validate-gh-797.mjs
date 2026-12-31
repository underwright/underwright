#!/usr/bin/env node
// gh-797 acceptance probe.
//
// Scratch (always): seed a 24h window that is ~96% heartbeat/capabilities,
// prove digest --since 24h stays on the signal rows, prune through the store,
// then re-run check 5's predicate (heartbeat+capabilities < 50%). Also enrolls
// a node and checks liveness still moves while no new noise row is written.
//
// Production (only when DATABASE_URL is set): read-only check 5, the same
// predicate as scripts/validate/velocity-impediments.mjs. This script does
// not prune a live database; `underwright admin audit-prune` does, after a
// backup. Pass --prune with DATABASE_URL only on a scratch Postgres.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const root = new URL("..", import.meta.url);
const { SqliteStore } = await import(pathToFileURL(join(root.pathname, "dist/store.js")).href);

const NOISE = 100_000;
const SIGNAL = 4_000; // 100000/104000 = 96.15%
const DIGEST_BUDGET_MS = 2_000;

function check(name, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (!ok) failures++;
}
let failures = 0;

function ratio(db, sinceIso) {
  const row = db.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN entity_type='node' AND action IN ('heartbeat','capabilities') THEN 1 ELSE 0 END) AS noise
     FROM events WHERE created_at > ?`,
  ).get(sinceIso);
  const total = Number(row.total ?? 0);
  const noise = Number(row.noise ?? 0);
  const pct = total ? Math.round(100 * noise / total) : 0;
  return { total, noise, pct };
}

const dir = mkdtempSync(join(tmpdir(), "uw-gh-797-"));
const dbPath = join(dir, "board.db");
const sinceIso = new Date(Date.now() - 86400_000).toISOString();
const recent = new Date().toISOString();
const old = new Date(Date.now() - 10 * 86400_000).toISOString();

let store = new SqliteStore(dbPath);
await store.close();

const raw = new Database(dbPath);
const ins = raw.prepare(
  "INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES (?,?,?,?,?,?)",
);
raw.transaction(() => {
  for (let i = 0; i < NOISE; i++) {
    ins.run("node", "n-hist", i % 5 === 0 ? "capabilities" : "heartbeat", "n-hist", "{}", recent);
  }
  for (let i = 0; i < SIGNAL; i++) ins.run("task", `t-${i}`, "claimed", "agent-a", "{}", recent);
  for (let i = 0; i < 20_000; i++) ins.run("node", "n-hist", "heartbeat", "n-hist", "{}", old);
  ins.run("task", "ancient", "created", "someone", "{}", old);
})();
const before = ratio(raw, sinceIso);
check(
  "scratch check 5 starts above 50% (the production failure shape)",
  before.pct >= 50 && before.noise === NOISE,
  `${before.pct}% (${before.noise}/${before.total})`,
);
raw.close();

store = new SqliteStore(dbPath);
const fullT0 = performance.now();
const fullRows = store.nodeQuery("SELECT id FROM events");
const fullMs = Math.round(performance.now() - fullT0);
const digT0 = performance.now();
const digest = await store.digest({ since: "24h" });
const digestMs = Math.round(performance.now() - digT0);
const noiseInDigest = digest.events.filter((e) => e.action === "heartbeat" || e.action === "capabilities").length;
check("digest --since 24h under budget on a 120k-row scratch store", digestMs < DIGEST_BUDGET_MS, `${digestMs}ms (full id scan ${fullMs}ms over ${fullRows.length} rows)`);
check("digest events contain no heartbeat/capabilities", noiseInDigest === 0, `${noiseInDigest} noise rows in ${digest.events.length} events`);
check("digest keeps in-window task claims and drops the ancient event", digest.tasks_claimed.length === SIGNAL && !digest.events.some((e) => e.entity_id === "ancient"), `claimed=${digest.tasks_claimed.length}`);

const pruned = await store.pruneAuditNoise("validate-gh-797", { batch: 5000, maxBatches: 40 });
check("prune drops heartbeat/capabilities and leaves other events", pruned.deleted === NOISE + 20_000 && pruned.done, `deleted=${pruned.deleted} done=${pruned.done}`);

const raw2 = new Database(dbPath, { readonly: true });
const after = ratio(raw2, sinceIso);
raw2.close();
check("heartbeat noise < 50% of audit events (24h)", after.pct < 50, `${after.pct}% (${after.noise}/${after.total})`);
const ancient = store.nodeQuery("SELECT entity_id FROM events WHERE entity_id='ancient'");
const claimedLeft = store.nodeQuery("SELECT COUNT(*) AS n FROM events WHERE action='claimed'");
check("task audit rows survive prune", ancient.length === 1 && Number(claimedLeft[0].n) === SIGNAL, `ancient=${ancient.length} claimed=${claimedLeft[0].n}`);

const secret = randomBytes(32).toString("hex");
const enrolled = await store.createNodeEnrollment({
  version: 1, name: `box-${randomUUID().slice(0, 8)}`, platform: "linux", arch: "x64",
  device_secret_hash: createHash("sha256").update(secret).digest("hex"),
});
const approved = await store.approveNodeEnrollment(
  enrolled.id, enrolled.code, { allowed_task_types: ["launch-agent"], workspace_ids: ["ws"] }, "admin",
);
const { token } = await store.exchangeNodeEnrollment(enrolled.id, secret);
const { session_id } = await store.startNodeSession(token);
const caps = await store.putNodeCapabilities(token, session_id, 1, {
  harnesses: [{ id: "claude", installed: true, auth_status: "ready", quota: { state: "available" } }],
});
const hb = await store.nodeHeartbeat(token, session_id, { capabilities_version: 1, phase: "idle" });
const polled = await store.pollNodeJob(token, session_id, 0);
const fleet = (await store.fleetStatus()).nodes.find((n) => n.id === approved.node_id);
const freshNoise = store.nodeQuery(
  "SELECT action FROM events WHERE entity_id=? AND action IN ('heartbeat','capabilities')",
  [approved.node_id],
);
check("node liveness and poll survive without an audit row",
  !caps.error && !hb.error && polled.empty === true && fleet?.liveness === "online" && fleet?.last_poll_at && freshNoise.length === 0,
  `liveness=${fleet?.liveness} poll=${fleet?.last_poll_at ?? "missing"} noise_rows=${freshNoise.length}`);

const task = await store.createTask({ title: "audit intact", ac_ids: ["a"], estimate: "S", type: "bug" });
await store.claimTask(task.id, "agent-a");
const claim = store.nodeQuery("SELECT action FROM events WHERE entity_type='task' AND entity_id=? AND action='claimed'", [task.id]);
check("task claim still audited", claim.length === 1, `claimed rows=${claim.length}`);

await store.close();
rmSync(dir, { recursive: true, force: true });

if (process.env.DATABASE_URL) {
  const postgres = (await import("postgres")).default;
  const sql = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 15, onnotice: () => {} });
  try {
    const [ev] = await sql`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE entity_type='node' AND action IN ('heartbeat','capabilities'))::int AS noise
      FROM events WHERE created_at > ${new Date(Date.now() - 86400_000)}`;
    const pct = ev.total ? Math.round(100 * ev.noise / ev.total) : 0;
    check("production check 5 heartbeat noise < 50% (24h)", pct < 50, `${pct}% (${ev.noise}/${ev.total})`);
  } finally {
    await sql.end({ timeout: 5 });
  }
} else {
  console.log("SKIP production check 5: DATABASE_URL is not set on this seat");
}

console.log(failures ? `validate-gh-797: ${failures} FAIL` : "validate-gh-797: all PASS");
process.exit(failures ? 1 : 0);
