// Board dashboard: server-rendered HTML, no dependencies, no client JS required.
// Auto-refreshes with a meta refresh so it works in any browser without assets.
// Responsive: on phones/tablets tables collapse into labelled cards (MOBILE_CSS).
import type { FleetStatus } from "./fleet-status.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { getGithubSyncPolicy, loadPolicy } from "./policy.js";
import { computeVelocity, DEFAULT_VELOCITY_WEEKS, ROLLING_WEEKS, UNESTIMATED_PLACEHOLDER_POINTS, type VelocityReport } from "./velocity.js";

const escapeHtml = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>
  )[ch]);

function eventPayload(event: any): Record<string, unknown> {
  const raw = event?.data;
  if (!raw) return {};
  if (typeof raw === "object") return raw as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Dependency-blocked tasks and escalation artifacts (kind blocked) share one highlight.
 *  gh-603: blocked_artifacts counts every kind='blocked' artifact ever posted — no
 *  resolution flag exists — so it only signals a *current* escalation while the task
 *  is still in an active stage. A done/cancelled/in-review task's artifacts are
 *  history; task status is the escalation-state proxy. */
const ESCALATION_ACTIVE_STATUSES = new Set(["open", "claimed"]);
function isBlockedTask(task: any): boolean {
  return task?.status === "blocked" || (Number(task?.blocked_artifacts) > 0 && ESCALATION_ACTIVE_STATUSES.has(String(task?.status)));
}

function isBlockedEvent(event: any): boolean {
  return event?.action === "blocked" || eventPayload(event).kind === "blocked";
}

export type DashboardData = {
  tasks?: any[];
  locks?: any[];
  jobs?: any[];
  events?: any[];
  job_counts?: Array<{ status: string; n: number }>;
  nodes?: any[];
  providers?: any[];
};

/** Narrow screens (phones, portrait tablets): tables collapse into labelled cards,
 *  tap targets grow, and inputs use 16px text so iOS does not zoom on focus. */
export const MOBILE_CSS = `@media (max-width:720px){
body{padding:12px;font-size:15px}
h1{font-size:18px}
table,thead,tbody,tr,td{display:block;width:100%}
thead{display:none}
table{background:none;border:0}
tr{background:#151922;border:1px solid #232a36;border-radius:8px;margin-bottom:10px;padding:6px 0}
td{border:0;padding:4px 12px;word-break:break-word}
td[data-label]::before{content:attr(data-label);display:block;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#8b95a5}
input,select,textarea,button{font-size:16px;min-height:44px}
form.stack{max-width:none}
nav a{display:inline-block;padding:8px 4px}
}`;

const PWA_META = `<meta name="theme-color" content="#0f1115"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">`;

type Column = { label: string; render: (item: any) => string; cls?: string };

/** One table section. Every cell carries data-label so the mobile card layout can title it. */
function section(title: string, items: any[], columns: Column[], rowClass: (item: any) => string = () => ""): string {
  const head = columns.map((c) => `<th>${escapeHtml(c.label)}</th>`).join("");
  const body = items.length
    ? items.map((item) => {
      const cls = rowClass(item);
      const cells = columns.map((c) => `<td data-label="${escapeHtml(c.label)}"${c.cls ? ` class="${c.cls}"` : ""}>${c.render(item)}</td>`).join("");
      return `<tr${cls ? ` class="${cls}"` : ""}>${cells}</tr>`;
    }).join("\n")
    : `<tr><td class="empty" colspan="${columns.length}">none</td></tr>`;
  return `<h2>${escapeHtml(title)} <span class="count">${items.length}</span></h2>
<table>
<thead><tr>${head}</tr></thead>
<tbody>
${body}
</tbody>
</table>`;
}


// ---------- gh-754: velocity panel ----------
export const VELOCITY_WINDOWS = [4, 12, 26] as const;
/** ?velocity_weeks=N, clamped to 1..104; default 12 (same as velocity-report.mjs). */
export function parseVelocityWeeks(url: URL): number {
  const n = Math.floor(Number(url.searchParams.get("velocity_weeks")));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 104) : DEFAULT_VELOCITY_WEEKS;
}

const fmt1 = (n: number) => n.toFixed(1);

/** Velocity panel. Always renders when /board supplies `velocity`: a report,
 *  or `{ error }` when the store could not answer — never silently absent. */
export function renderVelocityPanel(v: VelocityReport | { error: string }, opts: { repos?: string[]; token?: string; refreshSeconds?: number } = {}): string {
  const scope = (opts.repos ?? []).filter(Boolean);
  const scopeLabel = scope.length ? ` <span class="count">${escapeHtml(scope.join(" · "))}</span>` : "";
  if ("error" in v) {
    return `<section id="velocity" class="velocity" data-velocity-state="unavailable">
<h2>Velocity${scopeLabel}</h2>
<p class="empty">velocity unavailable: ${escapeHtml(v.error)}</p>
</section>`;
  }
  const windows = VELOCITY_WINDOWS.map((w) => w === v.weeks_window
    ? `<strong>${w}w</strong>`
    : `<a href="/board${qs({ velocity_weeks: String(w), refresh: opts.refreshSeconds ? String(opts.refreshSeconds) : undefined }, opts.token)}#velocity">${w}w</a>`).join(" · ");
  const t = v.totals;
  const empty = t.done === 0;
  const tile = (key: string, value: string, name: string, sub = "") =>
    `<div class="pane vpane" data-velocity="${key}"><div class="pane-count">${escapeHtml(value)}</div><div class="pane-name">${escapeHtml(name)}</div>${sub ? `<div class="pane-jobs">${escapeHtml(sub)}</div>` : ""}</div>`;
  const unestPct = t.done ? Math.round(100 * t.unestimated / t.done) : 0;
  const tiles = [
    tile("completions", String(t.done), `done · last ${v.weeks_window}w`, `${t.points} pts`),
    tile("rolling_points", fmt1(v.rolling.points), `pts/wk · rolling`, `${fmt1(v.rolling.done)} done/wk over ${v.rolling.weeks} active wk`),
    tile("agent_rolling_points", fmt1(v.rolling.agentPoints), "agent pts/wk", `${t.agentDone} done · ${t.agentPoints} pts in window`),
    tile("system_points", String(t.systemPoints), "sync/system pts", `${t.systemDone} done in window`),
    tile("cycle", `${fmt1(v.cycle.p50)}/${fmt1(v.cycle.p90)}`, "cycle days p50/p90", `n=${v.cycle.n} · agent ${fmt1(v.cycle.agent.p50)}/${fmt1(v.cycle.agent.p90)}`),
    tile("unestimated", `${t.unestimated}/${t.done}`, "unestimated done", `${unestPct}% · board coverage ${v.board.coveragePct}%`),
  ].join("\n");
  const note = empty
    ? `<p class="empty" data-velocity-state="empty">no completions in the last ${v.weeks_window} weeks — throughput is 0, cycle time has no samples (n=0).</p>`
    : `<p class="meta">ISO weeks (Mon 00:00 UTC); first and current week may be partial. Points S=2 · M=5 · L=8. Rolling average = mean of the last ${ROLLING_WEEKS} <em>active</em> weeks (weeks with ≥1 completion). Lanes: sync/system = github-sync/reconcile/watch/groom closures, agent = everything else.</p>`;
  const disclosure = `<p class="meta" data-velocity="unestimated_disclosure">unestimated completions: <strong>${t.unestimated}</strong> of ${t.done}`
    + ` — counted as a ${UNESTIMATED_PLACEHOLDER_POINTS}-pt placeholder in the totals above (velocity-report mapping); ADR-0016 counts them as 0, giving <strong>${t.estimatedPoints}</strong> estimated-only pts.`
    + ` Board estimation coverage ${v.board.coveragePct}% (${v.board.estimated}/${v.board.tasks}).</p>`;
  const table = section(`Velocity by week (last ${v.weeks_window}w)`, [...v.weeks].reverse(), [
    { label: "Week", render: (w) => escapeHtml(w.week) },
    { label: "Done", render: (w) => String(w.done) },
    { label: "Points", render: (w) => String(w.points) },
    { label: "Agent done/pts", render: (w) => `${w.agentDone} / ${w.agentPoints}` },
    { label: "Sync/system done/pts", render: (w) => `${w.systemDone} / ${w.systemPoints}` },
    { label: "Unestimated", render: (w) => String(w.unestimated) },
  ]);
  return `<section id="velocity" class="velocity" data-velocity-state="${empty ? "empty" : "data"}" data-velocity-weeks="${v.weeks_window}">
<h2>Velocity${scopeLabel} <span class="count">window: ${windows}</span></h2>
<div class="panes">
${tiles}
</div>
${note}
${disclosure}
${table}
</section>`;
}

// ---------- Task list filters + sorting (query-param driven, zero JS) ----------
export const TASK_STATUS_FILTERS = ["active", "all", "open", "claimed", "in_review", "done", "blocked"] as const;
/** Issue lifecycle order — panes render in this sequence so pile-ups read as a pipeline. */
const TASK_STATUS_ORDER = ["open", "claimed", "in_review", "done", "blocked"] as const;

/** Per-status pane: task count plus the job-status breakdown of jobs whose task sits there. */
function statusPanes(tasks: any[], jobs: any[]): string {
  const taskById = new Map(tasks.map((t) => [String(t.id), t] as const));
  const buckets = new Map<string, { tasks: number; jobs: Map<string, number> }>();
  for (const s of TASK_STATUS_ORDER) buckets.set(s, { tasks: 0, jobs: new Map() });
  // Tasks count in their true status pane; `blocked` is an escalation flag
  // overlay, not a lifecycle stage — flagged tasks still show in their real
  // stage, so the pane count overlaps the others by design.
  for (const t of tasks) {
    const key = String(t.status ?? "open");
    (buckets.get(key) ?? buckets.get("open")!).tasks++;
    if (isBlockedTask(t)) buckets.get("blocked")!.tasks++;
  }
  for (const j of jobs) {
    const task = taskById.get(String(j.task_id));
    if (!task) continue;
    const b = buckets.get(String(task.status ?? "open")) ?? buckets.get("open")!;
    const js = String(j.status ?? "?");
    b.jobs.set(js, (b.jobs.get(js) ?? 0) + 1);
    if (isBlockedTask(task)) {
      const bb = buckets.get("blocked")!;
      bb.jobs.set(js, (bb.jobs.get(js) ?? 0) + 1);
    }
  }
  const pane = (s: string) => {
    const b = buckets.get(s)!;
    const jobBits = [...b.jobs.entries()].sort((a, c) => c[1] - a[1]).map(([js, n]) => `${n} ${js}`).join(" · ");
    return `<div class="pane pane-${s}"><div class="pane-count">${b.tasks}</div><div class="pane-name">${s}</div><div class="pane-jobs">${escapeHtml(jobBits || "—")}</div></div>`;
  };
  const stages = TASK_STATUS_ORDER.filter(s => s !== "blocked").map(pane);
  return `<div class="panes">${stages.join('<div class="pane-arrow">→</div>')}<div class="pane-arrow">+</div>${pane("blocked")}</div>`;
}

export const TASK_SORTS = ["priority", "status", "updated", "claimed_by"] as const;
export type TaskListQuery = { status: string; q: string; sort: string };

/** Parse ?status=&q=&sort= . Unknown values fall back to the defaults (active / "" / priority). */
export function parseTaskQuery(url: URL): TaskListQuery {
  const status = url.searchParams.get("status") ?? "active";
  const sort = url.searchParams.get("sort") ?? "priority";
  return {
    status: (TASK_STATUS_FILTERS as readonly string[]).includes(status) ? status : "active",
    q: (url.searchParams.get("q") ?? "").trim(),
    sort: (TASK_SORTS as readonly string[]).includes(sort) ? sort : "priority",
  };
}

/** Filter by status (blocked = status 'blocked' or has escalations), search id/title, then sort.
 *  Pure: returns a new array; the input is not mutated. Ties keep the store's priority order. */
export function filterSortTasks(tasks: any[], query: TaskListQuery): any[] {
  const needle = query.q.toLowerCase();
  const out = tasks.filter((t) => {
    if (query.status === "blocked" && !isBlockedTask(t)) return false;
    if (query.status === "active" && t.status === "done") return false;
    if (query.status !== "all" && query.status !== "blocked" && query.status !== "active" && t.status !== query.status) return false;
    if (needle && !`${t.id ?? ""} ${t.title ?? ""}`.toLowerCase().includes(needle)) return false;
    return true;
  });
  const byPriority = (a: any, b: any) => Number(a.priority ?? 0) - Number(b.priority ?? 0);
  const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  switch (query.sort) {
    case "status":
      return out.sort((a, b) => cmpStr(String(a.status ?? ""), String(b.status ?? "")) || byPriority(a, b));
    case "updated":
      return out.sort((a, b) => cmpStr(String(b.updated_at ?? ""), String(a.updated_at ?? "")) || byPriority(a, b));
    case "claimed_by":
      // Unclaimed tasks sort last.
      return out.sort((a, b) => {
        const ca = a.claimed_by ?? "￿", cb = b.claimed_by ?? "￿";
        return cmpStr(ca, cb) || byPriority(a, b);
      });
    default:
      return out.sort(byPriority);
  }
}

/** GET form for the task list. Zero JS; the token rides as a hidden field so it survives submit. */
function taskControls(query: TaskListQuery, opts: { token?: string; refreshSeconds?: number }): string {
  const sel = (name: string, options: readonly string[], current: string) =>
    `<select name="${name}">${options.map((o) => `<option value="${o}"${o === current ? " selected" : ""}>${o}</option>`).join("")}</select>`;
  const hidden = [
    opts.token ? `<input type="hidden" name="token" value="${escapeHtml(opts.token)}">` : "",
    opts.refreshSeconds !== undefined ? `<input type="hidden" name="refresh" value="${escapeHtml(String(opts.refreshSeconds))}">` : "",
  ].join("");
  return `<form class="inline task-filters" method="get" action="/board">${hidden}
${sel("status", TASK_STATUS_FILTERS, query.status)}
<input name="q" placeholder="search id or title" value="${escapeHtml(query.q)}">
${sel("sort", TASK_SORTS, query.sort)}
<button>Apply</button>
<a href="/board${opts.token ? `?token=${encodeURIComponent(opts.token)}` : ""}">clear</a>
</form>`;
}

const field = (key: string, fallback?: string) => (item: any) => escapeHtml(item?.[key] ?? fallback);
const idTitle = (titleKey: string) => (item: any) => `<code>${escapeHtml(item.id)}</code> <span class="title">${escapeHtml(item[titleKey])}</span>`;

/** Server-rendered, dependency-free read-only view. Auto-refreshes via meta refresh. */
export function renderDashboard(data: DashboardData, opts: { refreshSeconds?: number; tasks?: { query: TaskListQuery; token?: string }; repos?: string[]; velocity?: VelocityReport | { error: string } } = {}): string {
  const refresh = opts.refreshSeconds ?? 5;
  const allTasks = data.tasks ?? [];
  // gh-602: title-level repo identity so per-domain boards are distinguishable.
  const repos = (opts.repos ?? []).filter(Boolean);
  const boardTitle = repos.length ? `Underwright board — ${repos.join(" · ")}` : "Underwright board";
  // Filter/sort controls are shown only when a task query is supplied (the /board route does).
  const tasks = opts.tasks ? filterSortTasks(allTasks, opts.tasks.query) : allTasks;
  const escalations = tasks.filter((task) => isBlockedTask(task));
  const locks = data.locks ?? [];
  const jobs = data.jobs ?? [];
  const events = data.events ?? [];
  const nodes = data.nodes ?? [];
  const providers = data.providers ?? [];
  const counts = data.job_counts ?? [];
  const jobSummary = counts.length ? counts.map((c) => `${c.n} ${c.status}`).join(" · ") : "no jobs";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${refresh}">
${PWA_META}
<title>${escapeHtml(boardTitle)}</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;padding:24px;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#0f1115;color:#d6dae2}
main{max-width:1400px}
header{display:flex;flex-wrap:wrap;align-items:baseline;gap:12px;margin-bottom:8px}
h1{font-size:20px;margin:0}
h2{font-size:13px;margin:26px 0 8px;color:#9aa4b2;text-transform:uppercase;letter-spacing:.08em}
.meta{color:#6f7a89;margin:0}
.count{color:#4b5563;font-weight:normal}
table{width:100%;border-collapse:collapse;background:#151922;border:1px solid #232a36}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #1e2531;vertical-align:top}
th{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#8b95a5;background:#11151d}
tr:last-child td{border-bottom:0}
td code{color:#7dd3fc}
.title{color:#d6dae2}
.cmd{color:#c3cad6;word-break:break-all}
.empty{color:#566070;font-style:italic}
tr.blocked{background:#3a2416}
tr.blocked td,tr.blocked .title{color:#f6c27a}
.badge-blocked{display:inline-block;margin-left:6px;padding:0 6px;border:1px solid #a16207;border-radius:999px;color:#f6c27a;font-size:11px;letter-spacing:.04em;text-transform:uppercase}
.poll-silent{color:#f87171;font-weight:600}
.poll-ok{color:#4ade80}
.muted{color:#6f7a89}
.iss-billing{color:#f87171;font-weight:600}
.iss-rate_limit{color:#f6c27a;font-weight:600}
.iss-auth{color:#f6c27a}
.iss-config{color:#7dd3fc}
.iss-aborted,.iss-other{color:#6f7a89}
.panes{display:flex;flex-wrap:wrap;align-items:stretch;gap:8px;margin:14px 0 4px}
.pane{flex:1 1 120px;min-width:110px;padding:10px 12px;background:#151922;border:1px solid #232a36;border-top:3px solid #334155}
.pane-count{font-size:22px;font-weight:600;color:#e2e8f0}
.pane-name{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#8b95a5}
.pane-jobs{font-size:11px;color:#6f7a89;margin-top:4px}
.pane-arrow{align-self:center;color:#334155;font-size:15px}
.pane-open{border-top-color:#7dd3fc}
.pane-claimed{border-top-color:#a78bfa}
.pane-in_review{border-top-color:#f6c27a}
.pane-done{border-top-color:#4ade80}
.pane-blocked{border-top-color:#f87171}
.pane-blocked .pane-count{color:#f87171}
.vpane{border-top-color:#38bdf8;flex-basis:150px}
.velocity .pane-count{font-size:18px}
.velocity a{color:#7dd3fc}
${MOBILE_CSS}
</style>
</head>
<body>
<main>
<header>
<h1>${escapeHtml(boardTitle)}</h1>
<p class="meta">read-only · auto-refresh ${refresh}s · rendered ${escapeHtml(new Date().toISOString())}</p>
</header>
<p class="meta">jobs: ${escapeHtml(jobSummary)} · tasks: ${tasks.length} · active locks: ${locks.length} · nodes: ${nodes.length}</p>
${statusPanes(allTasks, jobs)}
${opts.velocity ? renderVelocityPanel(opts.velocity, { repos, token: opts.tasks?.token, refreshSeconds: refresh }) : ""}

${opts.tasks ? taskControls(opts.tasks.query, { token: opts.tasks.token, refreshSeconds: refresh }) : ""}
${section("Tasks", tasks, [
  { label: "Task", render: (t) => idTitle("title")(t) + (Number(t.blocked_artifacts) > 0 ? ` <span class="badge-blocked">escalation</span>` : "") },
  { label: "Status", render: field("status") },
  { label: "Priority", render: field("priority") },
  { label: "Claimed by", render: field("claimed_by", "—") },
  { label: "Lease expires", render: field("lease_expires", "—") },
], (t) => isBlockedTask(t) ? "blocked" : "")}

${section("Blocked escalations", escalations, [
  { label: "Task", render: idTitle("title") },
  { label: "Status", render: field("status") },
  { label: "Claimed by", render: field("claimed_by", "—") },
  { label: "Escalations", render: field("blocked_artifacts") },
], () => "blocked")}

${section("Active resource locks", locks, [
  { label: "Resource", render: (l) => `<code>${escapeHtml(l.resource)}</code>` },
  { label: "Agent", render: field("agent_id") },
  { label: "Task", render: field("task_id", "—") },
  { label: "Lease expires", render: field("lease_expires") },
])}

${section("Nodes", nodes, [
  { label: "Node", render: idTitle("name") },
  { label: "State", render: field("state") },
  { label: "Operational", render: (n) => `<span class="badge">${escapeHtml(n.operational_state ?? "running")}</span>${n.operational_reason ? ` <span class="muted">${escapeHtml(n.operational_reason)}</span>` : ""}` },
  { label: "Liveness", render: field("liveness") },
  { label: "Last heartbeat", render: field("last_seen_at", "—") },
  { label: "Poll", render: (n) => {
    const cls = n.poll_liveness === 'silent' ? 'poll-silent' : n.poll_liveness === 'polling' ? 'poll-ok' : 'muted';
    return `<span class="${cls}">${escapeHtml(n.poll_liveness ?? 'unknown')}</span> <span class="muted">${escapeHtml(n.last_poll_at ?? '—')}</span>`;
  } },
  { label: "Current job", render: field("current_job_id", "—") },
  { label: "Capabilities", render: field("capabilities_freshness") },
  { label: "Harnesses", render: (n) => escapeHtml((n.harnesses ?? []).map((h: any) => h.id).join(", ") || "—") },
])}

${section("Providers", providers, [
  { label: "Provider", render: field("id") },
  { label: "Nodes", render: (p) => `${p.ready}/${p.nodes} ready` },
  { label: "Quota", render: (p) => p.exhausted
      ? `<span class="iss-billing">exhausted×${p.exhausted}</span>${p.resets_at ? ` <span class="muted">→ ${escapeHtml(p.resets_at.slice(0, 16))}</span>` : ""}`
      : `<span class="muted">ok/unknown</span>` },
  { label: "Jobs 6h", render: (p) => `${p.jobs_6h.done} done · ${p.jobs_6h.failed} failed` },
  { label: "Issues", render: (p) => p.issues.length
      ? p.issues.slice(0, 2).map((i: any) => `<span class="iss-${i.kind}">${i.kind}×${i.count}</span>`).join(" ") + ` <span class="muted">${escapeHtml(p.issues[0].last_msg)}</span>`
      : `<span class="poll-ok">clean</span>` },
])}

${section("Open jobs", jobs, [
  { label: "Job", render: (j) => `<code>${escapeHtml(j.id)}</code>` },
  { label: "Type", render: field("type") },
  { label: "Task", render: field("task_id", "—") },
  { label: "Status", render: field("status") },
  { label: "Agent", render: field("agent_id") },
  { label: "Command", render: field("command"), cls: "cmd" },
  { label: "Created", render: field("created_at") },
])}

${section("Recent events", events, [
  { label: "Time", render: field("created_at") },
  { label: "Actor", render: field("actor") },
  { label: "Action", render: field("action") },
  { label: "Entity", render: (e) => `<code>${escapeHtml(e.entity_type)}</code> ${escapeHtml(e.entity_id)}` },
], (e) => isBlockedEvent(e) ? "blocked" : "")}
</main>
</body>
</html>`;
}

// ---------- Interactive surface ----------
// Task detail, create/claim/release, inbox and chat via plain HTML forms —
// works with zero client JS. Token propagates through links/forms as ?token=
// (or rides the uw_token cookie set by the server, see serveHttp).

const shell = (title: string, body: string, opts: { head?: string } = {}) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${PWA_META}${opts.head ?? ""}
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;padding:24px;font:14px/1.5 ui-monospace,Menlo,Consolas,monospace;background:#0f1115;color:#d6dae2}
main{max-width:1100px}
h1{font-size:20px;margin:0 0 4px} h2{font-size:13px;margin:22px 0 8px;color:#9aa4b2;text-transform:uppercase;letter-spacing:.08em}
a{color:#7dd3fc}
table{width:100%;border-collapse:collapse;background:#151922;border:1px solid #232a36}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #1e2531;vertical-align:top}
th{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#8b95a5;background:#11151d}
input,select,textarea{background:#11151d;color:#d6dae2;border:1px solid #2a3342;padding:6px 8px;font:inherit;border-radius:4px}
textarea{width:100%;min-height:80px}
button{background:#1d4ed8;color:#fff;border:0;border-radius:4px;padding:6px 14px;font:inherit;cursor:pointer}
button:hover{background:#2563eb}
form.inline{display:inline}
form.stack{display:flex;flex-direction:column;gap:8px;max-width:640px}
.meta{color:#6f7a89}.empty{color:#566070;font-style:italic}
pre.desc{white-space:pre-wrap;background:#11151d;border:1px solid #232a36;padding:10px;border-radius:6px;max-height:400px;overflow:auto}
.badge{display:inline-block;padding:1px 8px;border:1px solid #334155;border-radius:999px;font-size:11px;color:#9aa4b2}
nav{margin-bottom:14px;font-size:13px}
.chatlog{width:100%;height:60vh;border:1px solid #232a36;border-radius:8px;background:#0c0e12}
.msg{max-width:85%;margin:8px 0;padding:8px 12px;border-radius:12px;background:#1b2130;white-space:pre-wrap;word-break:break-word}
.msg.mine{margin-left:auto;background:#1e3a8a}
.msg .who{display:block;font-size:11px;color:#9aa4b2}
ul.peers{list-style:none;padding:0;margin:0}
ul.peers li a{display:block;padding:10px 12px;border:1px solid #232a36;border-radius:8px;margin-bottom:6px;background:#151922;text-decoration:none}
${MOBILE_CSS}
</style></head><body><main>${body}</main></body></html>`;

const tok = (t?: string) => t ? `?token=${encodeURIComponent(t)}` : "";
const tokAnd = (t?: string) => t ? `&token=${encodeURIComponent(t)}` : "";
/** Query string from params; drops empty values; token appended last. */
const qs = (params: Record<string, string | undefined>, token?: string) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) p.set(k, v);
  if (token) p.set("token", token);
  const s = p.toString();
  return s ? `?${s}` : "";
};

export function renderTaskPage(task: any, opts: { token?: string } = {}): string {
  const t = opts.token;
  const ac = (task.ac_ids ?? []).map((a: string) => `<span class="badge">${escapeHtml(a)}</span>`).join(" ");
  const evidence = (task.evidence ?? []).map((e: any) =>
    `<tr><td data-label="When">${escapeHtml(e.created_at)}</td><td data-label="Kind">${escapeHtml(e.kind)}</td><td data-label="Agent">${escapeHtml(e.agent_id)}</td><td data-label="Exit">${escapeHtml(e.exit_code ?? "—")}</td><td data-label="Output"><pre class="desc">${escapeHtml((e.output ?? "").slice(0, 2000))}</pre></td></tr>`).join("\n");
  const artifacts = (task.artifacts ?? []).map((a: any) =>
    `<tr><td data-label="When">${escapeHtml(a.created_at)}</td><td data-label="Kind">${escapeHtml(a.kind)}</td><td data-label="Agent">${escapeHtml(a.agent_id)}</td><td data-label="Title">${escapeHtml(a.title ?? "—")}</td><td data-label="Content"><pre class="desc">${escapeHtml((a.content ?? "").slice(0, 2000))}</pre></td></tr>`).join("\n");
  const claim = task.claim;
  const actions = claim
    ? `<form class="inline" method="post" action="/task/${escapeHtml(task.id)}/release${tok(t)}"><input type="hidden" name="agent_id" value="${escapeHtml(claim.agent_id)}"><button>Release claim (${escapeHtml(claim.agent_id)})</button></form>
<a href="/chat/${encodeURIComponent(claim.agent_id)}${qs({ task: task.id }, t)}">chat with ${escapeHtml(claim.agent_id)}</a>`
    : `<form class="inline" method="post" action="/task/${escapeHtml(task.id)}/claim${tok(t)}"><input name="agent_id" placeholder="agent@host" required><button>Claim</button></form>`;
  return shell(`Task ${task.id}`, `
<nav><a href="/board${tok(t)}">← board</a> · <a href="/chat${tok(t)}">chat</a> · <a href="/inbox/human${tok(t)}">inbox</a></nav>
<h1>${escapeHtml(task.title)}</h1>
<p class="meta"><code>${escapeHtml(task.id)}</code> · ${escapeHtml(task.status)} · p${escapeHtml(task.priority)} · ${escapeHtml(task.type)} · created by ${escapeHtml(task.created_by)}</p>
<p>${ac || '<span class="empty">no acceptance criteria</span>'}</p>
<p>${actions}</p>
<h2>Description</h2><pre class="desc">${escapeHtml(task.description || "—")}</pre>
<h2>Post artifact</h2>
<form class="stack" method="post" action="/task/${escapeHtml(task.id)}/artifact${tok(t)}">
<input name="agent_id" placeholder="agent@host" required>
<select name="kind"><option>note</option><option>spec</option><option>design</option><option>handoff</option><option>review</option><option>blocked</option></select>
<input name="title" placeholder="title">
<textarea name="content" required></textarea><button>Post</button></form>
<h2>Report evidence</h2>
<form class="stack" method="post" action="/task/${escapeHtml(task.id)}/evidence${tok(t)}">
<input name="agent_id" placeholder="agent@host" required>
<select name="kind"><option>test_run</option><option>ci_check</option><option>review</option><option>coverage</option><option>deploy</option><option>contract_test</option><option>security_scan</option><option>smoke_test</option><option>mutation</option><option>cost</option></select>
<input name="command" placeholder="command run">
<input name="exit_code" type="number" placeholder="exit code">
<input name="ac_ids" placeholder="ac ids, comma-separated">
<textarea name="output" placeholder="output / results"></textarea><button>Report</button></form>
<h2>Evidence <span class="meta">${(task.evidence ?? []).length}</span></h2>
<table><tbody>${evidence || '<tr><td class="empty">none</td></tr>'}</tbody></table>
<h2>Artifacts <span class="meta">${(task.artifacts ?? []).length}</span></h2>
<table><tbody>${artifacts || '<tr><td class="empty">none</td></tr>'}</tbody></table>`);
}

export function renderInboxPage(agentId: string, messages: any[], opts: { token?: string } = {}): string {
  const t = opts.token;
  const rows = messages.map((m: any) =>
    `<tr><td data-label="When">${escapeHtml(m.created_at)}</td><td data-label="From"><a href="/chat/${encodeURIComponent(m.from_agent)}${qs({ me: agentId }, t)}">${escapeHtml(m.from_agent)}</a></td><td data-label="Task">${escapeHtml(m.task_id ?? "—")}</td><td data-label="Message">${escapeHtml(m.body)}</td></tr>`).join("\n");
  return shell(`Inbox ${agentId}`, `
<nav><a href="/board${tok(t)}">← board</a> · <a href="/chat${qs({ me: agentId }, t)}">chat</a></nav>
<h1>Inbox — ${escapeHtml(agentId)}</h1>
<p class="meta">reading marks messages read · <a href="/inbox/${encodeURIComponent(agentId)}?all=1${tokAnd(t)}">all messages</a></p>
<form class="inline" method="get" action="/inbox/" onsubmit="return false"><input name="agent" placeholder="agent@host" onkeydown="if(event.key==='Enter')location='/inbox/'+encodeURIComponent(this.value)+'${tok(t)}'"></form>
<h2>Messages <span class="meta">${messages.length}</span></h2>
<table><tbody>${rows || '<tr><td class="empty">empty</td></tr>'}</tbody></table>
<h2>Send message</h2>
<form class="stack" method="post" action="/messages${tok(t)}">
<input name="to_agent" placeholder="to agent@host" required>
<input name="from_agent" value="${escapeHtml(agentId)}" required>
<input name="task_id" placeholder="task id (optional)">
<textarea name="body" required></textarea><button>Send</button></form>`);
}

// ---------- Remote chat ----------
// A thread between the operator (default identity "human") and one agent,
// carried on the ordinary mailbox: agents read it with `inbox` and reply with
// `send_message` to "human". The log lives in an auto-refreshing iframe so the
// compose box never loses what you are typing — still zero client JS.

export const DEFAULT_OPERATOR = "human";
const MAX_AGENT_ID = 200;
const MAX_CHAT_BODY = 16 * 1024;

/** Agent ids for the chat picker: claim holders first, then lock/job holders and recent actors. */
export function chatPeers(data: DashboardData, me: string): string[] {
  const seen = new Set<string>();
  const add = (id: unknown) => {
    const s = typeof id === "string" ? id.trim() : "";
    if (s && s !== me && s.length <= MAX_AGENT_ID) seen.add(s);
  };
  for (const t of data.tasks ?? []) add(t.claimed_by);
  for (const l of data.locks ?? []) add(l.agent_id);
  for (const j of data.jobs ?? []) add(j.agent_id);
  for (const e of data.events ?? []) add(e.actor);
  return [...seen];
}

export function renderChatIndex(me: string, peers: string[], opts: { token?: string } = {}): string {
  const t = opts.token;
  const list = peers.map((p) => `<li><a href="/chat/${encodeURIComponent(p)}${qs({ me: me === DEFAULT_OPERATOR ? undefined : me }, t)}">${escapeHtml(p)}</a></li>`).join("\n");
  return shell("Chat", `
<nav><a href="/board${tok(t)}">← board</a> · <a href="/inbox/${encodeURIComponent(me)}${tok(t)}">inbox (${escapeHtml(me)})</a></nav>
<h1>Chat</h1>
<p class="meta">you are <code>${escapeHtml(me)}</code> · agents reply with <code>send_message to="${escapeHtml(me)}"</code></p>
<h2>Agents <span class="meta">${peers.length}</span></h2>
${list ? `<ul class="peers">${list}</ul>` : '<p class="empty">no active agents</p>'}
<h2>Open a thread</h2>
<form class="stack" method="get" action="/chat/open">
<input name="peer" placeholder="agent@host" required>
<input name="me" value="${escapeHtml(me)}">
${t ? `<input type="hidden" name="token" value="${escapeHtml(t)}">` : ""}
<button>Open</button></form>`);
}

export function renderChatPage(me: string, peer: string, opts: { token?: string; taskId?: string } = {}): string {
  const t = opts.token;
  const meParam = me === DEFAULT_OPERATOR ? undefined : me;
  const logSrc = `/chat/${encodeURIComponent(peer)}/log${qs({ me: meParam }, t)}#end`;
  return shell(`Chat — ${peer}`, `
<nav><a href="/chat${qs({ me: meParam }, t)}">← chats</a> · <a href="/board${tok(t)}">board</a></nav>
<h1>${escapeHtml(peer)}</h1>
<p class="meta">as <code>${escapeHtml(me)}</code> · thread refreshes every 5s</p>
<iframe class="chatlog" title="conversation" src="${escapeHtml(logSrc)}"></iframe>
<form class="stack" method="post" action="/chat/${encodeURIComponent(peer)}${tok(t)}">
<input type="hidden" name="me" value="${escapeHtml(me)}">
<textarea name="body" placeholder="message ${escapeHtml(peer)}" required autofocus></textarea>
<input name="task_id" placeholder="task id (optional)" value="${escapeHtml(opts.taskId ?? "")}">
<button>Send</button></form>`);
}

export function renderChatLog(me: string, peer: string, messages: any[], opts: { token?: string; refreshSeconds?: number } = {}): string {
  const refresh = opts.refreshSeconds ?? 5;
  const self = `/chat/${encodeURIComponent(peer)}/log${qs({ me: me === DEFAULT_OPERATOR ? undefined : me }, opts.token)}#end`;
  const bubbles = messages.map((m: any) => {
    const mine = m.from_agent === me;
    const task = m.task_id ? ` · ${escapeHtml(m.task_id)}` : "";
    return `<div class="msg${mine ? " mine" : ""}"><span class="who">${escapeHtml(m.from_agent)} · ${escapeHtml(m.created_at)}${task}${!mine || m.read ? "" : " · unread"}</span>${escapeHtml(m.body)}</div>`;
  }).join("\n");
  return shell(`Chat log — ${peer}`, `${bubbles || '<p class="empty">no messages yet — say hello</p>'}<div id="end"></div>`,
    { head: `<meta http-equiv="refresh" content="${refresh};url=${escapeHtml(self)}"><base target="_top">` })
    .replace("<body>", '<body style="padding:8px">');
}

// ---------- gh-769: helper library browser ----------

const HELPER_STATUS_CLS: Record<string, string> = {
  curated: "poll-ok", in_review: "pane-in_review", needs_revision: "blocked",
  candidate: "", incomplete: "muted", deprecated: "muted",
};

/** /helpers — reuse-library browser: review queue, all helpers, metrics. */
export function renderHelpersPage(data: { helpers: any[]; metrics: any }, opts: { token?: string; status?: string } = {}): string {
  const t = opts.token;
  const { helpers, metrics } = data;
  const inReview = helpers.filter((h) => h.status === "in_review");
  const statusLinks = ["", "in_review", "candidate", "needs_revision", "incomplete", "curated", "deprecated"]
    .map((s) => `<a href="/helpers${qs({ status: s || undefined }, t)}"${s === (opts.status ?? "") ? ' style="font-weight:700"' : ""}>${s || "all"}</a>`).join(" · ");
  const helperCols: Column[] = [
    { label: "Helper", render: (h) => `<code>${escapeHtml(h.id)}</code> ${escapeHtml(h.path ?? "")}${h.symbol ? `#${escapeHtml(h.symbol)}` : ""}` },
    { label: "Kind", render: field("kind") },
    { label: "Status", render: (h) => `<span class="${HELPER_STATUS_CLS[h.status] ?? ""}">${escapeHtml(h.status)}</span>` },
    { label: "Score", render: (h) => escapeHtml(h.rubric_score != null ? String(h.rubric_score) : "—") },
    { label: "Summary", render: field("summary") },
    { label: "Agent", render: field("agent_id", "—") },
    { label: "Updated", render: field("updated_at") },
  ];
  const m = metrics && !metrics.error ? metrics : null;
  const readRows = (m?.reads ?? []).map((r: any) => ({ tool: r.tool, hit: r.hit ? "hit" : "miss", n: r.n }));
  const body = `
<nav><a href="/board${tok(t)}">← board</a> · ${statusLinks}</nav>
<h1>Reusable helper library</h1>
<p class="meta">gh-729 reuse governance · lifecycle: incomplete → candidate → in_review → curated (needs_revision = rework, deprecated = dead)</p>
${section("Review queue — in_review helpers awaiting a human verdict", inReview, helperCols, () => "blocked")}
${section(opts.status ? `Helpers — ${opts.status}` : "Helpers", helpers, helperCols)}
${m ? section("Reads by tool / outcome (cache hits & misses)", readRows, [
    { label: "Tool", render: field("tool") }, { label: "Outcome", render: field("hit") }, { label: "Calls", render: field("n") },
  ]) : ""}
${m ? section("Top reused helpers", m.top_helpers ?? [], [
    { label: "Helper", render: (h) => `<code>${escapeHtml(h.helper_id)}</code>` }, { label: "Reads", render: field("reads") },
  ]) : ""}
${m ? section("Lifecycle funnel", m.statuses ?? [], [
    { label: "Status", render: field("status") }, { label: "Count", render: field("n") },
  ]) : ""}
${m ? section("Review activity by agent (auto vs human)", m.reviews_by_agent ?? [], [
    { label: "Reviewer", render: field("agent_id") }, { label: "Reviews", render: field("n") },
  ]) : `<p class="empty">metrics unavailable</p>`}
<p class="meta">reads: first ${escapeHtml(m?.first_read_at ?? "—")} · last ${escapeHtml(m?.last_read_at ?? "—")} · avg time to curated ${escapeHtml(m?.review_latency_hours?.median_avg_hours != null ? `${Number(m.review_latency_hours.median_avg_hours).toFixed(1)}h` : "—")}</p>`;
  return shell("Helper library", body);
}

// ---------- Remote reach: dashboard auth ----------
// Phones can't set Authorization headers on plain links, and ?token= in every
// URL leaks into history/screenshots. /login?token=… trades the token for an
// HttpOnly SameSite=Strict cookie (Strict also blocks cross-site form CSRF).

export const SESSION_COOKIE = "uw_token";
const SESSION_MAX_AGE = 30 * 24 * 3600;

const sameSecret = (a: string | undefined | null, b: string): boolean => {
  if (typeof a !== "string") return false;
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
};

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return undefined; }
  }
  return undefined;
}

export type DashboardAuth = { ok: boolean; via?: "open" | "bearer" | "query" | "cookie" };

/** Dashboard auth: open when no token is configured; else bearer header, ?token=, or session cookie. */
export function dashboardAuth(token: string | undefined, headers: { authorization?: string; cookie?: string }, url: URL): DashboardAuth {
  if (!token) return { ok: true, via: "open" };
  if (sameSecret(headers.authorization, `Bearer ${token}`)) return { ok: true, via: "bearer" };
  if (sameSecret(url.searchParams.get("token"), token)) return { ok: true, via: "query" };
  if (sameSecret(readCookie(headers.cookie, SESSION_COOKIE), sessionValue(token))) return { ok: true, via: "cookie" };
  return { ok: false };
}

/** Set-Cookie value for a dashboard session. `secure` when served over HTTPS (directly or via proxy). */
/** gh-657: the session cookie carries a value derived from the admin token,
 *  never the token itself — a browser that logged in once cannot hand
 *  UNDERWRIGHT_TOKEN to anything (devtools, extensions, a stolen profile). */
export function sessionValue(token: string): string {
  return "s1." + createHmac("sha256", token).update("underwright-dashboard-session").digest("hex");
}

export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(sessionValue(token))}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE}${secure ? "; Secure" : ""}`;
}

/** gh-656: browser login form. Self-contained (inline styles, no external assets) so it can be served before the auth gate. */
export function renderLoginForm(error?: string): string {
  const err = error ? `<p class="login-error" role="alert">${escapeHtml(error)}</p>` : "";
  return shell("Underwright — sign in", `<main class="login">
<h1>Underwright</h1>
<p class="sub">Paste the dashboard token to sign in. It is stored as an HttpOnly session cookie.</p>
${err}<form method="post" action="/login" autocomplete="off">
<label for="uw-login-token">Token</label>
<input id="uw-login-token" name="token" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Sign in</button>
</form>
</main>`, { head: `<meta name="robots" content="noindex"><style>.login{max-width:420px}.login form{display:flex;flex-direction:column;gap:8px;margin-top:12px}.login input{padding:8px;background:#151922;color:#d6dae2;border:1px solid #232a36;font:inherit}.login button{padding:8px;font:inherit;cursor:pointer}.login-error{color:#f87171}.sub{color:#9aa4b2}</style>` });
}

export interface DashboardResult { html?: string; redirect?: string; error?: string; status?: number }

const validAgent = (s: string | undefined): s is string => Boolean(s) && s!.length <= MAX_AGENT_ID;
const safeDecode = (s: string): string | undefined => { try { return decodeURIComponent(s); } catch { return undefined; } };

/** Interactive dashboard router. Returns {html} or {redirect}; errors as {error,status}. */
export async function handleDashboardRequest(store: any, method: string, url: URL, body: URLSearchParams, token?: string, principal?: string, fleet: FleetContext = {}): Promise<DashboardResult> {
  const path = url.pathname;
  // gh-657: the fleet pane never echoes ?token= into links/forms — it is
  // cookie/bearer/forwarded-identity only (the server trades a query token
  // for the derived session cookie before routing here).
  if (path === "/fleet" || path.startsWith("/fleet/")) return handleFleetRequest(store, method, path, body, principal, fleet);
  const raw = (k: string) => (body.get(k) ?? "").trim() || undefined;
  // A platform-authenticated user (Databricks Apps) is the actor for every
  // dashboard mutation; form-supplied identities cannot impersonate someone else.
  const IDENTITY_FIELDS = new Set(["agent_id", "from_agent", "me"]);
  const form = (k: string) => principal && IDENTITY_FIELDS.has(k) ? principal : raw(k);
  const me = principal ?? ((url.searchParams.get("me") ?? "").trim() || DEFAULT_OPERATOR);
  if (method === "POST") {
    const back = (id: string) => ({ redirect: `${id}${tok(token)}` });
    if (path === "/tasks") {
      const title = form("title");
      if (!title) return { error: "title required", status: 400 };
      const task = await store.createTask({ title, description: form("description"), type: form("type") ?? "feature", ac_ids: form("ac_ids")?.split(",").map(s => s.trim()).filter(Boolean), created_by: form("agent_id") ?? "dashboard" });
      return { redirect: `/task/${task.id}${tok(token)}` };
    }
    if (path === "/messages") {
      const to = form("to_agent"), from = form("from_agent"), msg = form("body");
      if (!to || !from || !msg) return { error: "to_agent, from_agent, body required", status: 400 };
      await store.sendMessage(to, from, msg, form("task_id"));
      return { redirect: `/inbox/${encodeURIComponent(from)}${tok(token)}` };
    }
    const cm = path.match(/^\/chat\/([^/]+)$/);
    if (cm) {
      const peer = safeDecode(cm[1]);
      const from = form("me") ?? DEFAULT_OPERATOR;
      const msg = form("body");
      if (!validAgent(peer) || !validAgent(from)) return { error: "invalid agent id", status: 400 };
      if (!msg) return { error: "body required", status: 400 };
      if (msg.length > MAX_CHAT_BODY) return { error: "message too long", status: 413 };
      await store.sendMessage(peer, from, msg, form("task_id"));
      return { redirect: `/chat/${encodeURIComponent(peer)}${qs({ me: from === DEFAULT_OPERATOR ? undefined : from }, token)}` };
    }
    const m = path.match(/^\/task\/([^/]+)\/(claim|release|artifact|evidence)$/);
    if (m) {
      const [, id, action] = m;
      const agent = form("agent_id") ?? "dashboard";
      let result: any;
      if (action === "claim") result = await store.claimTask(id, agent);
      else if (action === "release") result = await store.releaseTask(id, agent);
      else if (action === "artifact") result = await store.postArtifact({ task_id: id, agent_id: agent, kind: form("kind") ?? "note", title: form("title"), content: form("content") ?? "" });
      else result = await store.reportEvidence({ task_id: id, agent_id: agent, kind: form("kind") ?? "test_run", command: form("command"), exit_code: form("exit_code") !== undefined ? Number(form("exit_code")) : undefined, output: form("output"), ac_ids: form("ac_ids")?.split(",").map(s => s.trim()).filter(Boolean) });
      if (result?.error) return { error: result.error, status: 409 };
      return back(`/task/${id}`);
    }
    return { error: "unknown action", status: 404 };
  }
  if (path === "/helpers") {
    const status = url.searchParams.get("status") || undefined;
    const helpers = await store.listHelpers({ status, limit: 500 });
    const metrics = typeof store.helperMetrics === "function" ? await store.helperMetrics() : { error: "no helperMetrics" };
    return { html: renderHelpersPage({ helpers, metrics }, { token, status }) };
  }
  if (path === "/" || path === "/board") {
    const data = await store.dashboard();
    // gh-754: velocity panel from the durable event log (server-side only).
    const velocityWeeks = parseVelocityWeeks(url);
    let velocity: VelocityReport | { error: string };
    try {
      if (typeof store.velocityInputs !== "function") throw new Error("store has no velocityInputs");
      const now = Date.now();
      const inputs = await store.velocityInputs(new Date(now - velocityWeeks * 7 * 86400000).toISOString());
      velocity = computeVelocity(inputs, { weeks: velocityWeeks, now });
    } catch (e: any) {
      velocity = { error: String(e?.message ?? e) };
    }
    // gh-602: title-level repo identity — primary first, then other synced repos.
    const sync = getGithubSyncPolicy(loadPolicy());
    const repos = [...(sync.primary_repo ? [sync.primary_repo] : []), ...sync.repos.filter((r) => r !== sync.primary_repo)];
    const html = renderDashboard(data, {
      refreshSeconds: Number(url.searchParams.get("refresh") ?? 15),
      tasks: { query: parseTaskQuery(url), token },
      repos,
      velocity,
    })
      .replace("<main>", `<main>
<nav><a href="/chat${tok(token)}">chat</a> · <a href="/fleet${tok(token)}">fleet</a> · <a href="/helpers${tok(token)}">helpers</a> · <a href="/inbox/${encodeURIComponent(principal ?? DEFAULT_OPERATOR)}${tok(token)}">inbox</a>${principal ? ` · signed in as ${escapeHtml(principal)}` : ""}</nav>`)
      .replace("</main>", `
<h2>Create task</h2>
<form class="stack" method="post" action="/tasks${tok(token)}">
<input name="title" placeholder="title" required>
<textarea name="description" placeholder="description (markdown)"></textarea>
<select name="type"><option>feature</option><option>bug</option><option>architecture</option><option>docs</option><option>tdd</option></select>
<input name="ac_ids" placeholder="ac ids, comma-separated">
<input name="agent_id" placeholder="created-by agent@host">
<button>Create</button></form>
<h2>Mailbox</h2>
<form class="inline" method="get" onsubmit="return false"><input name="agent" placeholder="agent@host" onkeydown="if(event.key==='Enter')location='/inbox/'+encodeURIComponent(this.value)+'${tok(token)}'"><button type="button" onclick="location='/inbox/'+encodeURIComponent(this.previousSibling.value)+'${tok(token)}'">Open inbox</button></form>
</main>`)
      .replace(/<code>(task-[a-f0-9]+|gh-\d+|init-[a-z-]+)<\/code>/g, (_m, id) => `<a href="/task/${id}${tok(token)}"><code>${id}</code></a>`)
      .replace("</style>", `a{color:#7dd3fc}input,select,textarea{background:#11151d;color:#d6dae2;border:1px solid #2a3342;padding:6px 8px;font:inherit;border-radius:4px}textarea{width:100%;min-height:60px}button{background:#1d4ed8;color:#fff;border:0;border-radius:4px;padding:6px 14px;font:inherit;cursor:pointer}form.stack{display:flex;flex-direction:column;gap:8px;max-width:640px}form.inline{display:inline}nav{margin-bottom:10px}
${MOBILE_CSS}</style>`);
    return { html };
  }
  if (!validAgent(me)) return { error: "invalid agent id", status: 400 };
  if (path === "/chat" || path === "/chat/") {
    const data = await store.dashboard();
    return { html: renderChatIndex(me, chatPeers(data, me), { token }) };
  }
  if (path === "/chat/open") {
    const peer = (url.searchParams.get("peer") ?? "").trim();
    if (!validAgent(peer)) return { error: "peer required", status: 400 };
    return { redirect: `/chat/${encodeURIComponent(peer)}${qs({ me: me === DEFAULT_OPERATOR ? undefined : me }, token)}` };
  }
  const chat = path.match(/^\/chat\/([^/]+)(\/log)?$/);
  if (chat) {
    const peer = safeDecode(chat[1]);
    if (!validAgent(peer)) return { error: "invalid agent id", status: 400 };
    if (chat[2]) {
      const messages = await store.conversation(me, peer, 200);
      return { html: renderChatLog(me, peer, messages, { token }) };
    }
    return { html: renderChatPage(me, peer, { token, taskId: url.searchParams.get("task") ?? undefined }) };
  }
  const tm = path.match(/^\/task\/([^/]+)$/);
  if (tm) {
    const task = await store.getTask(tm[1]);
    if (!task) return { error: "task not found", status: 404 };
    try { task.evidence = await store.getEvidence(tm[1]); } catch { task.evidence = []; }
    return { html: renderTaskPage(task, { token }) };
  }
  const im = path.match(/^\/inbox\/([^/]+)$/);
  if (im) {
    const agent = decodeURIComponent(im[1]);
    const messages = await store.inbox(agent, url.searchParams.get("all") !== "1");
    return { html: renderInboxPage(agent, messages, { token }) };
  }
  return { error: "not found", status: 404 };
}

// ---------- gh-657: fleet onboarding ("Add a worker") ----------
// Admin mints a single-node enrollment token, the worker enrolls with it and
// shows up pending, the admin approves (→ polling) or revokes. The worker only
// ever holds the enrollment token and then its own scoped node credential —
// UNDERWRIGHT_TOKEN is never rendered, linked, or handed to a worker.

export interface FleetContext {
  /** Public origin of this plane (UNDERWRIGHT_PUBLIC_URL or the request Host). */
  origin?: string;
  /** Node enrollment needs UNDERWRIGHT_TOKEN configured server-side. */
  adminConfigured?: boolean;
  /** Worker container image reference rendered into the docker command. */
  image?: string;
  /** First-run signals, computed server-side (never secrets). */
  githubConnected?: boolean;
}

export const WORKER_IMAGE = "ghcr.io/underwright/underwright-worker:latest";

const isLoopbackHost = (host: string) => /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(host);

/** Install commands for a freshly minted token. Exported for tests/validator. */
export function workerInstallCommands(origin: string, token: string, label: string, image = WORKER_IMAGE) {
  let insecure = false;
  try { const u = new URL(origin); insecure = u.protocol === "http:" && !isLoopbackHost(u.hostname); } catch { /* rendered as-is */ }
  const enroll = `${origin}#${token}`;
  const slug = label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "worker";
  const shellCmd = `underwright node enroll ${origin} ${token}${insecure ? " --allow-insecure" : ""} --name ${JSON.stringify(label)}\nunderwright node up`;
  const docker = `docker run -d --name uw-${slug} --restart unless-stopped \\\n  -e UW_ENROLL='${enroll}'${insecure ? " -e UW_ALLOW_INSECURE=1" : ""} -e UW_NODE_NAME=${JSON.stringify(label)} \\\n  -v uw-${slug}:/state ${image}`;
  const systemd = `sudo install -d -m 700 /etc/underwright
printf 'UW_ENROLL=%s\\nUW_NODE_NAME=%s\\n${insecure ? "UW_ALLOW_INSECURE=1\\n" : ""}' '${enroll}' ${JSON.stringify(label)} | sudo tee /etc/underwright/worker.env >/dev/null
sudo chmod 600 /etc/underwright/worker.env
sudo tee /etc/systemd/system/underwright-worker.service >/dev/null <<'UNIT'
[Unit]
Description=Underwright worker node
After=network-online.target
[Service]
EnvironmentFile=/etc/underwright/worker.env
Environment=UNDERWRIGHT_NODE_DIR=/var/lib/underwright-worker
StateDirectory=underwright-worker
ExecStart=/usr/bin/env underwright node up
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now underwright-worker`;
  return { enroll, shell: shellCmd, docker, systemd };
}

const FLEET_STATE_HINT: Record<string, string> = {
  unused: "waiting for the worker to enroll",
  pending: "enrolled — approve to let it poll",
  approved: "approved — worker is fetching its credential",
  enrolled: "credential issued — waiting for first poll",
  polling: "polling for work",
  revoked: "token revoked",
  "node-revoked": "node revoked — it can no longer poll",
  expired: "token expired unused",
};

export function renderFleetPage(data: { tokens: any[]; nodes: any[]; enrollments: any[]; fleet?: FleetStatus }, ctx: FleetContext & { minted?: any; notice?: string } = {}): string {
  const origin = ctx.origin ?? "https://your-plane.example";
  const minted = ctx.minted ? workerInstallCommands(origin, ctx.minted.token, ctx.minted.label, ctx.image) : undefined;
  const step = (done: boolean, text: string) => `<li>${done ? "✅" : "⬜"} ${text}</li>`;
  const anyToken = data.tokens.length > 0;
  const anyNode = data.nodes.some((n: any) => n.state === "approved");
  const pre = (id: string, text: string) => `<pre class="desc" id="${id}">${escapeHtml(text)}</pre>`;
  const tokenRows = data.tokens.map((t: any) => {
    const actions: string[] = [];
    if (t.state === "pending") actions.push(`<form class="inline" method="post" action="/fleet/enrollments/${encodeURIComponent(t.enrollment_id)}/approve"><button>Approve</button></form>`,
      `<form class="inline" method="post" action="/fleet/enrollments/${encodeURIComponent(t.enrollment_id)}/reject"><button>Reject</button></form>`);
    if (!["revoked", "node-revoked", "expired"].includes(t.state)) actions.push(`<form class="inline" method="post" action="/fleet/tokens/${encodeURIComponent(t.id)}/revoke"><button>Revoke</button></form>`);
    const device = t.device ? `${escapeHtml(t.device.name)} <span class="meta">${escapeHtml(t.device.platform)}/${escapeHtml(t.device.arch)}</span>` : `<span class="empty">—</span>`;
    return `<tr data-token-id="${escapeHtml(t.id)}" data-state="${escapeHtml(t.state)}"><td data-label="Worker">${escapeHtml(t.label)}</td><td data-label="State"><span class="badge">${escapeHtml(t.state)}</span> <span class="meta">${escapeHtml(FLEET_STATE_HINT[t.state] ?? "")}</span></td><td data-label="Device">${device}</td><td data-label="Node">${escapeHtml(t.node_id ?? "—")}</td><td data-label="Expires">${escapeHtml(t.expires_at)}</td><td data-label="Actions">${actions.join(" ")}</td></tr>`;
  }).join("\n");
  const openEnrollments = data.enrollments.filter((e: any) => e.status === "pending" && !data.tokens.some((t: any) => t.enrollment_id === e.id));
  const openRows = openEnrollments.map((e: any) => {
    let m: any = {}; try { m = typeof e.metadata_json === "string" ? JSON.parse(e.metadata_json) : e.metadata_json ?? {}; } catch { m = {}; }
    return `<tr><td data-label="Device">${escapeHtml(m.name)} <span class="meta">${escapeHtml(m.platform)}/${escapeHtml(m.arch)}</span></td><td data-label="Expires">${escapeHtml(e.expires_at)}</td><td data-label="Actions"><form class="inline" method="post" action="/fleet/enrollments/${encodeURIComponent(e.id)}/approve"><input name="code" placeholder="code shown on device" required maxlength="64"> <button>Approve</button></form> <form class="inline" method="post" action="/fleet/enrollments/${encodeURIComponent(e.id)}/reject"><button>Reject</button></form></td></tr>`;
  }).join("\n");
  const nodeRows = data.nodes.map((n: any) => `<tr><td data-label="Node">${escapeHtml(n.name)} <span class="meta">${escapeHtml(n.id)}</span></td><td data-label="State"><span class="badge">${escapeHtml(n.liveness ?? n.state)}</span></td><td data-label="Last poll">${escapeHtml(n.last_poll_at ?? "—")}</td><td data-label="Actions">${n.state !== "revoked" ? `<form class="inline" method="post" action="/fleet/nodes/${encodeURIComponent(n.id)}/revoke"><button>Revoke</button></form>` : ""}</td></tr>`).join("\n");
  // gh-755: operational view. Controls post to the admin-gated /fleet routes.
  const control = (id: string, op: string, reason: boolean) => `<form class="inline" method="post" action="/fleet/nodes/${encodeURIComponent(id)}/${op}">${reason ? `<input name="reason" placeholder="reason" required maxlength="512"> ` : ""}<button>${op[0].toUpperCase()}${op.slice(1)}</button></form>`;
  const statusRows = (data.fleet?.nodes ?? []).map(n => {
    const who = [n.operational_reason, n.operational_actor && `by ${n.operational_actor}`, n.operational_at].filter(Boolean).join(" · ");
    const jobs = n.active_jobs.map(j => `${j.task_id ? `<a href="/task/${encodeURIComponent(j.task_id)}">${escapeHtml(j.task_id)}</a>` : escapeHtml(j.kind ?? "job")} <span class="meta">${escapeHtml(j.agent_id)}</span>`).join("<br>") || `<span class="empty">none</span>`;
    const work = n.work.map(w => `<div><b>${escapeHtml(w.workspace_id)}</b>: ${w.eligible ? `eligible, ${w.ready_tasks.count} ready` : `<span class="blocked">${escapeHtml(w.blockers.map(b => b.code).filter((c, i, a) => a.indexOf(c) === i).join(", "))}</span> <span class="meta">${escapeHtml(w.blockers.map(b => b.detail).join("; "))}</span>`}</div>`).join("") || `<span class="empty">—</span>`;
    const controls = ctx.adminConfigured === false ? "" : n.operational_state === "running"
      ? `${control(n.id, "pause", true)} ${control(n.id, "drain", true)}` : control(n.id, "resume", false);
    return `<tr data-node-id="${escapeHtml(n.id)}" data-operational-state="${n.operational_state}"><td data-label="Node">${escapeHtml(n.name)}</td><td data-label="Operational"><span class="badge">${n.operational_state}</span>${n.drained ? " drained" : ""} <span class="meta">${escapeHtml(who)}</span></td><td data-label="Heartbeat">${escapeHtml(n.liveness)} <span class="meta">${escapeHtml(n.last_heartbeat_at ?? "never")}</span></td><td data-label="Jobs">${n.capacity.active}/${n.capacity.max_concurrency} busy, ${n.queued_jobs.length} queued<br>${jobs}</td><td data-label="Harnesses">${n.harnesses.map(h => `${escapeHtml(h.id)}: ${h.state}`).join("<br>") || "—"}</td><td data-label="Work">${work}</td><td data-label="Actions">${controls}</td></tr>`;
  }).join("\n");
  const totals = data.fleet?.totals;
  const types = ["launch-agent", "provision", "install-harness", "run-script"];
  return shell("Fleet · underwright", `
<nav><a href="/board">← board</a> · <a href="/fleet">refresh</a></nav>
<h1>Fleet</h1>
${ctx.notice ? `<p class="badge">${escapeHtml(ctx.notice)}</p>` : ""}
${ctx.adminConfigured === false ? `<p class="blocked">Node enrollment is disabled: start the control plane with UNDERWRIGHT_TOKEN configured (it stays server-side; workers never receive it).</p>` : ""}
${totals ? `<h2>Fleet status</h2>
<p class="meta">${totals.nodes} nodes · ${totals.online} online · ${totals.running} running · ${totals.paused} paused · ${totals.draining} draining · ${totals.active_jobs} active jobs · ${totals.queued_jobs} queued · ${totals.free_slots} free slots${data.fleet!.dispatch_enabled ? "" : " · dispatch disabled"}</p>
${statusRows ? `<table><thead><tr><th>Node</th><th>Operational</th><th>Heartbeat</th><th>Jobs</th><th>Harnesses</th><th>Work</th><th></th></tr></thead><tbody>${statusRows}</tbody></table>` : `<p class="empty">No nodes yet.</p>`}` : ""}
<h2>Getting started</h2>
<ol class="setup">
${step(ctx.adminConfigured !== false, "Control plane secured (admin credential configured server-side)")}
${step(Boolean(ctx.githubConnected), "Connect GitHub — install the GitHub App / set the webhook secret so issues sync onto the board (<code>underwright github sync</code>)")}
${step(true, "Worker backend: <b>external daemon</b> (this pane — any machine, container or VM you run). DBX Jobs workers are a Pro backend.")}
${step(anyToken, "Add a worker: mint an enrollment token below and run one install command on the worker")}
${step(anyNode, "Approve the worker when it shows up as <b>pending</b>")}
</ol>
<h2>Add a worker</h2>
<form class="stack" method="post" action="/fleet/tokens">
<input name="label" placeholder="worker name, e.g. build-box-1" required maxlength="128">
<div>${types.map(t => `<label><input type="checkbox" name="task_type" value="${t}"${t === "launch-agent" ? " checked" : ""}> ${t}</label>`).join(" ")}</div>
<input name="workspace_ids" placeholder="workspace ids (comma-separated, optional)">
<select name="ttl_hours"><option value="24">token valid 24h</option><option value="168" selected>token valid 7 days</option><option value="720">token valid 30 days</option></select>
<button>Generate enrollment token</button>
</form>
${minted ? `<div id="minted" data-token-id="${escapeHtml(ctx.minted.id)}">
<h2>Install ${escapeHtml(ctx.minted.label)}</h2>
<p>This enrollment token is shown <b>once</b>. It enrolls exactly one worker and cannot call the board API. Expires ${escapeHtml(ctx.minted.expires_at)}.</p>
<h2>Shell</h2>${pre("install-shell", minted.shell)}
<h2>Docker</h2>${pre("install-docker", minted.docker)}
<h2>systemd</h2>${pre("install-systemd", minted.systemd)}
</div>` : ""}
<h2>Enrollment tokens</h2>
${data.tokens.length ? `<table><thead><tr><th>Worker</th><th>State</th><th>Device</th><th>Node</th><th>Expires</th><th></th></tr></thead><tbody>
${tokenRows}
</tbody></table>` : `<p class="empty">No enrollment tokens yet.</p>`}
${openRows ? `<h2>Open enrollments (code compare)</h2>
<table><thead><tr><th>Device</th><th>Expires</th><th></th></tr></thead><tbody>${openRows}</tbody></table>` : ""}
<h2>Nodes</h2>
${data.nodes.length ? `<table><thead><tr><th>Node</th><th>State</th><th>Last poll</th><th></th></tr></thead><tbody>${nodeRows}</tbody></table>` : `<p class="empty">No nodes yet.</p>`}
<h2>Credentials</h2>
<ul>
<li><b>Humans</b> sign in with forwarded identity (OAuth / platform SSO) or a browser session; the session cookie holds a derived value, never the admin token.</li>
<li><b>Workers</b> hold an enrollment token until approval, then a per-node scoped bearer (<code>uw_node_…</code>) that can only poll, heartbeat and report its own jobs — revocable per node, rotated every 30 days.</li>
<li><b>Agents</b> launched on a worker get a per-job scoped token (<code>uw_worker_…</code>) limited to their task.</li>
</ul>`);
}

async function handleFleetRequest(store: any, method: string, path: string, body: URLSearchParams, principal: string | undefined, ctx: FleetContext): Promise<DashboardResult> {
  const actor = principal ?? "dashboard";
  const page = async (extra: { minted?: any; notice?: string } = {}) => {
    const [tokens, nodes, enrollments, fleet] = await Promise.all([store.listNodeEnrollTokens(), store.listNodes(), store.listNodeEnrollments(), store.fleetStatus()]);
    return { html: renderFleetPage({ tokens, nodes, enrollments, fleet }, { ...ctx, ...extra }) };
  };
  if (method !== "POST") return path === "/fleet" ? page() : { error: "not found", status: 404 };
  if (ctx.adminConfigured === false) return { error: "Configure UNDERWRIGHT_TOKEN before administering nodes", status: 503 };
  const field = (k: string) => (body.get(k) ?? "").trim();
  if (path === "/fleet/tokens") {
    const label = field("label");
    if (!label) return { error: "label required", status: 400 };
    const allowed = body.getAll("task_type").filter(t => ["launch-agent", "provision", "install-harness", "run-script"].includes(t));
    const workspace_ids = field("workspace_ids").split(",").map(s => s.trim()).filter(Boolean);
    const hours = Number(field("ttl_hours") || 168);
    const minted = await store.mintNodeEnrollToken({
      label, ttl_seconds: Math.round((Number.isFinite(hours) ? hours : 168) * 3600),
      policy: { allowed_task_types: allowed.length ? allowed : ["launch-agent"], workspace_ids, repository_ids: [], allow_remote_config: false },
    }, actor);
    if (minted?.error) return { error: minted.error, status: minted.status_code ?? 400 };
    return page({ minted });
  }
  let m = path.match(/^\/fleet\/tokens\/([^/]+)\/revoke$/);
  if (m) {
    const r = await store.revokeNodeEnrollToken(safeDecode(m[1]) ?? "", actor);
    return r?.error ? { error: r.error, status: r.status_code ?? 400 } : { redirect: "/fleet" };
  }
  m = path.match(/^\/fleet\/enrollments\/([^/]+)\/(approve|reject)$/);
  if (m) {
    const id = safeDecode(m[1]) ?? "";
    if (m[2] === "reject") {
      const r = await store.rejectNodeEnrollment(id, actor);
      return r?.error ? { error: r.error, status: r.status_code ?? 400 } : { redirect: "/fleet" };
    }
    const tokens = await store.listNodeEnrollTokens();
    const linked = tokens.find((t: any) => t.enrollment_id === id && t.state === "pending");
    const policy = linked?.policy ?? { allowed_task_types: ["launch-agent"], workspace_ids: [], repository_ids: [], allow_remote_config: false };
    const r = await store.approveNodeEnrollment(id, linked ? "" : field("code"), policy, actor);
    return r?.error ? { error: r.error, status: r.status_code ?? 400 } : { redirect: "/fleet" };
  }
  m = path.match(/^\/fleet\/nodes\/([^/]+)\/(pause|drain|resume)$/);
  if (m) {
    const state = ({ pause: "paused", drain: "draining", resume: "running" } as Record<string, string>)[m[2]];
    const r = await store.setNodeOperationalState(safeDecode(m[1]) ?? "", { state, actor, reason: field("reason") });
    return r?.error ? { error: r.error, status: r.status_code ?? 400 } : { redirect: "/fleet" };
  }
  m = path.match(/^\/fleet\/nodes\/([^/]+)\/revoke$/);
  if (m) {
    const r = await store.revokeNode(safeDecode(m[1]) ?? "", actor);
    return r?.error ? { error: r.error, status: r.status_code ?? 400 } : { redirect: "/fleet" };
  }
  return { error: "unknown action", status: 404 };
}
