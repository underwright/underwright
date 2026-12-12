// gh-305: external automation ingestion — the canonical event taxonomy that
// deploy scripts, validation wrappers and CI emit through `underwright emit`,
// POST /emit, or the emit_event MCP tool. Emission records canonical state
// transitions only; narrative context still belongs in artifacts.
//
// Pure module: validation + normalization. Both stores call
// normalizeEmitInput() and then dedupe on idempotency_key inside one
// transaction (emitted_events, src/schema.ts) before writing the audit event.

import { randomUUID } from "node:crypto";
import { z } from "zod";

export const EMIT_ACTIONS = [
  "validation_started", "validation_passed", "validation_failed",
  "pr_opened", "pr_merged",
  "blocked", "unblocked", "handoff",
] as const;
export type EmitAction = typeof EMIT_ACTIONS[number];

export function isEmitAction(a: string): a is EmitAction {
  return (EMIT_ACTIONS as readonly string[]).includes(a);
}

const sha = z.string().regex(/^[0-9a-f]{7,40}$/i, "commit_sha must be 7-40 hex chars");
const url = z.string().url().max(2048);
const note = z.string().max(2000);

const validationPayload = z.object({
  validation_command: z.string().max(8192).optional(),
  result: z.string().max(4000).optional(),
  evidence_url: url.optional(),
  /** id of an evidence record on the same task (report_evidence → ev-…). */
  evidence_id: z.string().min(1).max(64).optional(),
  commit_sha: sha.optional(),
  note: note.optional(),
}).strict();

const prPayload = z.object({
  pr_number: z.number().int().positive(),
  commit_sha: sha.optional(),
  pr_url: url.optional(),
  repo: z.string().max(200).optional(),
  note: note.optional(),
}).strict();

const transitionPayload = z.object({
  reason: z.string().max(2000).optional(),
  to_agent: z.string().max(200).optional(),
  note: note.optional(),
}).strict();

export const EMIT_PAYLOAD_SCHEMAS: Record<EmitAction, z.ZodTypeAny> = {
  validation_started: validationPayload,
  validation_passed: validationPayload,
  validation_failed: validationPayload,
  pr_opened: prPayload,
  pr_merged: prPayload.extend({ commit_sha: sha }),
  blocked: transitionPayload,
  unblocked: transitionPayload,
  handoff: transitionPayload,
};

export const IDEMPOTENCY_KEY_MAX = 200;

export interface EmitInput {
  task_id: string;
  action: string;
  actor?: string;
  idempotency_key?: string;
  payload?: Record<string, unknown>;
  /** where the emission came from: cli | http | mcp (recorded on the event). */
  source?: string;
}

export interface NormalizedEmit {
  task_id: string;
  action: EmitAction;
  actor: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  source: string;
}

/** Validate an emission. Returns the normalized record or { error }. */
export function normalizeEmitInput(input: EmitInput): NormalizedEmit | { error: string } {
  if (!input || typeof input !== "object") return { error: "emit input must be an object" };
  const taskId = typeof input.task_id === "string" ? input.task_id.trim() : "";
  if (!taskId) return { error: "task_id is required" };
  if (typeof input.action !== "string" || !isEmitAction(input.action))
    return { error: `unknown action: ${String(input.action)} (expected one of ${EMIT_ACTIONS.join(", ")})` };
  const key = input.idempotency_key;
  if (key !== undefined && (typeof key !== "string" || !key.trim() || key.length > IDEMPOTENCY_KEY_MAX))
    return { error: `idempotency_key must be a non-empty string of at most ${IDEMPOTENCY_KEY_MAX} chars` };
  const parsed = EMIT_PAYLOAD_SCHEMAS[input.action].safeParse(input.payload ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { error: `invalid ${input.action} payload: ${issue.path.join(".") || "(root)"} ${issue.message}` };
  }
  return {
    task_id: taskId,
    action: input.action,
    actor: (typeof input.actor === "string" && input.actor.trim()) || "automation",
    idempotency_key: key?.trim() || `emit-${randomUUID()}`,
    payload: parsed.data as Record<string, unknown>,
    source: (typeof input.source === "string" && input.source) || "api",
  };
}

/** Audit-event data written for an accepted emission. */
export function emitEventData(e: NormalizedEmit): Record<string, unknown> {
  return { ...e.payload, idempotency_key: e.idempotency_key, source: e.source, emitted: true };
}

/** Stable comparison so a duplicate can report whether its payload differed. */
export function samePayload(a: unknown, b: unknown): boolean {
  const canon = (v: any): any => Array.isArray(v) ? v.map(canon)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

export interface EmitResult {
  event: { idempotency_key: string; task_id: string; action: EmitAction; actor: string; payload: Record<string, unknown>; created_at: string };
  /** true when the key was already recorded — no new event was written. */
  duplicate: boolean;
  /** set on duplicates whose action/task/payload differ from the original. */
  payload_mismatch?: boolean;
}

/** Shape a stored emitted_events row as the public result event. */
export function emittedRowToEvent(row: any): EmitResult["event"] {
  return {
    idempotency_key: row.idempotency_key,
    task_id: row.task_id,
    action: row.action,
    actor: row.actor,
    payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload ?? {},
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export function duplicateResult(row: any, e: NormalizedEmit): EmitResult {
  const event = emittedRowToEvent(row);
  const mismatch = event.task_id !== e.task_id || event.action !== e.action || !samePayload(event.payload, e.payload);
  return { event, duplicate: true, ...(mismatch ? { payload_mismatch: true } : {}) };
}

/** Flag → payload field mapping for `underwright emit`. */
const CLI_FIELDS: Record<string, string> = {
  command: "validation_command", "validation-command": "validation_command",
  result: "result", "evidence-url": "evidence_url", "evidence-id": "evidence_id",
  sha: "commit_sha", "commit-sha": "commit_sha", pr: "pr_number", "pr-number": "pr_number",
  "pr-url": "pr_url", repo: "repo", reason: "reason", "to-agent": "to_agent", note: "note",
};

/** Parse `underwright emit ACTION --task ID [--key K] [--actor A]
 *  [--payload JSON] [--command ..] [--result ..] [--evidence-id ..] ...`. */
export function parseEmitArgs(argv: string[], env: Record<string, string | undefined> = {}): EmitInput | { error: string } {
  const action = argv[0];
  if (!action || action.startsWith("--")) return { error: "action is required" };
  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) return { error: `unexpected argument: ${a}` };
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) return { error: `--${a.slice(2)} needs a value` };
    flags.set(a.slice(2), v); i++;
  }
  let payload: Record<string, unknown> = {};
  const raw = flags.get("payload");
  if (raw !== undefined) {
    try { payload = JSON.parse(raw); } catch { return { error: "--payload must be JSON" }; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { error: "--payload must be a JSON object" };
  }
  for (const [flag, field] of Object.entries(CLI_FIELDS)) {
    const v = flags.get(flag);
    if (v !== undefined) payload[field] = field === "pr_number" ? Number(v) : v;
  }
  const known = new Set(["task", "key", "idempotency-key", "actor", "payload", "url", ...Object.keys(CLI_FIELDS)]);
  for (const f of flags.keys()) if (!known.has(f)) return { error: `unknown flag --${f}` };
  const task = flags.get("task") ?? env.UNDERWRIGHT_TASK_ID;
  if (!task) return { error: "--task (or UNDERWRIGHT_TASK_ID) is required" };
  return {
    task_id: task, action,
    actor: flags.get("actor") ?? env.UNDERWRIGHT_AGENT_ID ?? "cli",
    idempotency_key: flags.get("key") ?? flags.get("idempotency-key"),
    payload, source: "cli",
  };
}

/** Control-plane base URL → POST /emit URL (accepts a …/mcp URL too). */
export function emitEndpoint(base: string): string {
  return base.replace(/\/+$/, "").replace(/\/mcp$/, "") + "/emit";
}

/** POST an emission to a remote control plane. */
export async function postEmit(base: string, token: string | undefined, input: EmitInput, fetchImpl: typeof fetch = fetch): Promise<{ status: number; body: any }> {
  const res = await fetchImpl(emitEndpoint(base), {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ task_id: input.task_id, action: input.action, actor: input.actor, idempotency_key: input.idempotency_key, payload: input.payload }),
  });
  const text = await res.text();
  let body: any; try { body = JSON.parse(text); } catch { body = { error: text }; }
  return { status: res.status, body };
}
