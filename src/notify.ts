// gh-59: outbound SMS notifications — the human-side complement to agent
// anti-escalation. The mailbox stays the canonical record; SMS is a
// last-resort push channel layered on the gh-326 outbox.
//
// Shape (underwright.policy.json):
//   "sms": {
//     "enabled": true,
//     "provider": "twilio",
//     "events": ["blocked", "completed", "lease_expired", "dispatch_idle", "digest"],
//     "rate_limit": { "max_per_hour": 10 },
//     "quiet_hours": { "start": "22:00", "end": "07:00", "timezone": "America/New_York" },
//     "account_sid_env": "TWILIO_ACCOUNT_SID", "auth_token_env": "TWILIO_AUTH_TOKEN",
//     "from_env": "UNDERWRIGHT_SMS_FROM", "to_env": "UNDERWRIGHT_SMS_TO"
//   }
//
// Credentials and phone numbers come from the environment only. A policy
// that carries a literal credential is refused (the notifier stays off) so a
// committed policy file can never be the place a secret lives.
//
// Delivery state is durable and backend-neutral: it reuses the outbox
// delivery table through IStore.getOutboxDelivery/saveOutboxDelivery —
//   `sms:<id>`      event cursor + retry/backoff state (same semantics as webhooks)
//   `sms-rate:<id>` rate window: next_attempt_at = window start, delivered =
//                   messages sent in the window, dead_lettered = held/coalesced.

import type { Policy } from "./policy.js";
import { webhookBackoffMs, type OutboxEvent, type OutboxStore } from "./outbox.js";

// ---------------------------------------------------------------------------
// Notifier abstraction

export interface NotifierMessage {
  /** Trigger kind that produced the message (blocked, completed, digest, …). */
  kind: SmsTrigger | "summary";
  text: string;
}

export interface NotifierResult {
  ok: boolean;
  /** Provider HTTP status; 0 for transport errors. */
  status: number;
  /** Transient failures (network, 5xx, 429) are retried; others are not. */
  retryable: boolean;
  /** Secret-free error description. */
  error?: string;
  provider_id?: string;
}

/** Pluggable outbound channel. Implementations must never include
 *  credentials in errors or return values. */
export interface Notifier {
  readonly channel: string;
  readonly provider: string;
  send(message: NotifierMessage): Promise<NotifierResult>;
}

export const SMS_TRIGGERS = ["blocked", "completed", "lease_expired", "dispatch_idle", "digest"] as const;
export type SmsTrigger = typeof SMS_TRIGGERS[number];
export const SMS_PROVIDERS = ["twilio"] as const;
export type SmsProvider = typeof SMS_PROVIDERS[number];

/** Single SMS segment budget we stay under (multi-part is billed per part). */
export const SMS_MAX_CHARS = 320;

export function truncateSms(text: string, max = SMS_MAX_CHARS): string {
  const t = text.replace(/\s+\n/g, "\n").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

/** Mask all but the last 4 digits of a phone number for logs/reports. */
export function maskPhone(n: string): string {
  const digits = n.replace(/\D/g, "");
  return digits.length <= 4 ? "***" : `***${digits.slice(-4)}`;
}

export interface TwilioCredentials { accountSid: string; authToken: string; from: string; to: string }

/** Twilio Programmable Messaging: POST /2010-04-01/Accounts/{sid}/Messages.json,
 *  basic auth, form-encoded To/From/Body. */
export class TwilioSmsNotifier implements Notifier {
  readonly channel = "sms";
  readonly provider = "twilio";
  constructor(
    private readonly creds: TwilioCredentials,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    private readonly baseUrl = "https://api.twilio.com",
    private readonly timeoutMs = 10_000,
  ) {}

  async send(message: NotifierMessage): Promise<NotifierResult> {
    const { accountSid, authToken, from, to } = this.creds;
    const url = `${this.baseUrl}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
    const body = new URLSearchParams({ To: to, From: from, Body: truncateSms(message.text) }).toString();
    const auth = Buffer.from(`${accountSid}:${authToken}`).toString("base64");
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: { authorization: `Basic ${auth}`, "content-type": "application/x-www-form-urlencoded", "user-agent": "underwright-sms" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      let json: any = null;
      try { json = await res.json(); } catch { /* non-JSON body */ }
      if (res.ok) return { ok: true, status: res.status, retryable: false, provider_id: typeof json?.sid === "string" ? json.sid : undefined };
      // Twilio error bodies carry a numeric code + message; neither contains credentials.
      const code = json?.code !== undefined ? ` code ${json.code}` : "";
      return { ok: false, status: res.status, retryable: res.status >= 500 || res.status === 429 || res.status === 408, error: `twilio HTTP ${res.status}${code}` };
    } catch (e: any) {
      return { ok: false, status: 0, retryable: true, error: redact(`twilio transport: ${String(e?.name === "TimeoutError" ? "timeout" : e?.message ?? e)}`, [authToken, accountSid]) };
    }
  }
}

function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join("[redacted]");
  return out;
}

// ---------------------------------------------------------------------------
// Policy

export interface QuietHours { start: number; end: number; timezone: string }

export interface SmsConfig {
  id: string;
  enabled: boolean;
  provider: SmsProvider;
  events: SmsTrigger[];
  max_per_hour: number;
  quiet_hours: QuietHours | null;
  account_sid_env: string;
  auth_token_env: string;
  from_env: string;
  to_env: string;
  /** Problems that kept the notifier off (literal secrets, bad values). */
  problems: string[];
}

const DEFAULT_EVENTS: SmsTrigger[] = ["blocked", "completed", "lease_expired", "dispatch_idle", "digest"];
const DEFAULT_MAX_PER_HOUR = 10;
/** Keys that would carry a credential or phone number literally. */
const LITERAL_SECRET_KEYS = ["auth_token", "account_sid", "token", "api_key", "secret", "password", "from", "to", "phone", "number"];

const TRIGGER_ALIASES: Record<string, SmsTrigger> = {
  blocked: "blocked", "artifact.blocked": "blocked", "task.blocked": "blocked",
  completed: "completed", task_completed: "completed", "task.completed": "completed",
  lease_expired: "lease_expired", claim_reclaimed: "lease_expired", reclaimed: "lease_expired",
  dispatch_idle: "dispatch_idle", "dispatch.idle": "dispatch_idle",
  digest: "digest",
};

function parseHHMM(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]); const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

function validTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

/** SMS notifier config from policy `sms` or `notifiers.sms`. Never throws:
 *  problems are reported and keep the notifier disabled. */
export function getSmsConfig(policy: Policy): SmsConfig {
  const raw = ((policy as any).sms ?? (policy as any).notifiers?.sms) as Record<string, unknown> | undefined;
  const envName = (k: string, d: string) => typeof raw?.[k] === "string" && String(raw[k]).trim() ? String(raw[k]).trim() : d;
  const cfg: SmsConfig = {
    id: "default", enabled: false, provider: "twilio", events: [...DEFAULT_EVENTS], max_per_hour: DEFAULT_MAX_PER_HOUR,
    quiet_hours: null,
    account_sid_env: envName("account_sid_env", "TWILIO_ACCOUNT_SID"),
    auth_token_env: envName("auth_token_env", "TWILIO_AUTH_TOKEN"),
    from_env: envName("from_env", "UNDERWRIGHT_SMS_FROM"),
    to_env: envName("to_env", "UNDERWRIGHT_SMS_TO"),
    problems: [],
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cfg;
  if (typeof raw.id === "string" && raw.id.trim()) cfg.id = raw.id.trim();
  for (const k of LITERAL_SECRET_KEYS) {
    if (raw[k] !== undefined) cfg.problems.push(`sms.${k} must not be set in policy: credentials and phone numbers come from the environment (name the variable with account_sid_env/auth_token_env/from_env/to_env)`);
  }
  const provider = raw.provider === undefined ? "twilio" : String(raw.provider);
  if (!(SMS_PROVIDERS as readonly string[]).includes(provider)) cfg.problems.push(`sms.provider "${provider}" is not supported (${SMS_PROVIDERS.join(", ")})`);
  if (Array.isArray(raw.events)) {
    const evs = raw.events.map(e => TRIGGER_ALIASES[String(e).trim().toLowerCase()]);
    raw.events.forEach((e, i) => { if (!evs[i]) cfg.problems.push(`sms.events: unknown trigger "${String(e)}" (${SMS_TRIGGERS.join(", ")})`); });
    cfg.events = [...new Set(evs.filter((e): e is SmsTrigger => !!e))];
  }
  const rl = raw.rate_limit as Record<string, unknown> | undefined;
  const mph = rl && typeof rl === "object" ? rl.max_per_hour : raw.max_per_hour;
  if (mph !== undefined) {
    const n = Number(mph);
    if (Number.isInteger(n) && n >= 1 && n <= 1000) cfg.max_per_hour = n;
    else cfg.problems.push("sms.rate_limit.max_per_hour must be an integer 1-1000");
  }
  const qh = raw.quiet_hours as Record<string, unknown> | undefined;
  if (qh !== undefined) {
    const start = parseHHMM(qh?.start); const end = parseHHMM(qh?.end);
    const tz = typeof qh?.timezone === "string" && qh.timezone.trim() ? qh.timezone.trim() : "UTC";
    if (start === null || end === null) cfg.problems.push('sms.quiet_hours needs start and end as "HH:MM"');
    else if (!validTimezone(tz)) cfg.problems.push(`sms.quiet_hours.timezone "${tz}" is not a valid IANA zone`);
    else if (start !== end) cfg.quiet_hours = { start, end, timezone: tz };
  }
  cfg.enabled = raw.enabled !== false && cfg.problems.length === 0 && cfg.events.length > 0;
  return cfg;
}

/** Resolve credentials from the environment. Returns the env var *names*
 *  that are missing (never values). */
export function resolveSmsCredentials(cfg: SmsConfig, env: NodeJS.ProcessEnv = process.env): { creds?: TwilioCredentials; missing: string[] } {
  const pick = (name: string) => (env[name] ?? "").trim();
  const vals = { accountSid: pick(cfg.account_sid_env), authToken: pick(cfg.auth_token_env), from: pick(cfg.from_env), to: pick(cfg.to_env) };
  const missing = ([["accountSid", cfg.account_sid_env], ["authToken", cfg.auth_token_env], ["from", cfg.from_env], ["to", cfg.to_env]] as const)
    .filter(([k]) => !vals[k]).map(([, n]) => n);
  return missing.length ? { missing } : { creds: vals, missing };
}

/** Build the configured notifier, or null with a reason when SMS is off. */
export function createSmsNotifier(cfg: SmsConfig, opts: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; baseUrl?: string } = {}): { notifier: Notifier | null; reason?: string } {
  if (cfg.problems.length) return { notifier: null, reason: `invalid sms policy: ${cfg.problems.join("; ")}` };
  if (!cfg.enabled) return { notifier: null, reason: "disabled" };
  const { creds, missing } = resolveSmsCredentials(cfg, opts.env);
  if (!creds) return { notifier: null, reason: `missing env: ${missing.join(", ")}` };
  return { notifier: new TwilioSmsNotifier(creds, opts.fetchImpl, opts.baseUrl) };
}

// ---------------------------------------------------------------------------
// Quiet hours + rate limiting

function minuteOfDay(now: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const h = Number(parts.find(p => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find(p => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** True when `now` falls inside quiet hours (start inclusive, end exclusive;
 *  windows may wrap midnight). */
export function inQuietHours(q: QuietHours | null, now: Date): boolean {
  if (!q) return false;
  const m = minuteOfDay(now, q.timezone);
  return q.start < q.end ? m >= q.start && m < q.end : m >= q.start || m < q.end;
}

/** Earliest instant (minute resolution) after `now` that is outside quiet hours. */
export function quietHoursEnd(q: QuietHours, now: Date): Date {
  const t = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  for (let i = 0; i < 24 * 60 + 1; i++) {
    t.setTime(t.getTime() + 60_000);
    if (!inQuietHours(q, t)) return t;
  }
  return t;
}

const HOUR_MS = 3_600_000;

interface RateWindow { start: number; sent: number; held: number }

type DeliveryStateStore = Pick<OutboxStore, "getOutboxDelivery" | "saveOutboxDelivery">;

async function loadRate(store: DeliveryStateStore, id: string, now: Date): Promise<RateWindow> {
  const st = await store.getOutboxDelivery(`sms-rate:${id}`);
  const start = st?.next_attempt_at ? Date.parse(st.next_attempt_at) : NaN;
  if (!st || !Number.isFinite(start) || now.getTime() - start >= HOUR_MS) return { start: now.getTime(), sent: 0, held: 0 };
  return { start, sent: st.delivered, held: st.dead_lettered };
}

async function saveRate(store: DeliveryStateStore, id: string, w: RateWindow): Promise<void> {
  await store.saveOutboxDelivery({
    subscriber: `sms-rate:${id}`, cursor: 0, attempts: 0, next_attempt_at: new Date(w.start).toISOString(),
    last_status: null, last_error: null, delivered: w.sent, dead_lettered: w.held,
  });
}

// ---------------------------------------------------------------------------
// Triggers

/** SMS trigger for an outbox event, or null when the event is not one. */
export function smsTriggerFor(ev: OutboxEvent): SmsTrigger | null {
  switch (ev.type) {
    case "artifact.posted": return ev.payload.kind === "blocked" ? "blocked" : null;
    case "task.completed": return "completed";
    case "task.released": return ev.payload.action === "lease_expired" ? "lease_expired" : null;
    case "dispatch.idle": return "dispatch_idle";
    default: return null;
  }
}

export function formatSmsEvent(trigger: SmsTrigger, ev: OutboxEvent, title?: string): string {
  const task = ev.task_id ?? ev.entity_id;
  const t = title ? ` (${title})` : "";
  switch (trigger) {
    case "blocked": return `[underwright] BLOCKED ${task}${t} by ${ev.actor} — needs a human. Artifact ${ev.entity_id}; see mailbox.`;
    case "completed": return `[underwright] Done: ${task}${t} by ${ev.actor}`;
    case "lease_expired": return `[underwright] Lease expired: ${task}${t} from ${String(ev.payload.agent_id ?? ev.actor)}${ev.payload.reopened ? " → reopened" : ""}`;
    case "dispatch_idle": return `[underwright] Dispatch idle: ${task}${t} assigned to ${String(ev.payload.agent_id ?? "?")} not picked up (${String(ev.payload.reason ?? "idle")})`;
    default: return `[underwright] ${trigger}: ${task}${t}`;
  }
}

export interface SmsDeliverOptions {
  now?: () => Date;
  batch?: number;
  /** Optional title lookup for richer messages (IStore.getTask). */
  getTask?: (id: string) => unknown;
}

export interface SmsDeliveryReport {
  sent: number;
  coalesced: number;
  failed: number;
  held?: "quiet_hours" | "rate_limit" | "backoff";
  retry_at?: string;
}

/** One SMS delivery pass over the outbox. Runs outside Store transactions.
 *  Matching events go out in order; the cursor advances only past events
 *  that were sent, coalesced, or permanently refused. Quiet hours and an
 *  exhausted rate budget hold events (cursor unmoved) until they end; when
 *  more events are pending than the remaining budget, the last allowed
 *  message summarizes the rest so a burst becomes one text. */
export async function deliverSms(store: OutboxStore, cfg: SmsConfig, notifier: Notifier, opts: SmsDeliverOptions = {}): Promise<SmsDeliveryReport> {
  const now = opts.now ?? (() => new Date());
  const batch = opts.batch ?? 50;
  const report: SmsDeliveryReport = { sent: 0, coalesced: 0, failed: 0 };
  const key = `sms:${cfg.id}`;
  let state = await store.getOutboxDelivery(key);
  if (!state) {
    state = { subscriber: key, cursor: await store.outboxHead(), attempts: 0, next_attempt_at: null,
      last_status: null, last_error: null, delivered: 0, dead_lettered: 0 };
    await store.saveOutboxDelivery(state);
  }
  if (state.next_attempt_at && new Date(state.next_attempt_at) > now()) {
    report.held = "backoff"; report.retry_at = state.next_attempt_at; return report;
  }
  if (inQuietHours(cfg.quiet_hours, now())) {
    report.held = "quiet_hours"; report.retry_at = quietHoursEnd(cfg.quiet_hours!, now()).toISOString(); return report;
  }

  // Collect pending matching events (bounded scan); skip non-matching ones.
  const pending: { ev: OutboxEvent; trigger: SmsTrigger }[] = [];
  let scanCursor = state.cursor; let scanned = 0;
  while (pending.length < batch && scanned < batch * 20) {
    const page = await store.listOutboxEvents({ after: scanCursor, limit: batch });
    if (!page.events.length) break;
    for (const ev of page.events) {
      scanned++;
      scanCursor = ev.id;
      const trig = smsTriggerFor(ev);
      if (trig && cfg.events.includes(trig)) { pending.push({ ev, trigger: trig }); if (pending.length >= batch) break; }
    }
  }
  if (!pending.length) {
    if (scanCursor !== state.cursor) { state.cursor = scanCursor; await store.saveOutboxDelivery(state); }
    return report;
  }

  const rate = await loadRate(store, cfg.id, now());
  const budget = cfg.max_per_hour - rate.sent;
  if (budget <= 0) {
    // Hold from the first pending event; non-matching events before it are
    // skipped so the next pass does not rescan them. Once the window rolls
    // over, the held backlog is coalesced into the new budget.
    state.cursor = Math.max(state.cursor, pending[0].ev.id - 1);
    rate.held = pending.length;
    await saveRate(store, cfg.id, rate);
    await store.saveOutboxDelivery(state);
    report.held = "rate_limit"; report.retry_at = new Date(rate.start + HOUR_MS).toISOString(); return report;
  }

  const titleOf = async (ev: OutboxEvent): Promise<string | undefined> => {
    if (!opts.getTask || !ev.task_id) return undefined;
    try { const t: any = await opts.getTask(ev.task_id); return typeof t?.title === "string" ? t.title.slice(0, 80) : undefined; } catch { return undefined; }
  };

  const individual = pending.length <= budget ? pending : pending.slice(0, budget - 1);
  const rest = pending.slice(individual.length);
  const messages: { msg: NotifierMessage; through: number; covers: number }[] = [];
  for (const p of individual) messages.push({ msg: { kind: p.trigger, text: formatSmsEvent(p.trigger, p.ev, await titleOf(p.ev)) }, through: p.ev.id, covers: 1 });
  if (rest.length) {
    const counts = new Map<SmsTrigger, string[]>();
    for (const p of rest) counts.set(p.trigger, [...(counts.get(p.trigger) ?? []), p.ev.task_id ?? p.ev.entity_id]);
    const parts = [...counts].map(([k, ids]) => `${ids.length} ${k} (${[...new Set(ids)].slice(0, 4).join(", ")}${ids.length > 4 ? ", …" : ""})`);
    messages.push({ msg: { kind: "summary", text: `[underwright] ${rest.length} more updates (rate limit ${cfg.max_per_hour}/h): ${parts.join("; ")}. Details in mailbox.` }, through: rest[rest.length - 1].ev.id, covers: rest.length });
  }

  for (const m of messages) {
    const res = await notifier.send(m.msg);
    state.last_status = res.status || null;
    state.last_error = res.ok ? null : (res.error ?? "send failed");
    if (res.ok) {
      state.cursor = m.through; state.attempts = 0; state.next_attempt_at = null; state.delivered++;
      rate.sent++; report.sent++;
      if (m.covers > 1) report.coalesced += m.covers;
    } else if (res.retryable && state.attempts + 1 < 8) {
      state.attempts++;
      state.next_attempt_at = new Date(now().getTime() + webhookBackoffMs(state.attempts)).toISOString();
      report.failed++; report.held = "backoff"; report.retry_at = state.next_attempt_at;
      break;
    } else {
      // Permanent refusal (bad number, auth) or retries exhausted: drop and
      // move on — the mailbox still holds the record.
      state.cursor = m.through; state.attempts = 0; state.next_attempt_at = null; state.dead_lettered++; report.failed++;
    }
    await store.saveOutboxDelivery(state);
  }
  // Non-matching events scanned past the last pending one are safe to skip
  // only if every message went out.
  if (!report.held && scanCursor > state.cursor) state.cursor = scanCursor;
  rate.held = 0;
  await saveRate(store, cfg.id, rate);
  await store.saveOutboxDelivery(state);
  return report;
}

/** Send one ad-hoc SMS (e.g. a scheduled digest) under the same quiet-hours
 *  and rate-limit gates as event delivery. */
export async function sendSmsMessage(
  store: DeliveryStateStore, cfg: SmsConfig, notifier: Notifier,
  msg: NotifierMessage, now: Date = new Date(),
): Promise<{ sent: boolean; reason?: string; error?: string }> {
  if (msg.kind !== "summary" && !cfg.events.includes(msg.kind)) return { sent: false, reason: "filtered" };
  if (inQuietHours(cfg.quiet_hours, now)) return { sent: false, reason: "quiet_hours" };
  const rate = await loadRate(store, cfg.id, now);
  if (rate.sent >= cfg.max_per_hour) return { sent: false, reason: "rate_limit" };
  const res = await notifier.send(msg);
  if (!res.ok) return { sent: false, reason: "provider_error", error: res.error };
  rate.sent++;
  await saveRate(store, cfg.id, rate);
  return { sent: true };
}

/** Policy → configured notifier → one delivery pass. No-op when SMS is off. */
export async function runSmsDelivery(store: OutboxStore & { getTask?: (id: string) => unknown }, policy: Policy,
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; now?: () => Date; baseUrl?: string } = {}): Promise<SmsDeliveryReport | null> {
  const cfg = getSmsConfig(policy);
  if (!cfg.enabled) return null;
  const { notifier } = createSmsNotifier(cfg, opts);
  if (!notifier) return null;
  return deliverSms(store, cfg, notifier, { now: opts.now, getTask: store.getTask?.bind(store) });
}
