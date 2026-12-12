#!/usr/bin/env node
// Velocity report — story points/tasks closed per ISO week from the events
// audit log, plus cycle time and per-agent breakdown. Read-only.
//
// Run on any host that can reach the DB:
//   node scripts/velocity-report.mjs --db-url "postgres://user:pw@host/db" [--weeks 12]
// On the alandesktop HA leader, build the member-role URL from env:
//   source <(grep -E '^(DATABASE_URL|UNDERWRIGHT_HA_)' ~/.config/underwright/standby-ha.env | sed 's/^/export /')
//   node scripts/velocity-report.mjs   # uses DATABASE_URL + HA domain/instance/password env
//
// Points mapping mirrors issue-derive.ts pointsToEstimate: S<=3, M 4-8, L>8.
// Unestimated tasks count 1 point (they're real work, usually S-sized).
import postgres from "postgres";

const args = process.argv.slice(2);
const get = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : dflt; };
const WEEKS = Number(get("--weeks", 12));
const slug = v => String(v).toLowerCase().replace(/[^a-z0-9_]/g, "_");

let url = get("--db-url") ?? process.env.DATABASE_URL;
const domain = process.env.UNDERWRIGHT_HA_DOMAIN, instance = process.env.UNDERWRIGHT_HA_INSTANCE, rolePw = process.env.UNDERWRIGHT_HA_PASSWORD;
if (!url?.includes("@") || (domain && instance && rolePw && !new URL(url).password)) {
  if (domain && instance && rolePw && url) {
    const u = new URL(url);
    u.username = `uw_cp_${slug(domain)}_${slug(instance)}`;
    u.password = rolePw;
    url = u.toString();
  }
}
if (!url) { console.error("need --db-url or DATABASE_URL (member-role URL, or admin URL + UNDERWRIGHT_HA_DOMAIN/INSTANCE/PASSWORD env)"); process.exit(2); }

const sql = postgres(url, { max: 2 });
const POINTS = { S: 2, M: 5, L: 8 };

// status transitions for tasks — the audit log is the source of truth.
const transitions = await sql`
  SELECT entity_id AS id, action, actor, created_at
  FROM events
  WHERE entity_type='task' AND action LIKE 'status:%'
    AND created_at > now() - make_interval(weeks => ${WEEKS})
  ORDER BY created_at`;
const tasks = await sql`SELECT id, estimate, type, status, created_at, updated_at FROM tasks`;
const meta = new Map(tasks.map(t => [t.id, t]));
// Lanes: system actors (issue sync/reconcile/watch closures) vs agent-executed
// work. The interesting velocity number is the agent lane.
const SYSTEM_ACTOR = /^(github-sync|github-reconcile(-.*)?|uw-watch|uw-groom|system|watch)$/i;

// first status:done transition per task = completion time (done can recur on
// reopen→done cycles; count each completion separately for velocity but track
// first-done for cycle time).
const weekKey = iso => { const d = new Date(iso); d.setUTCHours(0,0,0,0); const day = (d.getUTCDay()+6)%7; d.setUTCDate(d.getUTCDate()-day); return d.toISOString().slice(0,10); };
const weeks = new Map(); // week -> {done, points, agentDone, agentPoints, byAgent}
const cycleDays = [];
const agentCycleDays = [];
const now = Date.now();
for (const ev of transitions) {
  if (ev.action !== "status:done") continue;
  const wk = weekKey(ev.created_at);
  const w = weeks.get(wk) ?? { done: 0, points: 0, agentDone: 0, agentPoints: 0, byAgent: {} };
  const m = meta.get(ev.id);
  const pts = POINTS[m?.estimate] ?? 1;
  const a = ev.actor ?? "unknown";
  w.done++;
  w.points += pts;
  if (!SYSTEM_ACTOR.test(a)) { w.agentDone++; w.agentPoints += pts; }
  w.byAgent[a] = (w.byAgent[a] ?? 0) + 1;
  weeks.set(wk, w);
}
// cycle time: task created → first status:done
const firstDone = new Map();
for (const ev of transitions) if (ev.action === "status:done" && !firstDone.has(ev.id)) firstDone.set(ev.id, ev.created_at);
for (const [id, doneAt] of firstDone) {
  const m = meta.get(id);
  if (m?.created_at) cycleDays.push((Date.parse(doneAt) - Date.parse(m.created_at)) / 86400000);
}
cycleDays.sort((a, b) => a - b);
const p = (arr, q) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * q))] : 0;

const sorted = [...weeks.keys()].sort();
console.log(`# underwright velocity — last ${WEEKS}w (${sorted.length} active weeks)\n`);
console.log("week        done  pts  | agent-done  agent-pts | top agents (done count)");
for (const wk of sorted) {
  const w = weeks.get(wk);
  const top = Object.entries(w.byAgent).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([a, n]) => `${a}:${n}`).join(" ");
  console.log(`${wk}  ${String(w.done).padStart(4)}  ${String(w.points).padStart(4)}  | ${String(w.agentDone).padStart(10)}  ${String(w.agentPoints).padStart(9)} | ${top}`);
}
const recent = sorted.slice(-4);
const avgPts = recent.length ? (recent.reduce((a, wk) => a + weeks.get(wk).points, 0) / recent.length).toFixed(1) : "0";
const avgAgent = recent.length ? (recent.reduce((a, wk) => a + weeks.get(wk).agentPoints, 0) / recent.length).toFixed(1) : "0";
console.log(`\nrolling avg (last ${recent.length} active wks): ${avgPts} pts/wk total, ${avgAgent} pts/wk agent-executed`);
console.log(`cycle time days: p50=${p(cycleDays, .5).toFixed(1)} p90=${p(cycleDays, .9).toFixed(1)} (n=${cycleDays.length})`);

// board composition — where the cycle time lives. Unfinished = current
// status, not "no done event in window" (older completions predate it).
const unfinished = tasks.filter(t => t.status !== "done" && t.status !== "closed");
const byStatus = {};
for (const t of unfinished) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
const estCov = tasks.length ? Math.round(100 * tasks.filter(t => t.estimate).length / tasks.length) : 0;
const ageDays = unfinished.map(t => (now - Date.parse(t.created_at)) / 86400000).sort((a, b) => a - b);
console.log(`\n# board composition (${tasks.length} tasks, ${unfinished.length} unfinished)`);
console.log(`unfinished by status: ${Object.entries(byStatus).map(([s, n]) => `${s}:${n}`).join(" ")}`);
console.log(`unfinished age days: p50=${p(ageDays, .5).toFixed(1)} p90=${p(ageDays, .9).toFixed(1)}`);
console.log(`estimation coverage: ${estCov}% (${tasks.filter(t => t.estimate).length}/${tasks.length})`);
await sql.end();
