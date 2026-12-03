// Board dashboard: server-rendered HTML, no dependencies, no client JS required.
// Auto-refreshes with a meta refresh so it works in any browser without assets.
// Responsive: on phones/tablets tables collapse into labelled cards (MOBILE_CSS).
import { createHash, timingSafeEqual } from "node:crypto";
import type { SprintRollupResult } from "./sprint-rollup.js";
import { pickSprint } from "./sprint-rollup.js";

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

/** Dependency-blocked tasks and escalation artifacts (kind blocked) share one highlight. */
function isBlockedTask(task: any): boolean {
  return task?.status === "blocked" || Number(task?.blocked_artifacts) > 0;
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
export function renderDashboard(data: DashboardData, opts: { refreshSeconds?: number; tasks?: { query: TaskListQuery; token?: string } } = {}): string {
  const refresh = opts.refreshSeconds ?? 5;
  const allTasks = data.tasks ?? [];
  // Filter/sort controls are shown only when a task query is supplied (the /board route does).
  const tasks = opts.tasks ? filterSortTasks(allTasks, opts.tasks.query) : allTasks;
  const escalations = tasks.filter((task) => Number(task.blocked_artifacts) > 0);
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
<title>Underwright board</title>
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
${MOBILE_CSS}
</style>
</head>
<body>
<main>
<header>
<h1>Underwright board</h1>
<p class="meta">read-only · auto-refresh ${refresh}s · rendered ${escapeHtml(new Date().toISOString())}</p>
</header>
<p class="meta">jobs: ${escapeHtml(jobSummary)} · tasks: ${tasks.length} · active locks: ${locks.length} · nodes: ${nodes.length}</p>
${statusPanes(allTasks, jobs)}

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

// ---------- Sprint view (gh-312) ----------
// A read-only projection of sprint_rollup(). The renderer does NO aggregation:
// every number it prints is a field of the rollup result and carries
// data-src="<json path>" so it can be traced back to (and tested against) the
// query. Chart geometry (pixel scaling) is presentation, not aggregation.

const SPRINT_CSS = `
.sprint-banner{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
.kpi{flex:1 1 120px;padding:10px 12px;background:#151922;border:1px solid #232a36;border-top:3px solid #334155}
.kpi b{display:block;font-size:22px;color:#e2e8f0}.kpi span{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#8b95a5}
.kpi-warn{border-top-color:#f6c27a}.kpi-bad{border-top-color:#f87171}
.badge{display:inline-block;margin-left:4px;padding:0 6px;border-radius:999px;font-size:11px;letter-spacing:.04em;text-transform:uppercase;border:1px solid #334155}
tr.sprint-blocked{background:#3a1d1d}tr.sprint-blocked td{color:#fca5a5}
.badge-blocked{border-color:#dc2626;color:#fca5a5}
tr.sprint-stale{background:#2e2a14}tr.sprint-stale td{color:#fde68a}
.badge-stale{border-color:#ca8a04;color:#fde68a;border-style:dashed}
.badge-creep{border-color:#7c3aed;color:#c4b5fd}
tr.sprint-removed td{color:#566070;text-decoration:line-through}
tr.sprint-done td{color:#86efac}
.burndown{background:#151922;border:1px solid #232a36;max-width:760px}
.burndown text{fill:#8b95a5;font-size:10px}
.legend span{margin-right:12px;font-size:11px}`;

const src = (path: string, value: unknown) => `<span data-src="${escapeHtml(path)}">${escapeHtml(value ?? "—")}</span>`;

/** Inline SVG burndown: remaining (solid), scope (thin), ideal (dashed). */
export function renderBurndownSvg(points: SprintRollupResult["burndown"]): string {
  if (!points.length) return `<p class="empty">no burndown yet — sprint has no start or no members</p>`;
  const W = 720, H = 220, L = 36, R = 12, T = 12, B = 28;
  const top = Math.max(1, ...points.map(p => Math.max(p.scope, p.ideal ?? 0)));
  const x = (i: number) => L + (points.length === 1 ? 0 : (i * (W - L - R)) / (points.length - 1));
  const y = (v: number) => T + (H - T - B) * (1 - v / top);
  const line = (vals: (number | null)[]) => vals.map((v, i) => v === null ? "" : `${x(i).toFixed(1)},${y(v).toFixed(1)}`).filter(Boolean).join(" ");
  const dots = points.map((p, i) =>
    `<circle class="bd-remaining" cx="${x(i).toFixed(1)}" cy="${y(p.remaining).toFixed(1)}" r="3" fill="#7dd3fc" data-day="${escapeHtml(p.day)}" data-src="burndown[${i}].remaining" data-value="${p.remaining}"><title>${escapeHtml(p.day)}: ${p.remaining} remaining / ${p.scope} scope (+${p.added} −${p.removed}, ${p.completed} done)</title></circle>`).join("");
  const labels = points.map((p, i) => (i === 0 || i === points.length - 1 || points.length <= 14)
    ? `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">${escapeHtml(p.day.slice(5))}</text>` : "").join("");
  const ideal = points.some(p => p.ideal !== null)
    ? `<polyline class="bd-ideal" fill="none" stroke="#4b5563" stroke-dasharray="4 4" points="${line(points.map(p => p.ideal))}"/>` : "";
  return `<svg class="burndown" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Sprint burndown">
<line x1="${L}" y1="${y(0)}" x2="${W - R}" y2="${y(0)}" stroke="#334155"/>
<text x="4" y="${y(top) + 4}">${top}</text><text x="4" y="${y(0) + 4}">0</text>
${ideal}
<polyline class="bd-scope" fill="none" stroke="#a78bfa" stroke-width="1" points="${line(points.map(p => p.scope))}"/>
<polyline class="bd-remaining" fill="none" stroke="#7dd3fc" stroke-width="2" points="${line(points.map(p => p.remaining))}"/>
${dots}${labels}</svg>
<div class="legend"><span style="color:#7dd3fc">━ remaining</span><span style="color:#a78bfa">─ scope</span><span style="color:#6b7280">┅ ideal</span></div>`;
}

export function renderSprintPage(rollup: SprintRollupResult | null, sprints: any[], opts: { token?: string } = {}): string {
  const t = opts.token;
  const nav = `<nav><a href="/board${tok(t)}">← board</a> · <a href="/chat${tok(t)}">chat</a> · <a href="/inbox/human${tok(t)}">inbox</a></nav>`;
  const others = sprints.length
    ? `<h2>Sprints</h2><table><thead><tr><th>Sprint</th><th>Status</th><th>Starts</th><th>Ends</th></tr></thead><tbody>${sprints.map((sp: any) =>
      `<tr><td data-label="Sprint"><a href="/sprint/${encodeURIComponent(sp.id)}${tok(t)}">${escapeHtml(sp.name)}</a> <code>${escapeHtml(sp.id)}</code></td><td data-label="Status">${escapeHtml(sp.status)}</td><td data-label="Starts">${escapeHtml(sp.starts_at ?? "—")}</td><td data-label="Ends">${escapeHtml(sp.ends_at ?? "—")}</td></tr>`).join("")}</tbody></table>`
    : "";
  if (!rollup) {
    return shell("Sprint", `${nav}<h1>Sprint</h1><p class="empty">No sprints yet — create one with the <code>create_sprint</code> MCP tool.</p>${others}`, { head: `<style>${SPRINT_CSS}</style>` });
  }
  const r = rollup, s = r.summary;
  const notice = r.sprint.status === "active" ? ""
    : `<p class="meta">No active sprint — showing ${r.sprint.status === "planned" ? "the planned sprint" : "the last closed sprint"}.</p>`;
  const kpi = (label: string, path: string, value: unknown, cls = "") =>
    `<div class="kpi${cls ? ` ${cls}` : ""}"><b data-src="${escapeHtml(path)}">${escapeHtml(value ?? "—")}</b><span>${escapeHtml(label)}</span></div>`;
  const banner = `<div class="sprint-banner">
${kpi("complete %", "summary.completion_pct", s.completion_pct)}
${kpi("done", "summary.done", s.done)}
${kpi("remaining", "summary.remaining", s.remaining)}
${kpi("scope", "summary.scope", s.scope)}
${kpi("days remaining", "summary.days_remaining", s.days_remaining)}
${kpi("blocked", "summary.blocked", s.blocked, s.blocked ? "kpi-bad" : "")}
${kpi("stale", "summary.stale", s.stale, s.stale ? "kpi-warn" : "")}
${kpi("added after start", "scope_creep.added_after_activation", r.scope_creep.added_after_activation, r.scope_creep.added_after_activation ? "kpi-warn" : "")}
${kpi("evidence coverage %", "summary.evidence_pct", s.evidence_pct)}
</div>`;
  const rows = r.items.map((it, i) => {
    const p = (f: string) => `items[${i}].${f}`;
    const cls = !it.member ? "sprint-removed" : it.blocked ? "sprint-blocked" : it.stale ? "sprint-stale" : it.status === "done" ? "sprint-done" : "";
    const badges = [
      it.blocked ? `<span class="badge badge-blocked">blocked</span>` : "",
      it.stale ? `<span class="badge badge-stale">${it.claim_stale ? "stale claim" : "stale"}</span>` : "",
      it.added_after_activation ? `<span class="badge badge-creep">added mid-sprint</span>` : "",
      !it.member ? `<span class="badge">removed</span>` : "",
    ].join("");
    const claim = it.claim_holder
      ? `${escapeHtml(it.claim_holder)}${it.claim_lease_expires ? ` <span class="meta">lease ${escapeHtml(it.claim_lease_expires)}</span>` : ""}`
      : `<span class="empty">unclaimed</span>`;
    return `<tr class="${cls}" data-task="${escapeHtml(it.task_id)}"><td data-label="Task"><a href="/task/${encodeURIComponent(it.task_id)}${tok(t)}"><code>${escapeHtml(it.task_id)}</code></a> ${escapeHtml(it.title)}${badges}</td>`
      + `<td data-label="Status">${escapeHtml(it.status)}</td><td data-label="Claim">${claim}</td>`
      + `<td data-label="Idle (h)">${src(p("idle_hours"), it.idle_hours)}</td>`
      + `<td data-label="Evidence">${src(p("ac_covered"), it.ac_covered)}/${src(p("ac_total"), it.ac_total)} AC · ${src(p("evidence_pct"), it.evidence_pct)}%</td>`
      + `<td data-label="Added">${escapeHtml(it.added_at)}${it.removed_at ? ` → ${escapeHtml(it.removed_at)}` : ""}</td></tr>`;
  }).join("\n");
  const links = r.artifacts.length
    ? `<ul>${r.artifacts.map(a => `<li><a href="/task/${encodeURIComponent(a.task_id)}${tok(t)}">${escapeHtml(a.title || a.kind)}</a> <span class="meta">${escapeHtml(a.kind)} · ${escapeHtml(a.task_id)} · ${escapeHtml(a.created_at)}</span></li>`).join("")}</ul>`
    : `<p class="empty">no planning / closeout artifacts on member tasks</p>`;
  const jsonHref = `/sprint/${encodeURIComponent(r.sprint.id)}.json${qs({ as_of: undefined }, t)}`;
  return shell(`Sprint ${r.sprint.name}`, `${nav}
<h1>${escapeHtml(r.sprint.name)} <span class="badge">${escapeHtml(r.sprint.status)}</span></h1>
<p class="meta"><code>${escapeHtml(r.sprint.id)}</code> · ${escapeHtml(r.sprint.starts_at ?? "not started")} → ${escapeHtml(r.sprint.ends_at ?? "open-ended")} · day ${src("summary.days_elapsed", r.summary.days_elapsed)} of ${src("summary.days_total", r.summary.days_total)}</p>
<p>${escapeHtml(r.sprint.goal || "")}</p>
${notice}
${banner}
<h2>Burndown</h2>
${renderBurndownSvg(r.burndown)}
<h2>Scope changes</h2>
<p>${src("scope_creep.added_after_activation", r.scope_creep.added_after_activation)} added after activation${r.scope_creep.task_ids.length ? ` (${r.scope_creep.task_ids.map(id => `<code>${escapeHtml(id)}</code>`).join(", ")})` : ""} · ${src("scope_creep.removed", r.scope_creep.removed)} removed</p>
<h2>Items <span class="meta">${src("items.length", r.items.length)}</span></h2>
<table><thead><tr><th>Task</th><th>Status</th><th>Claim</th><th>Idle (h)</th><th>Evidence</th><th>Membership</th></tr></thead><tbody>
${rows || '<tr><td class="empty" colspan="6">no members</td></tr>'}
</tbody></table>
<h2>Planning / closeout</h2>
${links}
${others}
<p class="meta">Every number above is a field of <code>sprint_rollup(${escapeHtml(r.sprint.id)}, as_of=${escapeHtml(r.as_of)})</code> — <a href="${jsonHref}">raw JSON</a>. Stale = no activity for ${src("stale_hours", r.stale_hours)}h or an expired claim lease.</p>`,
    { head: `<style>${SPRINT_CSS}</style>` });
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
  if (sameSecret(readCookie(headers.cookie, SESSION_COOKIE), token)) return { ok: true, via: "cookie" };
  return { ok: false };
}

/** Set-Cookie value for a dashboard session. `secure` when served over HTTPS (directly or via proxy). */
export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE}${secure ? "; Secure" : ""}`;
}

export interface DashboardResult { html?: string; json?: unknown; redirect?: string; error?: string; status?: number }

const validAgent = (s: string | undefined): s is string => Boolean(s) && s!.length <= MAX_AGENT_ID;
const safeDecode = (s: string): string | undefined => { try { return decodeURIComponent(s); } catch { return undefined; } };

/** Interactive dashboard router. Returns {html} or {redirect}; errors as {error,status}. */
export async function handleDashboardRequest(store: any, method: string, url: URL, body: URLSearchParams, token?: string, principal?: string): Promise<DashboardResult> {
  const path = url.pathname;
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
  if (path === "/" || path === "/board") {
    const data = await store.dashboard();
    const html = renderDashboard(data, {
      refreshSeconds: Number(url.searchParams.get("refresh") ?? 15),
      tasks: { query: parseTaskQuery(url), token },
    })
      .replace("<main>", `<main>
<nav><a href="/sprint${tok(token)}">sprint</a> · <a href="/chat${tok(token)}">chat</a> · <a href="/inbox/${encodeURIComponent(principal ?? DEFAULT_OPERATOR)}${tok(token)}">inbox</a>${principal ? ` · signed in as ${escapeHtml(principal)}` : ""}</nav>`)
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
  const sm = path.match(/^\/sprint(?:\/([^/]+?))?(\.json)?\/?$/);
  if (sm) {
    const sprints: any[] = await store.listSprints();
    const id = sm[1] ? safeDecode(sm[1]) : pickSprint(sprints)?.id;
    if (!id) return sm[2] ? { error: "no sprints", status: 404 } : { html: renderSprintPage(null, sprints, { token }) };
    const asOf = url.searchParams.get("as_of") ?? undefined;
    const staleHours = Number(url.searchParams.get("stale_hours")) || undefined;
    const rollup = await store.sprintRollup(id, { as_of: asOf, stale_hours: staleHours });
    if (!rollup || "error" in rollup) return { error: rollup?.error ?? "sprint not found", status: 404 };
    if (sm[2]) return { json: rollup };
    return { html: renderSprintPage(rollup, sprints, { token }) };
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
