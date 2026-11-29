import type { IStore, IntakeTaskRow } from "./istore.js";
import { normalizeTimestamp } from "./digest.js";

// Intake-lane visibility (gh-292). The execution loop is observable through
// the board and digest; the intake loop is not. This module reports the three
// places work silently accumulates before dispatch can see it:
//
//   unsynced    — open GitHub issues with no board task
//   untriaged   — open tasks the dispatcher skips: no estimate or no ac_ids
//                 (mirrors the `estimate<>'' AND ac_ids<>'[]'` candidate filter)
//   fossilized  — tasks parked in a non-open, non-done status (claimed,
//                 in_review, blocked) with no completion evidence, no live
//                 claim, and no update in `stale_hours` (default 24)
//
// Read-only: the report never mutates the store.

export const FOSSIL_STATUSES = ["claimed", "in_review", "blocked"] as const;
export const DEFAULT_STALE_HOURS = 24;

export interface IntakeIssue {
  number: number;
  title: string;
  url: string;
  body?: string;
}

export interface IntakeDigestInput {
  tasks: IntakeTaskRow[];
  /** Open GitHub issues. Omit (undefined) when no repo was queried. */
  issues?: IntakeIssue[];
  repo?: string;
  stale_hours?: number;
  nowMs?: number;
}

export interface IntakeDigest {
  generated_at: string;
  stale_hours: number;
  repo: string | null;
  counts: { unsynced: number | null; untriaged: number; fossilized: number };
  unsynced: { checked: boolean; issues: { number: number; title: string; url: string }[] };
  untriaged: { id: string; title: string; missing: ("estimate" | "ac_ids")[] }[];
  fossilized: { id: string; title: string; status: string; updated_at: string; idle_hours: number }[];
  summary: string;
}

const hasAcIds = (raw: unknown): boolean => {
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) && v.length > 0;
  } catch {
    return false;
  }
};

/** Untriaged: open and missing what dispatch requires (estimate + ac_ids). */
export function untriagedLane(tasks: IntakeTaskRow[]): IntakeDigest["untriaged"] {
  const out: IntakeDigest["untriaged"] = [];
  for (const t of tasks) {
    if (t.status !== "open") continue;
    const missing: ("estimate" | "ac_ids")[] = [];
    if (!String(t.estimate ?? "").trim()) missing.push("estimate");
    if (!hasAcIds(t.ac_ids)) missing.push("ac_ids");
    if (missing.length) out.push({ id: t.id, title: t.title ?? "", missing });
  }
  return out;
}

/** Fossilized: status ∈ {claimed,in_review,blocked} AND evidence_count = 0
 *  AND no claim whose lease is still in the future AND updated_at older than
 *  now - stale_hours. An expired claim row counts as no live claim. */
export function fossilizedLane(
  tasks: IntakeTaskRow[],
  staleHours = DEFAULT_STALE_HOURS,
  nowMs = Date.now(),
): IntakeDigest["fossilized"] {
  const cutoff = nowMs - staleHours * 3_600_000;
  const out: IntakeDigest["fossilized"] = [];
  for (const t of tasks) {
    if (!(FOSSIL_STATUSES as readonly string[]).includes(t.status)) continue;
    if (Number(t.evidence_count ?? 0) > 0) continue;
    if (t.claimed_by) {
      const lease = Date.parse(normalizeTimestamp(t.lease_expires) ?? "");
      if (!Number.isFinite(lease) || lease > nowMs) continue; // live (or unparseable → assume live)
    }
    const updatedIso = normalizeTimestamp(t.updated_at);
    const updated = updatedIso ? Date.parse(updatedIso) : NaN;
    if (!Number.isFinite(updated) || updated > cutoff) continue;
    out.push({
      id: t.id,
      title: t.title ?? "",
      status: t.status,
      updated_at: updatedIso!,
      idle_hours: Math.floor((nowMs - updated) / 3_600_000),
    });
  }
  return out.sort((a, b) => b.idle_hours - a.idle_hours);
}

/** Unsynced: open issues not bound to any task — by `gh-<n>` id, by spec_ref
 *  URL, or by a `uw:<task-id>` marker in the body naming an existing task. */
export function unsyncedLane(tasks: IntakeTaskRow[], issues: IntakeIssue[]): IntakeDigest["unsynced"]["issues"] {
  const ids = new Set(tasks.map((t) => t.id));
  const refs = new Set(tasks.map((t) => t.spec_ref).filter(Boolean) as string[]);
  return issues
    .filter((i) => {
      if (ids.has(`gh-${i.number}`) || refs.has(i.url)) return false;
      const marker = i.body?.match(/uw:([\w-]+)/)?.[1];
      return !(marker && ids.has(marker));
    })
    .map((i) => ({ number: i.number, title: i.title, url: i.url }))
    .sort((a, b) => a.number - b.number);
}

export function buildIntakeDigest(input: IntakeDigestInput): IntakeDigest {
  const nowMs = input.nowMs ?? Date.now();
  const stale_hours = input.stale_hours ?? DEFAULT_STALE_HOURS;
  const checked = input.issues !== undefined;
  const unsynced = checked ? unsyncedLane(input.tasks, input.issues!) : [];
  const untriaged = untriagedLane(input.tasks);
  const fossilized = fossilizedLane(input.tasks, stale_hours, nowMs);
  const counts = { unsynced: checked ? unsynced.length : null, untriaged: untriaged.length, fossilized: fossilized.length };
  const ids = (xs: string[]) => (xs.length ? xs.join(", ") : "none");
  const summary = [
    `Intake digest (${new Date(nowMs).toISOString()}):`,
    checked
      ? `- Unsynced issues${input.repo ? ` in ${input.repo}` : ""} (${unsynced.length}): ${ids(unsynced.map((i) => `#${i.number}`))}`
      : `- Unsynced issues: not checked (pass --repo owner/name)`,
    `- Untriaged tasks (${untriaged.length}): ${ids(untriaged.map((t) => `${t.id} [no ${t.missing.join("+")}]`))}`,
    `- Fossilized tasks >${stale_hours}h (${fossilized.length}): ${ids(fossilized.map((t) => `${t.id} [${t.status} ${t.idle_hours}h]`))}`,
  ].join("\n");
  return {
    generated_at: new Date(nowMs).toISOString(),
    stale_hours,
    repo: input.repo ?? null,
    counts,
    unsynced: { checked, issues: unsynced },
    untriaged,
    fossilized,
    summary,
  };
}

export type IssueLister = (repo: string) => Promise<IntakeIssue[]> | IntakeIssue[];

/** Gather store rows (and open issues when `repo` is set) and build the report. */
export async function intakeDigest(
  store: Pick<IStore, "intakeTasks">,
  opts: { repo?: string; stale_hours?: number; listIssues?: IssueLister; nowMs?: number } = {},
): Promise<IntakeDigest> {
  const tasks = await store.intakeTasks();
  let issues: IntakeIssue[] | undefined;
  if (opts.repo) {
    if (!opts.listIssues) throw new Error("intakeDigest: listIssues is required when repo is set");
    issues = await opts.listIssues(opts.repo);
  }
  return buildIntakeDigest({ tasks, issues, repo: opts.repo, stale_hours: opts.stale_hours, nowMs: opts.nowMs });
}
