// Agent registry + delivery observability (gh-113): pure decisions shared by
// both stores. Stores persist rows; this module derives presence, recipient
// suggestions, and delivery warnings.

import { isSystemActor } from "./dispatcher.js";

/** Presence windows, mirroring node liveness: live <5m, idle <30m, else stale. */
export const AGENT_LIVE_MS = 5 * 60_000;
export const AGENT_IDLE_MS = 30 * 60_000;

export type AgentPresence = "live" | "idle" | "stale";

/** Recipients that are always deliverable without a registry row. `human` is
 *  the escalation sink every agent is told to message. */
export const RESERVED_RECIPIENTS: ReadonlySet<string> = new Set(["human"]);

export interface AgentRow {
  agent_id: string;
  harness: string | null;
  host: string | null;
  model: string | null;
  registered_at: string;
  last_seen: string;
  last_inbox_at: string | null;
}

export interface AgentView extends AgentRow {
  presence: AgentPresence;
  last_seen_age_s: number | null;
}

/** `harness@host` by convention (claude@minipc); anything else has neither. */
export function parseAgentId(agentId: string): { harness: string | null; host: string | null } {
  const at = agentId.indexOf("@");
  if (at <= 0 || at === agentId.length - 1) return { harness: null, host: null };
  return { harness: agentId.slice(0, at), host: agentId.slice(at + 1) };
}

/** Audit entity types whose actor is an agent doing board work. Node
 *  heartbeats, job runners, and schedulers act as machinery, not mailboxes. */
export const AGENT_ACTIVITY_ENTITIES: ReadonlySet<string> = new Set([
  "task", "artifact", "evidence", "helper", "locks", "message", "watch",
]);

/** Control-plane actors that send mail but are not agents to message back. */
const NON_AGENT_ACTORS = new Set(["human", "scheduler", "starvation-monitor", "capabilities", "lease-sweeper"]);

/** Ids that should land in the registry when they act. */
export function isRegistrableActor(agentId: string | null | undefined): agentId is string {
  if (!agentId || typeof agentId !== "string") return false;
  if (isSystemActor(agentId) || NON_AGENT_ACTORS.has(agentId) || RESERVED_RECIPIENTS.has(agentId)) return false;
  return agentId.trim().length > 0 && agentId.length <= 200;
}

function toMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return Date.parse(String(value ?? ""));
}

export function presenceOf(lastSeen: unknown, now = Date.now()): AgentPresence {
  const seen = toMs(lastSeen);
  if (!Number.isFinite(seen)) return "stale";
  const age = now - seen;
  if (age < AGENT_LIVE_MS) return "live";
  if (age < AGENT_IDLE_MS) return "idle";
  return "stale";
}

export function agentView(row: AgentRow, now = Date.now()): AgentView {
  const seen = toMs(row.last_seen);
  return {
    ...row,
    presence: presenceOf(row.last_seen, now),
    last_seen_age_s: Number.isFinite(seen) ? Math.max(0, Math.round((now - seen) / 1000)) : null,
  };
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

/** Registered ids close to `target`: case-insensitive equality, substring /
 *  same-harness-or-host hits, or edit distance within ~a third of the length. */
export function nearMatches(target: string, candidates: Iterable<string>, limit = 3): string[] {
  const t = target.toLowerCase();
  const { harness, host } = parseAgentId(t);
  const scored: { id: string; score: number }[] = [];
  for (const id of candidates) {
    const c = id.toLowerCase();
    const d = levenshtein(t, c);
    let score = d;
    if (c === t) score = 0;
    else if (t.length >= 3 && (c.includes(t) || t.includes(c))) score = Math.min(score, 1);
    else {
      const p = parseAgentId(c);
      if ((harness && p.harness === harness) || (host && p.host === host)) score = Math.min(score, 2);
    }
    const budget = Math.max(2, Math.ceil(Math.max(t.length, c.length) / 3));
    if (score <= budget) scored.push({ id, score });
  }
  return scored.sort((a, b) => a.score - b.score || a.id.localeCompare(b.id)).slice(0, limit).map((s) => s.id);
}

export interface RecipientPresence {
  agent_id: string;
  presence: AgentPresence | "reserved";
  last_seen: string | null;
  last_seen_age_s: number | null;
  last_inbox_at: string | null;
  unread: number;
}

export const UNREAD_BACKLOG_WARN = 10;

/** Warnings a sender should see before assuming a message will be read soon. */
export function deliveryWarnings(p: RecipientPresence, now = Date.now()): string[] {
  if (p.presence === "reserved") return [];
  const out: string[] = [];
  const mins = p.last_seen_age_s == null ? null : Math.round(p.last_seen_age_s / 60);
  if (p.presence === "idle")
    out.push(`recipient idle: last seen ${mins}m ago — it will see this on its next inbox read`);
  if (p.presence === "stale")
    out.push(`recipient stale: last seen ${mins == null ? "never" : `${mins}m ago`} — it may never read this; prefer a live agent or post_artifact on the task`);
  if (!p.last_inbox_at) out.push("recipient has never read its inbox");
  else {
    const read = toMs(p.last_inbox_at);
    if (Number.isFinite(read) && now - read >= AGENT_IDLE_MS && p.presence === "live")
      out.push(`recipient is active but has not read its inbox for ${Math.round((now - read) / 60_000)}m`);
  }
  if (p.unread >= UNREAD_BACKLOG_WARN) out.push(`recipient has ${p.unread} unread messages queued`);
  return out;
}

export function reservedPresence(agentId: string, unread: number): RecipientPresence {
  return { agent_id: agentId, presence: "reserved", last_seen: null, last_seen_age_s: null, last_inbox_at: null, unread };
}

export function recipientPresence(row: AgentRow, unread: number, now = Date.now()): RecipientPresence {
  const v = agentView(row, now);
  return {
    agent_id: row.agent_id,
    presence: v.presence,
    last_seen: row.last_seen == null ? null : String(row.last_seen),
    last_seen_age_s: v.last_seen_age_s,
    last_inbox_at: row.last_inbox_at == null ? null : String(row.last_inbox_at),
    unread,
  };
}

export interface DeliverMessageArgs {
  to: string;
  from: string;
  body: string;
  task_id?: string;
  kind?: string;
}

export interface RegisterAgentArgs {
  agent_id: string;
  harness?: string;
  host?: string;
  model?: string;
}
