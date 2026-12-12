// gh-326: durable event outbox — canonical lifecycle events, the pull-cursor
// read model, and policy-configured webhook subscribers.
//
// Write side: Store.log() is the single choke point every mutation already
// flows through (and it runs on the transaction's connection), so it maps the
// audit action to a canonical event type and inserts the outbox row in the
// same transaction as the state change. No network I/O happens there.
//
// Read side: GET /events?after=<id> tails the outbox; deliverWebhooks() runs
// from the sweeper loop, outside any Store transaction, with a per-subscriber
// cursor and bounded exponential backoff.

import { createHmac, randomUUID } from "node:crypto";
import type { Policy } from "./policy.js";

export const OUTBOX_EVENT_TYPES = [
  "task.created", "task.claimed", "task.released", "task.in_review", "task.completed",
  "task.blocked", "task.unblocked",
  // gh-305: canonical transitions emitted by external automation.
  "task.validation_started", "task.validation_passed", "task.validation_failed",
  "task.pr_opened", "task.pr_merged", "task.handoff",
  "job.dispatched", "job.started", "job.finished",
  "evidence.reported", "artifact.posted", "wait.resolved",
  "seat.exhausted", "seat.constrained", "seat.expired", "seat.disabled", "seat.recovered",
  "seat.returning", "seat.returned",
] as const;
export type OutboxEventType = typeof OUTBOX_EVENT_TYPES[number];

/** Row about to be written by Store.log(). */
export interface OutboxRecord {
  event_id: string;
  event_type: OutboxEventType;
  entity_type: string;
  entity_id: string;
  task_id: string | null;
  actor: string;
  payload_json: string;
  created_at: string;
}

/** Public event shape — the /events item and the webhook body. */
export interface OutboxEvent {
  id: number;
  event_id: string;
  type: OutboxEventType;
  entity_type: string;
  entity_id: string;
  task_id: string | null;
  actor: string;
  created_at: string;
  payload: Record<string, unknown>;
}

export interface OutboxPage { events: OutboxEvent[]; next_after: number }
export interface OutboxQuery { after?: number; types?: string[]; limit?: number }

export interface OutboxDeliveryState {
  subscriber: string;
  cursor: number;
  attempts: number;
  next_attempt_at: string | null;
  last_status: number | null;
  last_error: string | null;
  delivered: number;
  dead_lettered: number;
  updated_at?: string;
}

export const OUTBOX_PAGE_MAX = 500;
export const OUTBOX_PAGE_DEFAULT = 100;

const TASK_ACTIONS: Record<string, OutboxEventType> = {
  created: "task.created",
  claimed: "task.claimed",
  released: "task.released",
  lease_expired: "task.released",
  in_review: "task.in_review",
  "status:in_review": "task.in_review",
  completed: "task.completed",
  "status:done": "task.completed",
  blocked: "task.blocked",
  "status:blocked": "task.blocked",
  reconciled: "task.blocked",
  unblocked: "task.unblocked",
  validation_started: "task.validation_started",
  validation_passed: "task.validation_passed",
  validation_failed: "task.validation_failed",
  pr_opened: "task.pr_opened",
  pr_merged: "task.pr_merged",
  handoff: "task.handoff",
};
const JOB_ACTIONS: Record<string, OutboxEventType> = {
  submitted: "job.dispatched",
  started: "job.started",
  done: "job.finished",
  failed: "job.finished",
  cancelled: "job.finished",
};

const SEAT_ACTIONS: Record<string, OutboxEventType> = {
  constrained: "seat.constrained", exhausted: "seat.exhausted",
  expired: "seat.expired", disabled: "seat.disabled", recovered: "seat.recovered",
  returning: "seat.returning", returned: "seat.returned",
};

/** Canonical event type for an audit (entity_type, action), or null when the
 *  action is bookkeeping (renewals, heartbeats, ledger, locks, …). */
export function outboxEventType(entityType: string, action: string): OutboxEventType | null {
  switch (entityType) {
    case "task": return TASK_ACTIONS[action] ?? null;
    case "job": return JOB_ACTIONS[action] ?? null;
    case "evidence": return action === "reported" ? "evidence.reported" : null;
    case "artifact": return action === "posted" || action === "blocked" ? "artifact.posted" : null;
    case "wait": return action === "resolved" ? "wait.resolved" : null;
    case "seat": return SEAT_ACTIONS[action] ?? null;
    default: return null;
  }
}

/** Build the outbox row for an audit log write, or null if not canonical. */
export function outboxRecordFor(
  entityType: string, entityId: string, action: string, actor: string, data: unknown, createdAt: string,
): OutboxRecord | null {
  const type = outboxEventType(entityType, action);
  if (!type) return null;
  const d = (data && typeof data === "object" && !Array.isArray(data) ? data : {}) as Record<string, unknown>;
  const taskId = entityType === "task" ? entityId : typeof d.task_id === "string" ? d.task_id : null;
  const payload: Record<string, unknown> = { action, ...d };
  return {
    event_id: randomUUID(),
    event_type: type,
    entity_type: entityType,
    entity_id: entityId,
    task_id: taskId,
    actor,
    payload_json: JSON.stringify(payload),
    created_at: createdAt,
  };
}

export function rowToOutboxEvent(r: any): OutboxEvent {
  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(r.payload_json ?? "{}"); } catch { /* keep {} */ }
  return {
    id: Number(r.id),
    event_id: r.event_id,
    type: r.event_type,
    entity_type: r.entity_type,
    entity_id: r.entity_id,
    task_id: r.task_id ?? null,
    actor: r.actor,
    created_at: r.created_at,
    payload,
  };
}

/** Normalize /events query input. Throws RangeError on malformed values. */
export function normalizeOutboxQuery(q: OutboxQuery): { after: number; types: string[]; limit: number } {
  const after = q.after ?? 0;
  if (!Number.isSafeInteger(after) || after < 0) throw new RangeError("after must be a non-negative integer");
  const limit = q.limit ?? OUTBOX_PAGE_DEFAULT;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
  const types = [...new Set((q.types ?? []).map(t => t.trim()).filter(Boolean))];
  return { after, types, limit: Math.min(limit, OUTBOX_PAGE_MAX) };
}

/** Parse GET /events search params into an OutboxQuery. */
export function parseEventsQuery(params: URLSearchParams): OutboxQuery {
  const int = (name: string) => {
    const raw = params.get(name);
    if (raw === null || raw === "") return undefined;
    if (!/^\d+$/.test(raw)) throw new RangeError(`${name} must be a non-negative integer`);
    return Number(raw);
  };
  const types = params.getAll("types").flatMap(v => v.split(","));
  return { after: int("after"), limit: int("limit"), types };
}

// ---------------------------------------------------------------------------
// Webhook subscribers

export interface WebhookSubscriber {
  id: string;
  url: string;
  /** Event type filters: exact ("task.completed"), prefix ("task.*"), or "*". */
  events: string[];
  /** Env var holding the HMAC secret; the secret itself never lives in policy. */
  secret_env: string | null;
  max_attempts: number;
  /** Where a never-seen subscriber starts: only new events, or full history. */
  from: "latest" | "beginning";
}

export interface WebhookRule {
  id?: string; name?: string; url?: string; webhook_url?: string;
  events?: string[]; secret_env?: string; enabled?: boolean;
  max_attempts?: number; from?: "latest" | "beginning";
}

const DEFAULT_MAX_ATTEMPTS = 8;

/** Webhook subscribers from policy `webhooks` (array or id-keyed map) and
 *  `integrations.webhooks`. human_notify is untouched and keeps its own path. */
export function getWebhookSubscribers(policy: Policy): WebhookSubscriber[] {
  const out: WebhookSubscriber[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown, key?: string) => {
    if (!raw || typeof raw !== "object") return;
    const r = raw as WebhookRule;
    if (r.enabled === false) return;
    const url = String(r.url ?? r.webhook_url ?? "").trim();
    if (!/^https?:\/\//i.test(url)) return;
    const id = String(r.id ?? r.name ?? key ?? url).trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const events = Array.isArray(r.events) && r.events.length ? r.events.map(e => String(e).trim()).filter(Boolean) : ["*"];
    const max = Number(r.max_attempts);
    out.push({
      id, url, events,
      secret_env: typeof r.secret_env === "string" && r.secret_env.trim() ? r.secret_env.trim() : null,
      max_attempts: Number.isInteger(max) && max > 0 ? Math.min(max, 50) : DEFAULT_MAX_ATTEMPTS,
      from: r.from === "beginning" ? "beginning" : "latest",
    });
  };
  const collect = (block: unknown) => {
    if (Array.isArray(block)) block.forEach(b => add(b));
    else if (block && typeof block === "object") for (const [k, v] of Object.entries(block)) add(v, k);
  };
  collect((policy as any).webhooks);
  collect((policy as any).integrations?.webhooks);
  return out;
}

export function matchesEventFilter(filters: string[], type: string): boolean {
  return filters.some(f => f === "*" || f === type || (f.endsWith(".*") && type.startsWith(f.slice(0, -1))));
}

export function signWebhookBody(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** Bounded exponential backoff: 5s, 10s, 20s, … capped at 15 minutes. */
export function webhookBackoffMs(attempts: number, baseMs = 5_000, maxMs = 15 * 60_000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempts - 1));
}

export interface OutboxStore {
  listOutboxEvents(q: OutboxQuery): Promise<OutboxPage> | OutboxPage;
  outboxHead(): Promise<number> | number;
  getOutboxDelivery(subscriber: string): Promise<OutboxDeliveryState | null> | OutboxDeliveryState | null;
  saveOutboxDelivery(state: OutboxDeliveryState): Promise<void> | void;
}

export interface DeliverOptions {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  /** Max events a subscriber is sent per call (one sweeper tick). */
  batch?: number;
  timeoutMs?: number;
  /** Wall-clock budget for the whole pass; remaining work waits for the next call. */
  budgetMs?: number;
}

export interface DeliveryReport { subscriber: string; delivered: number; dead_lettered: number; retry_at?: string; skipped?: boolean }

function retryable(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/** One delivery pass per subscriber. Runs outside Store transactions; each
 *  event is POSTed in order and the cursor only advances past an event once
 *  it was acknowledged (2xx), permanently refused (non-retryable 4xx), or
 *  exhausted max_attempts — at-least-once, in order. */
export async function deliverWebhooks(store: OutboxStore, subscribers: WebhookSubscriber[], opts: DeliverOptions = {}): Promise<DeliveryReport[]> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? (() => new Date());
  const env = opts.env ?? process.env;
  const batch = opts.batch ?? 50;
  const deadline = opts.budgetMs === undefined ? Infinity : Date.now() + opts.budgetMs;
  const reports: DeliveryReport[] = [];
  for (const sub of subscribers) {
    let state = await store.getOutboxDelivery(sub.id);
    if (!state) {
      state = { subscriber: sub.id, cursor: sub.from === "beginning" ? 0 : await store.outboxHead(), attempts: 0,
        next_attempt_at: null, last_status: null, last_error: null, delivered: 0, dead_lettered: 0 };
      await store.saveOutboxDelivery(state);
    }
    const report: DeliveryReport = { subscriber: sub.id, delivered: 0, dead_lettered: 0 };
    reports.push(report);
    if (state.next_attempt_at && new Date(state.next_attempt_at) > now()) {
      report.skipped = true; report.retry_at = state.next_attempt_at; continue;
    }
    const secret = sub.secret_env ? env[sub.secret_env] : undefined;
    let sent = 0; let scanned = 0;
    outer: while (sent < batch && scanned < batch * 20 && Date.now() < deadline) {
      const page = await store.listOutboxEvents({ after: state.cursor, limit: batch });
      if (!page.events.length) break;
      for (const ev of page.events) {
        scanned++;
        if (!matchesEventFilter(sub.events, ev.type)) { state.cursor = ev.id; continue; }
        if (sent >= batch || Date.now() >= deadline) break outer;
        sent++;
        const body = JSON.stringify(ev);
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "user-agent": "underwright-webhook",
          "x-underwright-event": ev.type,
          "x-underwright-event-id": ev.event_id,
          "x-underwright-event-seq": String(ev.id),
          "x-underwright-delivery-attempt": String(state.attempts + 1),
        };
        if (secret) headers["x-underwright-signature-256"] = signWebhookBody(secret, body);
        let status = 0; let error: string | null = null;
        try {
          const res = await fetchImpl(sub.url, { method: "POST", headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) });
          status = res.status;
          await res.body?.cancel().catch(() => undefined);
          if (!res.ok) error = `HTTP ${res.status}`;
        } catch (e: any) {
          error = String(e?.message ?? e);
        }
        state.last_status = status || null;
        state.last_error = error;
        if (!error) {
          state.cursor = ev.id; state.attempts = 0; state.next_attempt_at = null; state.delivered++; report.delivered++;
        } else if ((status === 0 || retryable(status)) && state.attempts + 1 < sub.max_attempts) {
          state.attempts++;
          state.next_attempt_at = new Date(now().getTime() + webhookBackoffMs(state.attempts)).toISOString();
          report.retry_at = state.next_attempt_at;
          await store.saveOutboxDelivery(state);
          break outer;
        } else {
          // Permanent refusal or retries exhausted: dead-letter and move on so
          // one poisoned event cannot wedge the subscriber forever.
          state.cursor = ev.id; state.attempts = 0; state.next_attempt_at = null; state.dead_lettered++; report.dead_lettered++;
        }
        await store.saveOutboxDelivery(state);
      }
    }
    await store.saveOutboxDelivery(state);
  }
  return reports;
}
