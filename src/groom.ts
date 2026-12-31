/** gh-84: the groom phase — backlog hygiene as a lifecycle stage.
 *
 *  Grooming is ordinary work: a `type: groom` task, claimed, worked,
 *  evidenced and reviewed like everything else. This module holds the
 *  lifecycle metadata and the pure pieces around it:
 *
 *    - pipeline stage: `lifecycle.pipelines.<type>.groom` says which task
 *      types pass through grooming (best-practice defaults below; policy
 *      overrides per type). A subject is in its groom phase while an
 *      unfinished groom task `blocks` it — the existing dependency gate keeps
 *      it unclaimable until the groom task is done.
 *    - DoR exit gate: a groom task cannot complete while any subject it
 *      blocks fails the Definition of Ready (policy `dor`, or the
 *      best-practice type/ac_ids/estimate rule when the policy has none).
 *    - runbook: the duty list a groomer works (triage, dedupe, stale
 *      reclamation, blocked re-evaluation, split proposals).
 *    - producer selection: which tasks the cadence producer (gh-64 scheduler,
 *      action `groom`) enqueues groom tasks for.
 *    - escalation: undecidable items go to the human mailbox with lettered
 *      options; the subject stays blocked until a human answers.
 *
 *  The subject-update permission seam (a groom task may set DoR fields on
 *  the tasks it blocks, audited as `subject_updated`) lives in
 *  worker-scope.ts / store workerTool (gh-154). No store, no I/O here. */
import { evaluateDoR, taskBlockerIds, type DorExecContext, type DorNode, type DorRule, type Policy } from "./policy.js";
import type { IntakeTaskRow } from "./istore.js";
import { untriagedLane } from "./intake.js";
import { normalizeTimestamp } from "./digest.js";
import { GROOM_TASK_TYPES } from "./worker-scope.js";
import { parseAcceptanceIds } from "./issue-derive.js";

export const GROOM_TYPE = "groom";
/** Producer-created groom task ids start with this prefix. */
export const GROOM_ID_PREFIX = "groom-";
export const GROOM_ESCALATION_TITLE = "Groom escalation";

/** Per-type groom stage: on for feature-ish work, off for the meta types
 *  (a review/groom/triage/retro task is not itself groomed). Types not
 *  listed fall back to `default`. */
export const DEFAULT_GROOM_PIPELINES: Record<string, boolean> = {
  default: true,
  feature: true,
  bug: true,
  tdd: true,
  architecture: true,
  deploy: true,
  docs: true,
  review: false,
  groom: false,
  triage: false,
  retro: false,
};

/** Best-practice DoR used as the exit gate when policy has no `dor` block. */
export const DEFAULT_GROOM_DOR: DorRule = { require_type: true, require_ac_ids: true, require_estimate: true };

export interface GroomSettings {
  /** Lifecycle enforcement on (policy `lifecycle.enabled !== false`). */
  enabled: boolean;
  /** Open, unclaimed tasks untouched this long get a groom task. */
  stale_days: number;
  /** Blocked tasks untouched this long get re-evaluated. */
  blocked_reeval_hours: number;
  /** Cap on groom tasks the producer creates per firing. */
  max_per_run: number;
  /** Mailbox that receives undecidable-item escalations. */
  escalate_to: string;
  /** DoR rule enforced at the groom phase exit. */
  dor: DorRule;
}

const num = (v: unknown, fallback: number) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;

/** Groom settings: `lifecycle.groom` overrides, then legacy `sdlc.grooming`
 *  staleness, then defaults. */
export function groomSettings(policy: Policy): GroomSettings {
  const lc = (policy as any).lifecycle ?? {};
  const g = lc.groom && typeof lc.groom === "object" ? lc.groom : {};
  const sdlc = (policy as any).sdlc?.grooming ?? {};
  const unblock = (policy as any).watch?.unblock ?? {};
  return {
    enabled: lc.enabled !== false,
    stale_days: num(g.stale_days, num(sdlc.stale_open_days, 14)),
    blocked_reeval_hours: num(g.blocked_reeval_hours, num(unblock.stale_hours, 24)),
    max_per_run: Math.floor(num(g.max_per_run, 10)),
    escalate_to: typeof g.escalate_to === "string" && g.escalate_to.trim() ? g.escalate_to.trim()
      : typeof unblock.escalate_to === "string" && unblock.escalate_to.trim() ? unblock.escalate_to.trim() : "human",
    dor: (policy as any).dor ?? DEFAULT_GROOM_DOR,
  };
}

/** Does `type` pass through the groom stage? Policy
 *  `lifecycle.pipelines.<type>.groom` wins over the defaults. */
export function needsGroom(type: string | null | undefined, policy: Policy): boolean {
  const lc = (policy as any).lifecycle ?? {};
  if (lc.enabled === false) return false;
  const t = type || "default";
  const pipes = lc.pipelines && typeof lc.pipelines === "object" ? lc.pipelines : {};
  const over = pipes[t]?.groom ?? (t in DEFAULT_GROOM_PIPELINES ? undefined : pipes.default?.groom);
  if (typeof over === "boolean") return over;
  return DEFAULT_GROOM_PIPELINES[t] ?? DEFAULT_GROOM_PIPELINES.default;
}

export const isGroomTask = (task: { type?: string | null } | null | undefined) =>
  !!task?.type && GROOM_TASK_TYPES.includes(task.type);

export interface GroomGateContext {
  /** Omit to skip the eligible-node clause. [] means the fleet was read and is empty. */
  nodes?: DorNode[];
  tasksById?: DorExecContext["tasksById"];
}

/** Load blocker tasks (and their blockers) so the exit gate can refuse a
 *  blocked-on-blocked chain. `get` is sync for sqlite and async for postgres. */
export function indexBlockerChain(roots: Array<any>, get: (id: string) => any): Map<string, any> {
  return walkBlockers(roots, id => {
    const row = get(id);
    if (row && typeof row.then === "function") throw new Error("indexBlockerChain requires a synchronous get");
    return row;
  });
}

export async function indexBlockerChainAsync(roots: Array<any>, get: (id: string) => any): Promise<Map<string, any>> {
  const tasksById = new Map<string, any>();
  const queued = new Set<string>();
  const queue: string[] = [];
  const enqueue = (task: any) => {
    for (const id of taskBlockerIds(task)) {
      if (tasksById.has(id) || queued.has(id)) continue;
      queued.add(id);
      queue.push(id);
    }
  };
  for (const root of roots) if (root) enqueue(root);
  while (queue.length) {
    const id = queue.shift()!;
    if (tasksById.has(id)) continue;
    const row = await get(id);
    if (!row) continue;
    tasksById.set(String(row.id ?? id), row);
    if (row.status === "done" || row.status === "cancelled") continue;
    enqueue(row);
  }
  return tasksById;
}

function walkBlockers(roots: Array<any>, get: (id: string) => any): Map<string, any> {
  const tasksById = new Map<string, any>();
  const queued = new Set<string>();
  const queue: string[] = [];
  const enqueue = (task: any) => {
    for (const id of taskBlockerIds(task)) {
      if (tasksById.has(id) || queued.has(id)) continue;
      queued.add(id);
      queue.push(id);
    }
  };
  for (const root of roots) if (root) enqueue(root);
  while (queue.length) {
    const id = queue.shift()!;
    if (tasksById.has(id)) continue;
    const row = get(id);
    if (!row) continue;
    tasksById.set(String(row.id ?? id), row);
    if (row.status === "done" || row.status === "cancelled") continue;
    enqueue(row);
  }
  return tasksById;
}

/** Phase-exit gate for completing a `type: groom` task. `subjects` are the tasks it
 *  blocks (already loaded). Returns an error string or null. Done subjects
 *  are skipped — nothing left to make ready. Executability clauses run here
 *  (workspace, eligible node, blocker chain). The groom task id is ignored as
 *  a blocker so completing the groom is not a cycle. */
export function groomExitGate(
  groomTask: { id: string; type?: string | null },
  subjects: Array<{ id: string; status?: string; type?: string | null; [k: string]: unknown } | null | undefined>,
  policy: Policy,
  ctx?: GroomGateContext,
): string | null {
  // Only the groom phase's own task type. Legacy `triage` tasks share the
  // groom worker scope (gh-154) but are also used as plain blockers, so they
  // do not inherit the exit gate.
  if (groomTask.type !== GROOM_TYPE) return null;
  const s = groomSettings(policy);
  if (!s.enabled) return null;
  const notReady: string[] = [];
  for (const subject of subjects) {
    if (!subject || subject.status === "done") continue;
    const dor = evaluateDoR(
      { ...subject, ac_ids: Array.isArray(subject.ac_ids) ? subject.ac_ids : [] },
      { ...policy, dor: s.dor } as Policy,
      { executability: true, nodes: ctx?.nodes, tasksById: ctx?.tasksById, ignoreBlockerIds: [groomTask.id] },
    );
    if (!dor.ready) notReady.push(`${subject.id} (${dor.missing.join("; ")})`);
  }
  if (!notReady.length) return null;
  return `groom exit gate (DoR): subject not ready: ${notReady.join(", ")}. ` +
    `Set the DoR fields with update_task on the subject, or if the item is undecidable post a blocked artifact ` +
    `with lettered options and release — the subject stays unclaimable until a human decides.`;
}

/** One duty in the groomer's runbook. `when` limits it to a producer reason. */
export interface GroomDuty { id: string; title: string; steps: string; when?: GroomReason }

export type GroomReason = "untriaged" | "stale" | "blocked-reeval";

export const GROOM_DUTIES: GroomDuty[] = [
  {
    id: "triage",
    title: "Auto-triage",
    steps: "Derive type, estimate (S|M|L) and ac_ids from the subject's title, body and labels. Parse an AC checklist " +
      "(`## AC` / `## Acceptance criteria` bullets, `- [ ]` items) into ac_ids. Set them with update_task on the subject " +
      "(DoR fields only: type, severity, estimate, ac_ids, description).",
  },
  {
    id: "dedupe",
    title: "Dedupe flagging",
    steps: "list_tasks and compare titles/scope. If the subject duplicates or is subsumed by another task, record both ids " +
      "in the decision artifact and escalate (option: close as duplicate) instead of grooming it ready.",
  },
  {
    id: "stale",
    title: "Stale reclamation",
    when: "stale",
    steps: "The subject sat open and untouched. Decide whether it is still wanted: refresh its DoR fields if so; " +
      "otherwise escalate with the option to close it.",
  },
  {
    id: "blocked",
    title: "Blocked re-evaluation",
    when: "blocked-reeval",
    steps: "Read the subject's blocked artifacts and blockers. If the cause is gone, say so in the decision artifact " +
      "(completing this groom task unblocks it); if it still needs a human, escalate with options.",
  },
  {
    id: "split",
    title: "Split proposals",
    steps: "If the subject is oversized (estimate L with many ACs, or several independent deliverables) propose a split " +
      "in the decision artifact — one line per child with title and ac_ids. Do not create the children yourself.",
  },
  {
    id: "decision",
    title: "Decision record",
    steps: "Post a `review` artifact on this groom task with the verdict (ready / escalated / split proposed / duplicate) " +
      "and what changed, then report_evidence citing every ac_id and complete_task. Completion is refused while the " +
      "subject still fails the DoR — that is the phase exit gate.",
  },
];

export function groomDuties(reason: GroomReason): GroomDuty[] {
  return GROOM_DUTIES.filter(d => !d.when || d.when === reason);
}

/** Parse acceptance-criteria ids out of an issue body. Moved to
 *  issue-derive.ts (gh-568) so github sync and the webhook share it. */
export const parseAcChecklist = parseAcceptanceIds;

/** The groom task the producer creates for one subject. */
export function groomTaskSpec(
  subject: { id: string; title?: string; description?: string; priority?: number; spec_ref?: string | null; estimate?: string; ac_ids?: string[] },
  reason: GroomReason,
  id: string,
) {
  const duties = groomDuties(reason);
  const suggested = parseAcChecklist(subject.description);
  const runbook = duties.map((d, i) => `${i + 1}. **${d.title}** (\`${d.id}\`) — ${d.steps}`).join("\n");
  const description = [
    `Groom \`${subject.id}\` — ${subject.title ?? ""}`.trim(),
    "",
    `Reason: **${reason}**. This task blocks \`${subject.id}\`; it stays unclaimable until this groom task is done.`,
    `Current DoR fields: estimate=${subject.estimate || "(none)"}, ac_ids=${subject.ac_ids?.length ? subject.ac_ids.join(", ") : "(none)"}.`,
    ...(suggested.length ? [`Suggested ac_ids parsed from the subject's AC checklist: ${suggested.join(", ")}.`] : []),
    "",
    "## Runbook",
    runbook,
    "",
    "## Escalation (undecidable items)",
    "If you cannot decide, do not rubber-stamp. Post a `blocked` artifact on this task whose content lists lettered " +
      "options (A) groom ready as proposed, (B) close / duplicate, (C) split as proposed, (D) leave blocked — the " +
      "producer forwards it to the human mailbox — then release_task. The subject stays unclaimable meanwhile.",
  ].join("\n");
  return {
    id,
    title: `Groom ${subject.id}: ${subject.title ?? ""}`.trim().slice(0, 200),
    description,
    type: GROOM_TYPE,
    estimate: "S" as const,
    ac_ids: duties.map(d => d.id),
    priority: typeof subject.priority === "number" ? subject.priority : 2,
    ...(subject.spec_ref ? { spec_ref: subject.spec_ref } : {}),
    created_by: "scheduler",
  };
}

export interface GroomCandidate { id: string; title: string; reason: GroomReason; detail: string }

const ageMs = (raw: unknown, nowMs: number) => {
  const iso = normalizeTimestamp(raw as any);
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? nowMs - t : NaN;
};

/** Tasks the producer should groom, in priority order (input order), one
 *  reason per task: untriaged > blocked re-eval > stale. Excludes claimed
 *  tasks and producer-made groom tasks. Type/pipeline filtering and
 *  dedupe against an existing groom blocker happen in the caller, which has
 *  the full task. */
export function groomCandidates(rows: IntakeTaskRow[], settings: GroomSettings, nowMs: number): GroomCandidate[] {
  const out: GroomCandidate[] = [];
  const seen = new Set<string>();
  const add = (c: GroomCandidate) => { if (!seen.has(c.id)) { seen.add(c.id); out.push(c); } };
  const eligible = rows.filter(r => !r.claimed_by && !r.id.startsWith(GROOM_ID_PREFIX));
  for (const u of untriagedLane(eligible)) add({ id: u.id, title: u.title, reason: "untriaged", detail: `missing: ${u.missing.join(", ")}` });
  for (const r of eligible) {
    if (r.status !== "blocked") continue;
    const age = ageMs(r.updated_at, nowMs);
    if (age >= settings.blocked_reeval_hours * 3_600_000) {
      add({ id: r.id, title: r.title, reason: "blocked-reeval", detail: `blocked ${Math.floor(age / 3_600_000)}h` });
    }
  }
  for (const r of eligible) {
    if (r.status !== "open") continue;
    const age = ageMs(r.updated_at, nowMs);
    if (age >= settings.stale_days * 86_400_000) {
      add({ id: r.id, title: r.title, reason: "stale", detail: `untouched ${Math.floor(age / 86_400_000)}d` });
    }
  }
  return out;
}

/** Lettered-option escalation for an undecidable groom item. */
export function groomEscalation(args: {
  groomTask: { id: string; title?: string };
  subjects: Array<{ id: string; title?: string }>;
  reason: string;
}): string {
  const subj = args.subjects.length ? args.subjects.map(s => `${s.id}${s.title ? ` "${s.title}"` : ""}`).join(", ") : "(no subject)";
  const reason = args.reason.trim().split(/\r?\n/).slice(0, 12).join("\n  ").slice(0, 1500);
  return [
    `${GROOM_ESCALATION_TITLE}: ${subj} could not be groomed automatically (groom task ${args.groomTask.id}).`,
    `Groomer says:\n  ${reason || "(no reason recorded)"}`,
    "Reply with a letter:",
    `  A) Ready as proposed — set the DoR fields on ${args.subjects.map(s => s.id).join(", ") || "the subject"} and complete ${args.groomTask.id}`,
    "  B) Close — duplicate or no longer wanted",
    "  C) Split — accept the split proposal in the groom task's artifacts",
    "  D) Leave blocked — revisit later",
    `Until answered the subject stays unclaimable (blocked by ${args.groomTask.id}).`,
  ].join("\n");
}

