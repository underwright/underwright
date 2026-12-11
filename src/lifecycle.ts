// gh-58: enforced issue lifecycle — frozen acceptance criteria, the
// related-issue flow, and the live-fire acceptance gate. Pure rules shared by
// both store backends and the MCP surface; no store, no I/O here.
import { z } from "zod";

/** Statuses during which a task's acceptance criteria are frozen. A scope
 *  change on an in-flight task becomes a new linked item, not an edit. */
export const IN_FLIGHT_STATUSES: readonly string[] = ["claimed", "in_review"];

const httpValidator = z.object({
  type: z.literal("http"),
  url: z.string().url().refine(u => /^https?:\/\//i.test(u), "url must be http(s)"),
  method: z.enum(["GET", "HEAD", "POST"]).optional(),
  expect_status: z.number().int().min(100).max(599).optional(),
  body_contains: z.string().max(4096).optional(),
  timeout_ms: z.number().int().min(100).max(60000).optional(),
}).strict();

const boardValidator = z.object({
  type: z.literal("board"),
  task_id: z.string().min(1),
  expect_status: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  expect_claimed: z.boolean().optional(),
}).strict();

/** Process checks match a substring of the running process list. The runner
 *  never executes declared commands — only a fixed `ps` invocation. */
const processValidator = z.object({
  type: z.literal("process"),
  match: z.string().min(1).max(512),
}).strict();

export const acceptanceValidatorSchema = z.discriminatedUnion("type", [httpValidator, boardValidator, processValidator]);
export type AcceptanceValidator = z.infer<typeof acceptanceValidatorSchema>;

export const acceptanceEntrySchema = z.object({
  live: z.boolean().optional(),
  validators: z.array(acceptanceValidatorSchema).max(32).default([]),
}).strict();
export type AcceptanceEntry = z.infer<typeof acceptanceEntrySchema>;

export const acceptanceSpecSchema = z.record(z.string().min(1), acceptanceEntrySchema);
export type AcceptanceSpec = Record<string, AcceptanceEntry>;

/** Validate an acceptance spec against the task's ac_ids. A live AC must
 *  declare at least one validator, or it could never be proven. */
export function validateAcceptanceSpec(spec: unknown, acIds: string[]): { spec?: AcceptanceSpec; error?: string } {
  if (spec === undefined || spec === null) return { spec: {} };
  const parsed = acceptanceSpecSchema.safeParse(spec);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { error: `invalid acceptance spec: ${issue.path.map(String).join(".") || "(root)"}: ${issue.message}` };
  }
  const known = new Set(acIds);
  for (const [ac, entry] of Object.entries(parsed.data)) {
    if (!known.has(ac)) return { error: `acceptance spec names ${ac}, which is not one of the task's ac_ids` };
    if (entry.live && entry.validators.length === 0) return { error: `acceptance ${ac} is live but declares no validators` };
  }
  return { spec: parsed.data };
}

/** Read the stored acceptance column (TEXT JSON on both backends). */
export function parseAcceptance(raw: unknown): AcceptanceSpec {
  if (raw && typeof raw === "object") return raw as AcceptanceSpec;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v as AcceptanceSpec : {};
  } catch {
    return {};
  }
}

export function liveAcIds(spec: AcceptanceSpec): string[] {
  return Object.entries(spec).filter(([, e]) => e.live).map(([ac]) => ac);
}

/** create_task requires ≥1 ac_id (after template expansion). Internal
 *  creators (github sync → groom, rubric reviews) go through the store
 *  directly; the groom phase's DoR gate is where synced issues get ACs. */
export function requireAcIds(acIds: string[] | undefined): string | null {
  const ids = (acIds ?? []).map(s => s.trim()).filter(Boolean);
  return ids.length ? null : "create_task requires at least one ac_id — declare machine-checkable acceptance criteria up front";
}

function sameSet(a: string[], b: string[]): boolean {
  const sa = new Set(a), sb = new Set(b);
  return sa.size === sb.size && [...sa].every(x => sb.has(x));
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().map(k => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Frozen ACs: refuse a patch that changes ac_ids or the acceptance spec
 *  while the task is in flight (claimed/in_review, or held by a live claim).
 *  Returns null when the patch is allowed; re-sending the same set is fine. */
export function frozenAcRefusal(
  task: { id: string; status: string; ac_ids: string[]; acceptance?: AcceptanceSpec; claim?: unknown },
  patch: { ac_ids?: string[]; acceptance?: unknown },
): { error: string; fields: string[] } | null {
  const inFlight = IN_FLIGHT_STATUSES.includes(task.status) || !!task.claim;
  if (!inFlight) return null;
  const fields: string[] = [];
  if (patch.ac_ids !== undefined && !sameSet(patch.ac_ids, task.ac_ids ?? [])) fields.push("ac_ids");
  if (patch.acceptance !== undefined && canonical(patch.acceptance ?? {}) !== canonical(task.acceptance ?? {})) fields.push("acceptance");
  if (!fields.length) return null;
  return {
    fields,
    error: `acceptance criteria are frozen on in-flight task ${task.id} (${task.claim ? "claimed" : task.status}): ` +
      `${fields.join(", ")} cannot change. File the scope change as a new linked item (file_related_issue).`,
  };
}

/** Evidence `command` marker for acceptance rows — one row per AC, so the
 *  gate can find the latest run of each AC whether it passed or failed. */
export const ACCEPTANCE_COMMAND_PREFIX = "acceptance ";

export interface AcceptanceCheckResult { type: string; target: string; pass: boolean; detail: string }
export interface AcceptanceResult { ac_id: string; pass: boolean; checks: AcceptanceCheckResult[] }

/** complete_task gate: every live AC needs its most recent acceptance run to
 *  have passed. Evidence rows are in created order (oldest first). */
export function liveAcceptanceGate(
  spec: AcceptanceSpec,
  evidence: { kind: string; command?: string | null; exit_code?: number | null }[],
): string | null {
  const live = liveAcIds(spec);
  if (!live.length) return null;
  const latest = new Map<string, number | null | undefined>();
  for (const e of evidence) {
    if (e.kind !== "acceptance" || !e.command?.startsWith(ACCEPTANCE_COMMAND_PREFIX)) continue;
    latest.set(e.command.slice(ACCEPTANCE_COMMAND_PREFIX.length), e.exit_code);
  }
  const missing = live.filter(ac => !latest.has(ac));
  const failing = live.filter(ac => latest.has(ac) && latest.get(ac) !== 0);
  if (!missing.length && !failing.length) return null;
  const parts: string[] = [];
  if (missing.length) parts.push(`no live-fire acceptance run for ${missing.join(", ")}`);
  if (failing.length) parts.push(`latest acceptance run failed for ${failing.join(", ")}`);
  return `live acceptance gate: ${parts.join("; ")}. Run report_evidence kind=acceptance against the live system.`;
}

/** Build the evidence rows the store writes for a set of runner results. */
export function acceptanceEvidenceRows(results: AcceptanceResult[]) {
  return results.map(r => ({
    kind: "acceptance" as const,
    command: `${ACCEPTANCE_COMMAND_PREFIX}${r.ac_id}`,
    exit_code: r.pass ? 0 : 1,
    output: JSON.stringify({ ac_id: r.ac_id, pass: r.pass, checks: r.checks }).slice(0, 64000),
    ac_ids: r.pass ? [r.ac_id] : [],
  }));
}

/** Structural check on results a trusted caller hands the store. */
export const acceptanceResultsSchema = z.array(z.object({
  ac_id: z.string().min(1),
  pass: z.boolean(),
  checks: z.array(z.object({ type: z.string(), target: z.string(), pass: z.boolean(), detail: z.string() })),
})).min(1).max(128);

export function relatedIssueArtifact(origin: string, created: { id: string; title: string }, agent: string, note?: string) {
  return {
    title: `Related issue: ${created.id}`,
    content: [
      `Adjacent work discovered on ${origin} was split into ${created.id} (${created.title}) by ${agent}.`,
      `Linked relates_to; it is tracked as its own item rather than folded into ${origin}.`,
      ...(note ? ["", note] : []),
    ].join("\n"),
  };
}

/** report_evidence refuses caller-supplied acceptance rows: the verdict must
 *  come from the runner executing the task's declared validators. */
export const ACCEPTANCE_DIRECT_ERROR =
  "evidence kind=acceptance is recorded by the live-fire acceptance runner, not supplied by callers — " +
  "call the report_evidence MCP tool with kind=acceptance (it executes the task's declared validators)";
