// gh-315: sprint-end slide deck + RAG status.
//
// Pipeline: the store computes the metrics engine twice (group_by actor and
// actor_day), freezes the result + goal verdict + RAG evaluation into a
// `closeout` snapshot (JSON), and renders the `deck` (self-contained HTML
// slides) from that snapshot. Both are stored as an immutable versioned pair.
//
// Traceability rule (AC numbers-traceable-to-metrics-engine): the template
// performs ZERO aggregation. Every number or identifier it prints goes
// through `v(path)`, which resolves a dotted path in the snapshot and emits
// `<span data-src="path">` — so each figure on a slide names the engine
// field it came from, and a test can re-resolve every one of them.

import { createHash } from "node:crypto";
import type { SprintMetricsResult } from "./sprint-metrics.js";
import type { SprintDeckPolicy } from "./policy.js";

export type GoalVerdict = "met" | "partially_met" | "missed";
export const GOAL_VERDICTS: readonly GoalVerdict[] = ["met", "partially_met", "missed"];
export type RagStatus = "green" | "yellow" | "red";

export interface VerdictRecord {
  verdict: GoalVerdict | null;
  note: string;
  by: string | null;
  at: string | null;
}

export interface RagReason {
  code: "goal_missed" | "goal_partially_met" | "no_commitment" | "below_yellow" | "below_green"
    | "evidence_gaps" | "unresolved_incidents" | "meets_green" | "verdict_not_recorded";
  effect: "red" | "yellow" | "none";
}

export interface RagResult {
  status: RagStatus;
  reasons: RagReason[];
  thresholds: SprintDeckPolicy["rag"];
}

/** Snapshot the deck is rendered from (the `closeout` artifact body). */
export interface SprintCloseout {
  schema: "underwright.sprint-closeout/v1";
  sprint_id: string;
  version: number;
  generated_at: string;
  generated_by: string;
  verdict: VerdictRecord;
  rag: RagResult;
  /** Engine output, group_by=actor (per-sprint breakdown + summary). */
  by_actor: SprintMetricsResult;
  /** Engine output, group_by=actor_day (per-day activity series). */
  by_actor_day: SprintMetricsResult;
}

/** RAG rules over engine numbers + the recorded human verdict. Comparisons
 *  only — no counting/summing (the engine already did that). */
export function evaluateRag(summary: SprintMetricsResult["summary"], verdict: GoalVerdict | null, policy: SprintDeckPolicy): RagResult {
  const t = policy.rag;
  const reasons: RagReason[] = [];
  let status: RagStatus = "green";
  const demote = (to: RagStatus) => {
    if (to === "red" || (to === "yellow" && status === "green")) status = to;
  };
  const ratio = summary.committed_closed_ratio;
  if (ratio === null) { reasons.push({ code: "no_commitment", effect: "yellow" }); demote("yellow"); }
  else if (ratio < t.yellow_min_closed_ratio) { reasons.push({ code: "below_yellow", effect: "red" }); demote("red"); }
  else if (ratio < t.green_min_closed_ratio) { reasons.push({ code: "below_green", effect: "yellow" }); demote("yellow"); }
  else reasons.push({ code: "meets_green", effect: "none" });
  if (t.green_requires_complete_evidence && summary.closed_without_validation.count > 0) {
    reasons.push({ code: "evidence_gaps", effect: "yellow" }); demote("yellow");
  }
  if (t.green_requires_no_unresolved_incidents && summary.unresolved_incidents > 0) {
    reasons.push({ code: "unresolved_incidents", effect: "yellow" }); demote("yellow");
  }
  if (verdict === "missed") { reasons.push({ code: "goal_missed", effect: "red" }); demote("red"); }
  else if (verdict === "partially_met") { reasons.push({ code: "goal_partially_met", effect: "yellow" }); demote("yellow"); }
  else if (verdict === null) reasons.push({ code: "verdict_not_recorded", effect: "none" });
  return { status, reasons, thresholds: { ...t } };
}

// ---------------------------------------------------------------------------
// Closeout assembly (shared by SqliteStore and PgStore)

export interface CloseSprintOptions {
  /** Human / closing-agent judgment of the sprint goal, recorded at close. */
  goal_verdict?: GoalVerdict;
  verdict_note?: string;
}

export interface SprintArtifactRow {
  kind: "closeout" | "deck";
  content_type: string;
  content: string;
  sha256: string;
}

export interface SprintArtifactMeta {
  sprint_id: string; kind: string; version: number; content_type: string;
  sha256: string; created_by: string; created_at: string;
}

export function validateCloseOptions(o: CloseSprintOptions | undefined): string | null {
  if (o?.goal_verdict !== undefined && !(GOAL_VERDICTS as readonly string[]).includes(o.goal_verdict)) {
    return `goal_verdict must be one of ${GOAL_VERDICTS.join(", ")}`;
  }
  if (o?.verdict_note !== undefined && o.goal_verdict === undefined) {
    return "verdict_note requires goal_verdict";
  }
  return null;
}

/** New verdict when one is supplied; otherwise carry the previous version's
 *  verdict forward (a correction must not silently drop the judgment). */
export function resolveVerdict(o: CloseSprintOptions | undefined, previous: VerdictRecord | null, actor: string, now: string): VerdictRecord {
  if (o?.goal_verdict) return { verdict: o.goal_verdict, note: o.verdict_note ?? "", by: actor, at: now };
  return previous ?? { verdict: null, note: "", by: null, at: null };
}

export function previousVerdict(closeoutJson: string | null | undefined): VerdictRecord | null {
  if (!closeoutJson) return null;
  try { return (JSON.parse(closeoutJson) as SprintCloseout).verdict ?? null; } catch { return null; }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function buildCloseout(a: {
  sprint_id: string; version: number; actor: string; now: string; verdict: VerdictRecord;
  by_actor: SprintMetricsResult; by_actor_day: SprintMetricsResult; policy: SprintDeckPolicy;
}): { closeout: SprintCloseout; rows: SprintArtifactRow[] } {
  const closeout: SprintCloseout = {
    schema: "underwright.sprint-closeout/v1",
    sprint_id: a.sprint_id,
    version: a.version,
    generated_at: a.now,
    generated_by: a.actor,
    verdict: a.verdict,
    rag: evaluateRag(a.by_actor.summary, a.verdict.verdict, a.policy),
    by_actor: a.by_actor,
    by_actor_day: a.by_actor_day,
  };
  const json = JSON.stringify(closeout, null, 2);
  const html = renderSprintDeck(closeout);
  return {
    closeout,
    rows: [
      { kind: "closeout", content_type: "application/json", content: json, sha256: sha256(json) },
      { kind: "deck", content_type: "text/html", content: html, sha256: sha256(html) },
    ],
  };
}

// ---------------------------------------------------------------------------
// Rendering

type Fmt = "int" | "num" | "pct" | "date" | "datetime" | "text";

const esc = (s: unknown) => String(s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Resolve `a.b[2].c` against an object. Exported for traceability tests. */
export function resolvePath(root: unknown, path: string): unknown {
  let cur: any = root;
  for (const part of path.replace(/\[(\d+)\]/g, ".$1").split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** Display formatting of a resolved value. Exported so tests can check that
 *  each `data-src` span shows exactly its resolved value. */
export function formatValue(value: unknown, fmt: Fmt): string {
  if (value === null || value === undefined) return "n/a";
  switch (fmt) {
    case "int": return String(Math.round(Number(value)));
    case "num": return String(Number(value));
    case "pct": return `${Math.round(Number(value) * 1000) / 10}%`;
    case "date": return String(value).slice(0, 10);
    case "datetime": return String(value).slice(0, 16).replace("T", " ");
    default: return String(value);
  }
}

const VERDICT_LABEL: Record<GoalVerdict, string> = { met: "Met", partially_met: "Partially met", missed: "Missed" };

export function renderSprintDeck(c: SprintCloseout): string {
  const v = (path: string, fmt: Fmt = "int", tag = "span") =>
    `<${tag} data-src="${esc(path)}" data-fmt="${fmt}">${esc(formatValue(resolvePath(c, path), fmt))}</${tag}>`;
  const ids = (path: string) => {
    const list = resolvePath(c, `${path}.task_ids`) as string[] | undefined;
    if (!list?.length) return `<p class="muted">None.</p>`;
    return `<ul class="ids">${list.map((_, i) => `<li>${v(`${path}.task_ids[${i}]`, "text")}</li>`).join("")}</ul>`;
  };
  const m = c.by_actor;
  const s = "by_actor.summary";
  const T = "rag.thresholds";

  const reasonText: Record<RagReason["code"], string> = {
    meets_green: `Committed items closed ${v(`${s}.committed_closed_ratio`, "pct")} ≥ green threshold ${v(`${T}.green_min_closed_ratio`, "pct")}.`,
    below_green: `Committed items closed ${v(`${s}.committed_closed_ratio`, "pct")} &lt; green threshold ${v(`${T}.green_min_closed_ratio`, "pct")}.`,
    below_yellow: `Committed items closed ${v(`${s}.committed_closed_ratio`, "pct")} &lt; yellow threshold ${v(`${T}.yellow_min_closed_ratio`, "pct")}.`,
    no_commitment: `No items were committed at sprint start.`,
    evidence_gaps: `${v(`${s}.closed_without_validation.count`)} closed item(s) have no passing validation evidence.`,
    unresolved_incidents: `${v(`${s}.unresolved_incidents`)} unresolved incident(s) (deploy failures / long-blocked items).`,
    goal_missed: `Sprint goal recorded as missed at close.`,
    goal_partially_met: `Sprint goal recorded as partially met at close.`,
    verdict_not_recorded: `No goal verdict was recorded at close — numbers only.`,
  };
  const reasons = c.rag.reasons.map(r =>
    `<li class="effect-${r.effect}">${reasonText[r.code]}</li>`).join("");

  const verdict = c.verdict.verdict
    ? `<span class="verdict verdict-${c.verdict.verdict}">${VERDICT_LABEL[c.verdict.verdict]}</span>`
    : `<span class="verdict verdict-none">Not recorded</span>`;
  const verdictBy = c.verdict.by ? ` — recorded by ${v("verdict.by", "text")} at ${v("verdict.at", "datetime")}` : "";
  const verdictNote = c.verdict.note ? `<blockquote>${v("verdict.note", "text")}</blockquote>` : "";

  // Per-actor breakdown (engine rows, group_by=actor).
  const actorRows = m.rows.map((_, i) => {
    const p = `by_actor.rows[${i}]`;
    return `<tr><td>${v(`${p}.person`, "text")}</td><td>${v(`${p}.actor`, "text")}</td><td>${v(`${p}.issues_closed`)}</td>`
      + `<td>${v(`${p}.estimate_units`, "num")}</td><td>${v(`${p}.prs_merged`)}</td><td>${v(`${p}.validations_passed`)}</td>`
      + `<td>${v(`${p}.validations_failed`)}</td><td>${v(`${p}.deploys`)}</td><td>${v(`${p}.issues_carried`)}</td></tr>`;
  }).join("");

  // Per-day activity series (engine rows, group_by=actor_day) — listed as-is.
  const dayRows = c.by_actor_day.rows.map((_, i) => {
    const p = `by_actor_day.rows[${i}]`;
    return `<tr><td>${v(`${p}.day`, "date")}</td><td>${v(`${p}.person`, "text")}</td><td>${v(`${p}.issues_closed`)}</td>`
      + `<td>${v(`${p}.estimate_units`, "num")}</td><td>${v(`${p}.claims_made`)}</td><td>${v(`${p}.validations_run`)}</td>`
      + `<td>${v(`${p}.issues_carried`)}</td></tr>`;
  }).join("");

  // Burndown SVG. Geometry is presentation only; every label is a data-src.
  const bd = m.summary.burndown;
  const W = 640, H = 260, PAD = 30;
  const yMax = Math.max(1, bd.length ? bd[bd.length - 1].scope : 0, m.summary.committed.count);
  const x = (i: number) => PAD + (bd.length > 1 ? (i * (W - 2 * PAD)) / (bd.length - 1) : 0);
  const y = (n: number) => H - PAD - (n * (H - 2 * PAD)) / yMax;
  const line = (key: "remaining" | "committed_remaining" | "ideal_remaining" | "scope", cls: string) =>
    `<polyline class="${cls}" fill="none" points="${bd.map((p, i) => `${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join(" ")}"/>`;
  const lastIdx = bd.length - 1;
  const burndownSvg = bd.length ? `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Burndown">
  <line class="axis" x1="${PAD}" y1="${H - PAD}" x2="${W - PAD}" y2="${H - PAD}"/>
  <line class="axis" x1="${PAD}" y1="${PAD}" x2="${PAD}" y2="${H - PAD}"/>
  ${line("scope", "scope")}${line("ideal_remaining", "ideal")}${line("committed_remaining", "committed")}${line("remaining", "remaining")}
  ${v(`${s}.burndown[0].day`, "date", "text").replace("<text", `<text x="${PAD}" y="${H - 8}"`)}
  ${v(`${s}.burndown[${lastIdx}].day`, "date", "text").replace("<text", `<text x="${W - PAD}" y="${H - 8}" text-anchor="end"`)}
  ${v(`${s}.burndown[${lastIdx}].scope`, "int", "text").replace("<text", `<text x="${W - PAD + 4}" y="${y(bd[lastIdx].scope) + 4}"`)}
</svg>
<p class="legend"><span class="k remaining"></span>Remaining (all) <span class="k committed"></span>Remaining (committed) <span class="k ideal"></span>Ideal <span class="k scope"></span>Scope (creep overlay)</p>
<p>Scope added mid-sprint: ${v(`${s}.added.count`)} item(s); removed: ${v(`${s}.removed.count`)}.</p>`
    : `<p class="muted">No burndown data (sprint window has no days).</p>`;

  const deployItems = m.summary.deploy_failures.items.map((_, i) => {
    const p = `${s}.deploy_failures.items[${i}]`;
    const resolved = m.summary.deploy_failures.items[i].resolved ? "resolved" : "unresolved";
    return `<li>${v(`${p}.task_id`, "text")} — ${v(`${p}.agent_id`, "text")} at ${v(`${p}.at`, "datetime")} (${resolved})</li>`;
  }).join("");
  const blockedItems = m.summary.long_blocked.items.map((_, i) => {
    const p = `${s}.long_blocked.items[${i}]`;
    const resolved = m.summary.long_blocked.items[i].resolved ? "resolved" : "unresolved";
    return `<li>${v(`${p}.task_id`, "text")} — blocked ${v(`${p}.hours`, "num")}h from ${v(`${p}.from`, "datetime")} (${resolved})</li>`;
  }).join("");

  const goal = m.sprint.goal ? v("by_actor.sprint.goal", "text") : `<span class="muted">No goal set.</span>`;

  const slides = [
    `<section class="slide title rag-${c.rag.status}">
  <h1>${v("by_actor.sprint.name", "text")}</h1>
  <p class="dates">${v("by_actor.window.start", "date")} → ${v("by_actor.window.end", "date")} · ${v(`${s}.duration_days`, "num")} days</p>
  <p class="goal">Goal: ${goal}</p>
  <p class="rag-badge rag-${c.rag.status}" data-rag="${c.rag.status}">Sprint health: ${c.rag.status.toUpperCase()}</p>
</section>`,
    `<section class="slide">
  <h2>Goal attainment</h2>
  <p class="big">${v(`${s}.committed_closed.count`)} of ${v(`${s}.committed.count`)} committed items closed (${v(`${s}.committed_closed_ratio`, "pct")})</p>
  <p>Goal verdict: ${verdict}${verdictBy}</p>${verdictNote}
  <h3>Why ${c.rag.status.toUpperCase()}</h3>
  <ul class="reasons">${reasons}</ul>
  <p class="muted">The verdict is a human/closing-agent judgment recorded at close; the numbers are computed by the metrics engine.</p>
</section>`,
    `<section class="slide">
  <h2>Headline stats</h2>
  <div class="stats">
    <div><b>${v("by_actor.totals.issues_closed")}</b>issues closed</div>
    <div><b>${v("by_actor.totals.estimate_units", "num")}</b>estimate units</div>
    <div><b>${v("by_actor.totals.prs_merged")}</b>PRs merged</div>
    <div><b>${v(`${s}.validation_pass_rate`, "pct")}</b>validation pass rate (${v("by_actor.totals.validations_passed")}/${v("by_actor.totals.validations_run")})</div>
    <div><b>${v("by_actor.totals.deploys")}</b>deploys</div>
  </div>
</section>`,
    `<section class="slide">
  <h2>Per-developer / per-agent</h2>
  <table><thead><tr><th>Person</th><th>Agent</th><th>Closed</th><th>Units</th><th>PRs</th><th>Val. pass</th><th>Val. fail</th><th>Deploys</th><th>Carried</th></tr></thead>
  <tbody>${actorRows}</tbody></table>
</section>`,
    `<section class="slide">
  <h2>Daily activity</h2>
  <table class="compact"><thead><tr><th>Day</th><th>Person</th><th>Closed</th><th>Units</th><th>Claims</th><th>Validations</th><th>Carried</th></tr></thead>
  <tbody>${dayRows}</tbody></table>
</section>`,
    `<section class="slide">
  <h2>Burndown</h2>
  ${burndownSvg}
</section>`,
    `<section class="slide">
  <h2>Carry-over &amp; coverage gaps</h2>
  <h3>Carried over (${v(`${s}.carried.count`)})</h3>${ids(`${s}.carried`)}
  <h3>Closed without passing validation (${v(`${s}.closed_without_validation.count`)})</h3>${ids(`${s}.closed_without_validation`)}
</section>`,
    `<section class="slide">
  <h2>Incidents</h2>
  <h3>Deploy failures (${v(`${s}.deploy_failures.count`)}, unresolved ${v(`${s}.deploy_failures.unresolved_count`)})</h3>
  ${deployItems ? `<ul>${deployItems}</ul>` : `<p class="muted">None.</p>`}
  <h3>Long-blocked items ≥ ${v(`${s}.long_blocked.threshold_hours`, "num")}h (${v(`${s}.long_blocked.count`)}, unresolved ${v(`${s}.long_blocked.unresolved_count`)})</h3>
  ${blockedItems ? `<ul>${blockedItems}</ul>` : `<p class="muted">None.</p>`}
</section>`,
  ];

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="generator" content="underwright sprint-deck v1">
<meta name="underwright:sprint" content="${esc(c.sprint_id)}">
<meta name="underwright:version" content="${esc(c.version)}">
<title>${esc(m.sprint.name)} — sprint review</title>
<style>${DECK_CSS}</style></head>
<body>
${slides.join("\n")}
<footer>Generated ${v("generated_at", "datetime")} by ${v("generated_by", "text")} · version ${v("version")} · every figure carries a data-src path into the closeout snapshot</footer>
<script>${DECK_JS}</script>
</body></html>
`;
}

const DECK_CSS = `
:root{--green:#1f8a4c;--yellow:#c79100;--red:#c62828;--ink:#1d2330;--muted:#6b7280}
*{box-sizing:border-box}body{margin:0;font:18px/1.45 system-ui,sans-serif;color:var(--ink);background:#eef0f4}
.slide{width:min(1024px,100vw);min-height:min(640px,100vh);margin:24px auto;padding:40px 56px;background:#fff;border-radius:8px;box-shadow:0 2px 10px #0002;page-break-after:always;break-after:page}
.slide.title{display:flex;flex-direction:column;justify-content:center;border-top:14px solid var(--muted)}
.slide.title.rag-green{border-color:var(--green)}.slide.title.rag-yellow{border-color:var(--yellow)}.slide.title.rag-red{border-color:var(--red)}
h1{font-size:44px;margin:0 0 8px}h2{margin-top:0}.muted{color:var(--muted)}.big{font-size:28px}
.rag-badge{display:inline-block;align-self:flex-start;padding:6px 16px;border-radius:999px;color:#fff;font-weight:700}
.rag-badge.rag-green{background:var(--green)}.rag-badge.rag-yellow{background:var(--yellow)}.rag-badge.rag-red{background:var(--red)}
.verdict{font-weight:700;padding:2px 10px;border-radius:6px;color:#fff;background:var(--muted)}
.verdict-met{background:var(--green)}.verdict-partially_met{background:var(--yellow)}.verdict-missed{background:var(--red)}
.reasons .effect-red{color:var(--red)}.reasons .effect-yellow{color:#8a6500}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}.stats div{padding:16px;border:1px solid #ddd;border-radius:8px}
.stats b{display:block;font-size:36px}
table{border-collapse:collapse;width:100%;font-size:15px}th,td{border-bottom:1px solid #e5e7eb;padding:4px 8px;text-align:left}
table.compact{font-size:13px}
svg{width:100%;height:auto}svg .axis{stroke:#9ca3af}svg polyline{stroke-width:2.5}
svg .remaining,.k.remaining{stroke:#2563eb;background:#2563eb}svg .committed,.k.committed{stroke:#16a34a;background:#16a34a}
svg .ideal,.k.ideal{stroke:#9ca3af;stroke-dasharray:6 4;background:#9ca3af}svg .scope,.k.scope{stroke:#dc2626;background:#dc2626}
svg text{font-size:12px;fill:var(--muted)}
.legend .k{display:inline-block;width:14px;height:4px;margin:0 6px 3px 14px}
footer{text-align:center;color:var(--muted);font-size:12px;padding:12px}
@media print{body{background:#fff}.slide{box-shadow:none;margin:0;border-radius:0}}
`;

const DECK_JS = `document.addEventListener("keydown",function(e){var s=[].slice.call(document.querySelectorAll(".slide"));`
  + `var y=window.scrollY,i=s.findIndex(function(el){return el.offsetTop>y+5});`
  + `if(e.key==="ArrowRight"||e.key==="PageDown"||e.key===" "){if(i>=0){s[i].scrollIntoView();e.preventDefault()}}`
  + `else if(e.key==="ArrowLeft"||e.key==="PageUp"){var p=s.filter(function(el){return el.offsetTop<y-5}).pop();if(p){p.scrollIntoView();e.preventDefault()}}});`;
