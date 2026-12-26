#!/usr/bin/env node
/** gh-754 validation: /board velocity panel.
 *
 *  Positive: a temp SqliteStore seeded with synthetic completions across
 *    several weeks and actors (agent + sync/system lanes, an unestimated task,
 *    a reopen→done cycle, an out-of-window completion). GET /board through
 *    handleDashboardRequest; assert the panel renders and every number equals
 *    (a) hand-computed expected values and (b) an independent oracle — the
 *    pre-gh-754 scripts/velocity-report.mjs algorithm copied verbatim — run on
 *    the same rows. Also asserts formatVelocityReport (what the script prints)
 *    matches the oracle's text line for line.
 *  Negative: an empty store and an only-unestimated store render the explicit
 *    zero/no-data/unestimated state; a store that cannot answer renders
 *    "velocity unavailable" rather than omitting the section; and the panel
 *    checker itself FAILS on a page with the panel stripped or a number
 *    tampered (so this script cannot pass vacuously).
 *  Mobile: panel tables carry data-label cells and MOBILE_CSS is present.
 *
 *  Hermetic: temp files only, removed on exit. No live board. Fixture rows are
 *  backdated through a separate better-sqlite3 handle on the temp file.
 *  Run: npm run build && node scripts/validate-velocity-dashboard.mjs */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const { SqliteStore } = await import("../dist/store.js");
const { handleDashboardRequest, MOBILE_CSS } = await import("../dist/dashboard.js");
const { computeVelocity, formatVelocityReport } = await import("../dist/velocity.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures += 1;
};
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uw-velocity-")); dirs.push(d); return d; };
process.on("exit", () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const DAY = 86400000;
const iso = ms => new Date(ms).toISOString();

/** Fixture: tasks via Store.createTask, then backdate rows + add status events. */
function seed(spec) {
  const path = join(tmp(), "store.db");
  const store = new SqliteStore(path);
  const now = Date.now();
  const ids = {};
  for (const t of spec.tasks) {
    const created = store.createTask({ title: t.key, type: "feature", created_by: "fixture" });
    ids[t.key] = created.id;
  }
  const db = new Database(path);
  for (const t of spec.tasks) {
    db.prepare("UPDATE tasks SET estimate=?, status=?, created_at=? WHERE id=?")
      .run(t.estimate ?? "", t.status ?? "done", iso(now - t.createdDaysAgo * DAY), ids[t.key]);
    for (const d of t.done ?? []) {
      db.prepare("INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES ('task',?,?,?,?,?)")
        .run(ids[t.key], "status:done", d.actor, "{}", iso(now - d.daysAgo * DAY));
    }
  }
  db.close();
  return { store, path, ids };
}

/** Pre-gh-754 velocity-report.mjs computation, verbatim modulo I/O. */
function oracle(transitions, tasks, WEEKS) {
  const out = [];
  const POINTS = { S: 2, M: 5, L: 8 };
  const meta = new Map(tasks.map(t => [t.id, t]));
  const SYSTEM_ACTOR = /^(github-sync|github-reconcile(-.*)?|uw-watch|uw-groom|system|watch)$/i;
  const weekKey = iso => { const d = new Date(iso); d.setUTCHours(0,0,0,0); const day = (d.getUTCDay()+6)%7; d.setUTCDate(d.getUTCDate()-day); return d.toISOString().slice(0,10); };
  const weeks = new Map();
  const cycleDays = [];
  for (const ev of transitions) {
    if (ev.action !== "status:done") continue;
    const wk = weekKey(ev.created_at);
    const w = weeks.get(wk) ?? { done: 0, points: 0, agentDone: 0, agentPoints: 0, byAgent: {} };
    const m = meta.get(ev.id);
    const pts = POINTS[m?.estimate] ?? 1;
    const a = ev.actor ?? "unknown";
    w.done++; w.points += pts;
    if (!SYSTEM_ACTOR.test(a)) { w.agentDone++; w.agentPoints += pts; }
    w.byAgent[a] = (w.byAgent[a] ?? 0) + 1;
    weeks.set(wk, w);
  }
  const firstDone = new Map();
  for (const ev of transitions) if (ev.action === "status:done" && !firstDone.has(ev.id)) firstDone.set(ev.id, ev.created_at);
  for (const [id, doneAt] of firstDone) {
    const m = meta.get(id);
    if (m?.created_at) cycleDays.push((Date.parse(doneAt) - Date.parse(m.created_at)) / 86400000);
  }
  cycleDays.sort((a, b) => a - b);
  const p = (arr, q) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * q))] : 0;
  const sorted = [...weeks.keys()].sort();
  out.push(`# underwright velocity — last ${WEEKS}w (${sorted.length} active weeks)\n`);
  out.push("week        done  pts  | agent-done  agent-pts | top agents (done count)");
  for (const wk of sorted) {
    const w = weeks.get(wk);
    const top = Object.entries(w.byAgent).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([a, n]) => `${a}:${n}`).join(" ");
    out.push(`${wk}  ${String(w.done).padStart(4)}  ${String(w.points).padStart(4)}  | ${String(w.agentDone).padStart(10)}  ${String(w.agentPoints).padStart(9)} | ${top}`);
  }
  const recent = sorted.slice(-4);
  const avgPts = recent.length ? (recent.reduce((a, wk) => a + weeks.get(wk).points, 0) / recent.length).toFixed(1) : "0";
  const avgAgent = recent.length ? (recent.reduce((a, wk) => a + weeks.get(wk).agentPoints, 0) / recent.length).toFixed(1) : "0";
  out.push(`\nrolling avg (last ${recent.length} active wks): ${avgPts} pts/wk total, ${avgAgent} pts/wk agent-executed`);
  out.push(`cycle time days: p50=${p(cycleDays, .5).toFixed(1)} p90=${p(cycleDays, .9).toFixed(1)} (n=${cycleDays.length})`);
  return { lines: out.join("\n").split("\n"), weeks, sorted, avgPts, avgAgent, p50: p(cycleDays, .5), p90: p(cycleDays, .9), n: cycleDays.length };
}

async function board(store, query = "") {
  const res = await handleDashboardRequest(store, "GET", new URL(`http://x/board${query}`), new URLSearchParams(), undefined, undefined);
  return res.html ?? "";
}

const panelOf = html => { const m = html.match(/<section id="velocity"[\s\S]*?<\/section>/); return m ? m[0] : null; };
const tileValue = (panel, key) => panel?.match(new RegExp(`data-velocity="${key}"><div class="pane-count">([^<]*)<`))?.[1];

/** Returns a list of mismatches (empty = panel present and numerically right). */
function panelProblems(html, exp) {
  const panel = panelOf(html);
  if (!panel) return ["velocity panel absent"];
  const probs = [];
  if (exp.state && !panel.includes(`data-velocity-state="${exp.state}"`)) probs.push(`state != ${exp.state}`);
  for (const [k, v] of Object.entries(exp.tiles ?? {})) {
    const got = tileValue(panel, k);
    if (got !== v) probs.push(`tile ${k}: got ${got} want ${v}`);
  }
  for (const s of exp.contains ?? []) if (!panel.includes(s)) probs.push(`missing text: ${s}`);
  return probs;
}

// ---------------------------------------------------------------- positive
{
  const { store } = seed({ tasks: [
    { key: "t1", estimate: "S", createdDaysAgo: 30.5, done: [{ actor: "claude@a", daysAgo: 28.5 }] },   // cycle 2, agent, 2pt
    { key: "t2", estimate: "M", createdDaysAgo: 30.5, done: [{ actor: "codex@b", daysAgo: 20.5 }] },    // cycle 10, agent, 5pt
    { key: "t3", estimate: "L", createdDaysAgo: 10.5, done: [{ actor: "github-sync", daysAgo: 9.5 }] }, // cycle 1, system, 8pt
    { key: "t4", estimate: null, createdDaysAgo: 5.5, done: [{ actor: "claude@a", daysAgo: 1.5 }] },    // cycle 4, agent, unestimated 1pt
    { key: "t5", estimate: "M", createdDaysAgo: 100, done: [{ actor: "claude@a", daysAgo: 90 }] },      // outside 12w window
    { key: "t6", estimate: "S", status: "open", createdDaysAgo: 3 },                                     // unfinished
    { key: "t7", estimate: "S", createdDaysAgo: 20.5, done: [{ actor: "uw-watch", daysAgo: 14.5 }, { actor: "claude@a", daysAgo: 2.5 }] }, // cycle 6 (first done), system then agent
  ] });
  const html = await board(store);
  const panel = panelOf(html);
  check("positive: /board renders the velocity panel", !!panel);

  // Hand-computed: in-window completions t1,t2,t3,t4,t7a,t7b.
  const exp = {
    state: "data",
    tiles: {
      completions: "6",
      system_points: "10",       // t3 L=8 + t7a S=2
      cycle: "4.0/10.0",         // samples [1,2,4,6,10] → p50 idx2=4, p90 idx4=10
      unestimated: "1/6",
    },
    contains: [
      "20 pts",                  // 2+5+8+1+2+2
      "4 done · 10 pts in window", // agent lane: t1,t2,t4,t7b
      "2 done in window",        // system lane
      "agent 4.0/10.0",          // agent first-done samples [2,4,10]
      "<strong>1</strong> of 6", // unestimated disclosure
      "<strong>19</strong> estimated-only pts",
      "n=5",
    ],
  };
  const probs = panelProblems(html, exp);
  check("positive: panel numbers match hand-computed values", probs.length === 0, probs.join("; "));

  // Oracle agreement on the same store rows and window.
  const now = Date.now();
  const inputs = store.velocityInputs(new Date(now - 12 * 7 * DAY).toISOString());
  const orc = oracle(inputs.transitions, inputs.tasks, 12);
  const report = computeVelocity(inputs, { weeks: 12, now });
  check("oracle: same active-week set", JSON.stringify(report.weeks.map(w => w.week)) === JSON.stringify(orc.sorted),
    `${report.weeks.map(w => w.week)} vs ${orc.sorted}`);
  const weekMismatch = report.weeks.filter(w => { const o = orc.weeks.get(w.week); return !o || o.done !== w.done || o.points !== w.points || o.agentDone !== w.agentDone || o.agentPoints !== w.agentPoints; });
  check("oracle: per-week done/points/agent lane equal", weekMismatch.length === 0, weekMismatch.map(w => w.week).join(","));
  check("oracle: rolling average equal", report.rolling.points.toFixed(1) === orc.avgPts && report.rolling.agentPoints.toFixed(1) === orc.avgAgent,
    `${report.rolling.points.toFixed(1)}/${report.rolling.agentPoints.toFixed(1)} vs ${orc.avgPts}/${orc.avgAgent}`);
  check("oracle: cycle p50/p90/n equal", report.cycle.p50 === orc.p50 && report.cycle.p90 === orc.p90 && report.cycle.n === orc.n);
  check("oracle: panel rolling tile equals oracle", tileValue(panel, "rolling_points") === orc.avgPts, `${tileValue(panel, "rolling_points")} vs ${orc.avgPts}`);
  const text = formatVelocityReport(report).split("\n");
  const textMismatch = orc.lines.filter((l, i) => text[i] !== l);
  check("oracle: velocity-report text output identical for shared lines", textMismatch.length === 0, textMismatch.slice(0, 2).join(" | "));
  // Each in-window week shows up as a row in the panel table.
  const rowsOk = report.weeks.every(w => panel.includes(`<td data-label="Week">${w.week}</td><td data-label="Done">${w.done}</td><td data-label="Points">${w.points}</td>`));
  check("positive: weekly table rows present with done/points", rowsOk);

  // Window selection: 4 weeks drops t1 (28.5d ago) but keeps the rest.
  const html4 = await board(store, "?velocity_weeks=4");
  const p4 = panelProblems(html4, { tiles: { completions: "5" }, contains: ['data-velocity-weeks="4"', "<strong>4w</strong>"] });
  check("positive: ?velocity_weeks=4 narrows the window", p4.length === 0, p4.join("; "));

  // Repo identity on the panel heading is driven by opts.repos (same as the title).
  const { renderDashboard } = await import("../dist/dashboard.js");
  const multi = renderDashboard({ tasks: [] }, { repos: ["org/a", "org/b"], velocity: report });
  check("positive: panel heading names visible repos", /Velocity <span class="count">org\/a · org\/b<\/span>/.test(panelOf(multi) ?? ""));

  // Mobile: table cells are labelled (card layout) and responsive CSS present.
  check("mobile: velocity table cells carry data-label", /<td data-label="Sync\/system done\/pts">/.test(panel));
  check("mobile: MOBILE_CSS and wrapping panes present", html.includes(MOBILE_CSS) && html.includes(".panes{display:flex;flex-wrap:wrap"));

  // Checker self-test: must fail when panel is absent or numbers are wrong.
  const stripped = html.replace(/<section id="velocity"[\s\S]*?<\/section>/, "");
  check("self-test: checker fails when panel is stripped", panelProblems(stripped, exp).length > 0);
  const tampered = html.replace('data-velocity="completions"><div class="pane-count">6<', 'data-velocity="completions"><div class="pane-count">7<');
  check("self-test: checker fails when a number is wrong", panelProblems(tampered, exp).length > 0);
}

// ---------------------------------------------------------------- negative
{
  const { store } = seed({ tasks: [{ key: "o1", estimate: "S", status: "open", createdDaysAgo: 2 }] });
  const html = await board(store);
  const probs = panelProblems(html, {
    state: "empty",
    tiles: { completions: "0", rolling_points: "0.0", agent_rolling_points: "0.0", system_points: "0", cycle: "0.0/0.0", unestimated: "0/0" },
    contains: ["no completions in the last 12 weeks", "n=0", "<strong>0</strong> of 0", ">none<"],
  });
  check("negative: empty store shows explicit zero/no-data state", probs.length === 0, probs.join("; "));
}
{
  const { store } = seed({ tasks: [
    { key: "u1", estimate: null, createdDaysAgo: 6, done: [{ actor: "claude@a", daysAgo: 3 }] },
    { key: "u2", estimate: null, createdDaysAgo: 6, done: [{ actor: "github-sync", daysAgo: 2 }] },
  ] });
  const html = await board(store);
  const probs = panelProblems(html, {
    state: "data",
    tiles: { completions: "2", unestimated: "2/2" },
    contains: ["2 pts", "<strong>2</strong> of 2", "<strong>0</strong> estimated-only pts", "1-pt placeholder", "100%"],
  });
  check("negative: only-unestimated store discloses 2/2 unestimated, 0 estimated-only pts", probs.length === 0, probs.join("; "));
}
{
  // A store that cannot answer velocity must not silently drop the section.
  const realStore = seed({ tasks: [] }).store;
  const broken = new Proxy(realStore, { get: (t, k) => k === "velocityInputs" ? () => { throw new Error("boom"); } : (typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  const html = await board(broken);
  const panel = panelOf(html);
  check("negative: failing store renders 'velocity unavailable', not absence", !!panel && panel.includes('data-velocity-state="unavailable"') && panel.includes("boom"));
}

console.log(failures ? `\nFAIL: ${failures} check(s) failed` : "\nPASS: all velocity dashboard checks passed");
process.exit(failures ? 1 : 0);
