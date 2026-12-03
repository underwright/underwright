// gh-316: quality-over-time metrics — defect lineage, reopen debits,
// time-to-discovery, and the sprint-deck quality section.
//
// Sprint identity: until the sprint system (gh-303) lands, a task's `cluster`
// field is the sprint/grouping label (set from `cluster:` labels by github
// sync). Metrics group confirmed quality marks on `sprint` — the cluster
// snapshotted at mark time.
//
// Trust model: task_links rows carry provenance ('human-attested' |
// 'gh-reference' | 'inferred') and status ('suggested' | 'confirmed' |
// 'rejected'). Only confirmed links and reopens produce quality_marks —
// unconfirmed inference is visible but never counted.

import { normalizeTimestamp } from "./digest.js";

export type DefectProvenance = "human-attested" | "gh-reference" | "inferred";
export const DEFECT_PROVENANCES: readonly string[] = ["human-attested", "gh-reference", "inferred"];
export type LinkStatus = "suggested" | "confirmed" | "rejected";
export type MarkClassification = "quality_debit" | "scope_expansion";
export const MARK_CLASSIFICATIONS: readonly string[] = ["quality_debit", "scope_expansion"];

/** Issue-body phrases that attest a defect's origin, e.g. "introduced by
 *  #123", "regression from #123". Parsed by github sync into gh-reference
 *  links against the gh-<n> task. */
export const DEFECT_REF_PATTERN =
  /(?:introduced by|regression (?:from|of)|regresses|caused by|broke(?:n)? by|regression in)\s+#(\d+)/gi;

/** Task id for a GitHub issue reference. */
export function ghTaskId(issueNumber: number | string): string {
  return `gh-${issueNumber}`;
}

/** Extract `gh-<n>` target ids referenced as defect origins in free text. */
export function defectRefsIn(text: string | null | undefined): { targetId: string; match: string }[] {
  if (!text) return [];
  const out: { targetId: string; match: string }[] = [];
  for (const m of text.matchAll(DEFECT_REF_PATTERN)) {
    out.push({ targetId: ghTaskId(m[1]), match: m[0] });
  }
  return out;
}

// ---------- inference hints ----------
// Heuristic suggestions only — these write status='suggested' links and never
// marks. A candidate must be temporally adjacent (closed within the window
// before the defect was filed) AND share context: overlapping ownership paths
// or the same sprint/cluster.

export interface InferenceTask {
  id: string;
  status: string;
  cluster?: string | null;
  ownership?: unknown;
  created_at?: unknown;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_INFER_WINDOW_DAYS = 14;
export const DEFAULT_INFER_MAX = 5;

function ownershipPaths(ownership: unknown): string[] {
  if (typeof ownership === "string") {
    try { ownership = JSON.parse(ownership); } catch { return []; }
  }
  const paths = (ownership as any)?.paths;
  return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [];
}

/** Strip glob suffixes so 'src/api/**' and 'src/api/users.ts' share a prefix. */
function pathStem(p: string): string {
  return p.replace(/\*+/g, "").replace(/\/+$/, "");
}

export function pathsOverlap(a: string, b: string): boolean {
  const sa = pathStem(a), sb = pathStem(b);
  if (!sa || !sb) return false;
  return sa === sb || sa.startsWith(sb + "/") || sb.startsWith(sa + "/");
}

/** Suggest origin tasks for a defect: done tasks that share an ownership-path
 *  stem or the same non-empty cluster, closed within `windowDays` before the
 *  defect was filed. Returns at most `max` ids, most relevant first. */
export function inferDefectOrigins(
  defect: InferenceTask,
  candidates: InferenceTask[],
  closedAt: ReadonlyMap<string, number>,
  opts: { windowDays?: number; max?: number } = {},
): string[] {
  const windowMs = (opts.windowDays ?? DEFAULT_INFER_WINDOW_DAYS) * DAY_MS;
  const max = opts.max ?? DEFAULT_INFER_MAX;
  const filedAt = Date.parse(normalizeTimestamp(defect.created_at) ?? "") || Date.now();
  const defectPaths = ownershipPaths(defect.ownership);
  const scored: { id: string; closed: number }[] = [];
  for (const c of candidates) {
    if (c.id === defect.id || c.status !== "done") continue;
    const closed = closedAt.get(c.id);
    if (!closed || closed > filedAt || filedAt - closed > windowMs) continue;
    const sharedCluster = defect.cluster && c.cluster && defect.cluster === c.cluster;
    const sharedPath = defectPaths.some((p) =>
      ownershipPaths(c.ownership).some((q) => pathsOverlap(p, q)));
    if (!sharedCluster && !sharedPath) continue;
    scored.push({ id: c.id, closed });
  }
  return scored.sort((a, b) => b.closed - a.closed).slice(0, max).map((s) => s.id);
}

// ---------- metrics ----------

export interface QualityTaskRow {
  id: string;
  status: string;
  cluster?: string | null;
  created_by?: string | null;
  created_at?: unknown;
}

export interface QualityMarkRow {
  id: string;
  task_id: string;
  kind: "reopen" | "defect";
  classification: MarkClassification;
  sprint: string;
  curator: string;
  agent_id: string;
  source_task_id: string | null;
  closed_at: string | null;
  escaped: number;
  detail: string;
  created_by: string;
  created_at: string;
}

export interface TaskLinkRow {
  task_id: string;
  target_id: string;
  type: string;
  provenance: DefectProvenance;
  status: LinkStatus;
  confirmed_by: string | null;
  confirmed_at: string | null;
  detail: string;
  created_by: string;
  created_at: string;
}

/** Task lifecycle event rows the report needs for shipped-by attribution and
 *  close timestamps: actions 'completed', 'status:done', 'claimed'. */
export interface QualityEventRow {
  entity_id: string;
  action: string;
  actor: string;
  created_at: unknown;
}

export interface SprintQuality {
  sprint: string;
  items_closed: number;
  defects_injected: number;
  reopens: number;
  injection_rate: number | null;
  reopen_rate: number | null;
}

export interface QualityReport {
  generated_at: string;
  by_sprint: SprintQuality[];
  injection_trend: { sprint: string; injection_rate: number | null; defects: number; items_closed: number }[];
  reopen_rate: {
    by_sprint: Record<string, number>;
    by_curator: Record<string, number>;
    by_agent: Record<string, number>;
  };
  time_to_discovery_days: { count: number; mean: number | null; p50: number | null; max: number | null };
  escapes: {
    escaped: number;
    caught: number;
    top: { mark_id: string; task_id: string; defect: string | null; kind: string; ttd_days: number | null; discovered_at: string }[];
  };
  suggested_links: { task_id: string; target_id: string; provenance: string; created_by: string; created_at: string }[];
  excluded_marks: { scope_expansion: number };
  totals: { marks: number; defects: number; reopens: number; confirmed_links: number; suggested_links: number };
}

const UNSPRINTED = "(unsprinted)";

const rate = (num: number, den: number): number | null => (den > 0 ? num / den : null);

/** Latest 'completed'/'status:done' timestamp and the shipped-by agent per
 *  task: the completing actor when it is a real agent, else the last claimer. */
export function attributionFromEvents(events: QualityEventRow[]): Map<string, { closed_at: string; agent: string | null }> {
  const done = new Map<string, { closed_at: string; actor: string }>();
  const lastClaim = new Map<string, string>();
  const sorted = [...events].sort((a, b) => {
    const ta = Date.parse(normalizeTimestamp(a.created_at) ?? "") || 0;
    const tb = Date.parse(normalizeTimestamp(b.created_at) ?? "") || 0;
    return ta - tb;
  });
  for (const e of sorted) {
    if (e.action === "claimed") lastClaim.set(e.entity_id, e.actor);
    else if (e.action === "completed" || e.action === "status:done") {
      const iso = normalizeTimestamp(e.created_at);
      if (iso) done.set(e.entity_id, { closed_at: iso, actor: e.actor });
    }
  }
  const out = new Map<string, { closed_at: string; agent: string | null }>();
  for (const [id, d] of done) {
    out.set(id, { closed_at: d.closed_at, agent: isHumanish(d.actor) ? d.actor : lastClaim.get(id) ?? d.actor });
  }
  return out;
}

/** Sync/system actors record close events but are not the shipper. */
function isHumanish(actor: string): boolean {
  return !/^(github-|underwright|sync|lease-sweeper|rubric|dispatch|automerge|sweeper|admin|human$)/.test(actor ?? "");
}

function percentile(sortedNums: number[], p: number): number | null {
  if (!sortedNums.length) return null;
  const idx = Math.min(sortedNums.length - 1, Math.floor((p / 100) * sortedNums.length));
  return sortedNums[idx];
}

/** Aggregate quality marks + confirmed links into per-sprint and per-actor
 *  metrics. `tasks` supplies sprint membership and close denominators; `events`
 *  supplies shipped-by attribution for the reopen-rate denominators. */
export function buildQualityReport(input: {
  tasks: QualityTaskRow[];
  marks: QualityMarkRow[];
  links: TaskLinkRow[];
  events: QualityEventRow[];
  now?: number;
}): QualityReport {
  const attribution = attributionFromEvents(input.events);
  const debits = input.marks.filter((m) => m.classification === "quality_debit");
  const scopeExpansions = input.marks.length - debits.length;

  const closedBySprint = new Map<string, number>();
  const closedByCurator = new Map<string, number>();
  const closedByAgent = new Map<string, number>();
  for (const t of input.tasks) {
    const closed = attribution.get(t.id);
    if (!closed && t.status !== "done") continue;
    const sprint = t.cluster || UNSPRINTED;
    closedBySprint.set(sprint, (closedBySprint.get(sprint) ?? 0) + 1);
    if (t.created_by) closedByCurator.set(t.created_by, (closedByCurator.get(t.created_by) ?? 0) + 1);
    const agent = closed?.agent;
    if (agent) closedByAgent.set(agent, (closedByAgent.get(agent) ?? 0) + 1);
  }

  const perSprint = new Map<string, { defects: number; reopens: number }>();
  const reopensByCurator = new Map<string, number>();
  const reopensByAgent = new Map<string, number>();
  const ttdDays: number[] = [];
  const escapedRows: QualityReport["escapes"]["top"] = [];
  let escaped = 0, caught = 0;

  for (const m of debits) {
    const sprint = m.sprint || UNSPRINTED;
    const bucket = perSprint.get(sprint) ?? { defects: 0, reopens: 0 };
    if (m.kind === "defect") bucket.defects++;
    else bucket.reopens++;
    perSprint.set(sprint, bucket);

    if (m.kind === "reopen") {
      if (m.curator) reopensByCurator.set(m.curator, (reopensByCurator.get(m.curator) ?? 0) + 1);
      if (m.agent_id) reopensByAgent.set(m.agent_id, (reopensByAgent.get(m.agent_id) ?? 0) + 1);
    }

    const closedMs = m.closed_at ? Date.parse(m.closed_at) : NaN;
    const markMs = Date.parse(normalizeTimestamp(m.created_at) ?? "");
    const ttd = Number.isFinite(closedMs) && Number.isFinite(markMs)
      ? (markMs - closedMs) / DAY_MS
      : null;
    if (ttd !== null && ttd >= 0) ttdDays.push(ttd);

    if (Number(m.escaped)) {
      escaped++;
      escapedRows.push({
        mark_id: m.id, task_id: m.task_id, defect: m.source_task_id, kind: m.kind,
        ttd_days: ttd, discovered_at: normalizeTimestamp(m.created_at) ?? m.created_at,
      });
    } else {
      caught++;
    }
  }

  const by_sprint: SprintQuality[] = [...new Set([...closedBySprint.keys(), ...perSprint.keys()])]
    .sort()
    .map((sprint) => {
      const marks = perSprint.get(sprint) ?? { defects: 0, reopens: 0 };
      const items = closedBySprint.get(sprint) ?? 0;
      return {
        sprint,
        items_closed: items,
        defects_injected: marks.defects,
        reopens: marks.reopens,
        injection_rate: rate(marks.defects, items),
        reopen_rate: rate(marks.reopens, items),
      };
    });

  escapedRows.sort((a, b) => (b.ttd_days ?? -1) - (a.ttd_days ?? -1));
  ttdDays.sort((a, b) => a - b);

  return {
    generated_at: new Date(input.now ?? Date.now()).toISOString(),
    by_sprint,
    injection_trend: by_sprint.map((s) => ({
      sprint: s.sprint, injection_rate: s.injection_rate, defects: s.defects_injected, items_closed: s.items_closed,
    })),
    reopen_rate: {
      by_sprint: Object.fromEntries(
        [...reopensBySprint(perSprint, closedBySprint)].map(([k, v]) => [k, v])),
      by_curator: Object.fromEntries(
        [...reopensByCurator.entries()].map(([k, n]) => [k, rate(n, closedByCurator.get(k) ?? 0) ?? 0])),
      by_agent: Object.fromEntries(
        [...reopensByAgent.entries()].map(([k, n]) => [k, rate(n, closedByAgent.get(k) ?? 0) ?? 0])),
    },
    time_to_discovery_days: {
      count: ttdDays.length,
      mean: ttdDays.length ? ttdDays.reduce((a, b) => a + b, 0) / ttdDays.length : null,
      p50: percentile(ttdDays, 50),
      max: ttdDays.length ? ttdDays[ttdDays.length - 1] : null,
    },
    escapes: { escaped, caught, top: escapedRows.slice(0, 10) },
    suggested_links: input.links
      .filter((l) => l.status === "suggested")
      .map((l) => ({ task_id: l.task_id, target_id: l.target_id, provenance: l.provenance, created_by: l.created_by, created_at: normalizeTimestamp(l.created_at) ?? String(l.created_at ?? "") })),
    excluded_marks: { scope_expansion: scopeExpansions },
    totals: {
      marks: debits.length,
      defects: debits.filter((m) => m.kind === "defect").length,
      reopens: debits.filter((m) => m.kind === "reopen").length,
      confirmed_links: input.links.filter((l) => l.status === "confirmed").length,
      suggested_links: input.links.filter((l) => l.status === "suggested").length,
    },
  };
}

function* reopensBySprint(
  perSprint: Map<string, { defects: number; reopens: number }>,
  closedBySprint: Map<string, number>,
): Generator<[string, number]> {
  for (const [sprint, m] of perSprint) {
    yield [sprint, rate(m.reopens, closedBySprint.get(sprint) ?? 0) ?? 0];
  }
}

// ---------- sprint-deck section ----------

const pct = (r: number | null) => (r === null ? "—" : `${(r * 100).toFixed(1)}%`);
const days = (d: number | null) => (d === null ? "—" : `${d.toFixed(1)}d`);

/** Render the quality section for a sprint deck (gh-315 consumes this shape):
 *  injection-rate trend across sprints, reopen rate on separate
 *  curator/agent axes, time-to-discovery, top escaped defects, and the
 *  unconfirmed inferences that stay excluded. With `sprint` set the headline
 *  numbers scope to that sprint; the trend always spans all sprints. */
export function renderQualitySection(report: QualityReport, opts: { sprint?: string } = {}): string {
  const lines: string[] = [
    "## Quality",
    "",
    "| sprint | items closed | defects injected | injection rate | reopens | reopen rate |",
    "|--------|--------------|------------------|----------------|---------|-------------|",
  ];
  for (const t of report.injection_trend) {
    const sprintRow = report.by_sprint.find((s) => s.sprint === t.sprint);
    lines.push(`| ${t.sprint} | ${t.items_closed} | ${t.defects} | ${pct(t.injection_rate)} | ${sprintRow?.reopens ?? 0} | ${pct(report.reopen_rate.by_sprint[t.sprint] ?? null)} |`);
  }
  if (!report.injection_trend.length) lines.push("| — | 0 | 0 | — | 0 | — |");

  const headline = opts.sprint ? report.by_sprint.find((s) => s.sprint === opts.sprint) : undefined;
  if (opts.sprint) {
    lines.push("", `Sprint ${opts.sprint}: injection rate ${pct(headline?.injection_rate ?? null)}, reopen rate ${pct(headline?.reopen_rate ?? null)}.`);
  }

  const ttd = report.time_to_discovery_days;
  lines.push(
    "",
    `Time-to-discovery: ${ttd.count ? `p50 ${days(ttd.p50)} · mean ${days(ttd.mean)} · max ${days(ttd.max)}` : "no debits recorded"}`,
    `Escapes: ${report.escapes.escaped} found post-close · ${report.escapes.caught} caught in validation`,
  );

  const reopenAgents = Object.entries(report.reopen_rate.by_agent);
  const reopenCurators = Object.entries(report.reopen_rate.by_curator);
  if (reopenAgents.length || reopenCurators.length) {
    lines.push(
      "",
      "Reopen rate (separate attribution axes):",
      `- by agent/harness: ${reopenAgents.map(([a, r]) => `${a} ${pct(r)}`).join(", ") || "—"}`,
      `- by curator: ${reopenCurators.map(([c, r]) => `${c} ${pct(r)}`).join(", ") || "—"}`,
    );
  }

  if (report.escapes.top.length) {
    lines.push("", "Top escaped defects:");
    for (const e of report.escapes.top) {
      lines.push(`- ${e.defect ?? e.task_id}${e.defect ? ` (caused_by ${e.task_id})` : ""} — ${e.kind}, discovered ${days(e.ttd_days)} after close`);
    }
  }

  if (report.suggested_links.length) {
    lines.push("", `Unconfirmed inferences (${report.suggested_links.length}) — excluded from the metrics above:`);
    for (const l of report.suggested_links) {
      lines.push(`- ${l.task_id} caused_by ${l.target_id} (${l.provenance}, suggested by ${l.created_by})`);
    }
  }
  if (report.excluded_marks.scope_expansion) {
    lines.push("", `${report.excluded_marks.scope_expansion} debit(s) reclassified as scope expansion — not counted.`);
  }
  return lines.join("\n");
}
