// gh-749 (ADR-0017 UI): pure helpers behind the human decision inbox.
// The dashboard renders these; answers never bypass the core tools — the
// dashboard calls the same record+mirror path as the `record_decision` MCP tool.
import type { DecisionRow } from "./istore.js";

export type AuthVia = "open" | "bearer" | "query" | "cookie";

/** Who may answer. Fails closed: open (no token configured) and missing
 *  credentials are unauthenticated. A platform principal (e.g. Databricks
 *  Apps identity) must appear on the `deciders` allowlist; a token session
 *  answers as the operator and is checked against the allowlist too when one
 *  is configured. */
export function answerGate(via: AuthVia | undefined, principal: string | undefined, deciders: string[] | undefined, operator: string): { ok: boolean; reason?: string; decider?: string } {
  const authed = principal !== undefined || (via !== undefined && via !== "open");
  if (!authed) return { ok: false, reason: "unauthenticated" };
  const list = (deciders ?? []).map(s => s.trim()).filter(Boolean);
  const who = principal ?? operator;
  if (list.length && !list.includes(who)) return { ok: false, reason: "not a decider", decider: who };
  if (principal !== undefined && !list.includes(principal)) return { ok: false, reason: "not a decider", decider: principal };
  return { ok: true, decider: who };
}

export interface PeerBoard { board: string; url: string; token_env?: string }

/** `decisions` block of underwright.policy.json. */
export function decisionsPolicy(policy: any): { board: string; deciders: string[]; peers: PeerBoard[] } {
  const raw = policy && typeof policy.decisions === "object" && policy.decisions ? policy.decisions : {};
  const board = typeof raw.board === "string" && raw.board.trim() ? raw.board.trim() : "local";
  const deciders = Array.isArray(raw.deciders) ? raw.deciders.filter((s: unknown): s is string => typeof s === "string") : [];
  const peers: PeerBoard[] = Array.isArray(raw.peer_boards)
    ? raw.peer_boards.filter((p: any) => p && typeof p.board === "string" && typeof p.url === "string").map((p: any) => ({ board: p.board, url: p.url.replace(/\/+$/, ""), token_env: typeof p.token_env === "string" ? p.token_env : undefined }))
    : [];
  return { board, deciders, peers };
}

/** History classification. Superseded wins: a later decision replaced it. */
export type HistoryKind = "pending" | "answered" | "expired-default" | "expired" | "superseded";
export function classifyDecision(row: Pick<DecisionRow, "id" | "status" | "decider">, superseded: Set<string>): HistoryKind {
  if (superseded.has(row.id)) return "superseded";
  if (row.status === "pending") return "pending";
  if (row.status === "expired") return "expired";
  if (row.decider === "system:expiry") return "expired-default";
  return "answered";
}

export function supersededIds(rows: Pick<DecisionRow, "supersedes">[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) if (r.supersedes) out.add(r.supersedes);
  return out;
}

export interface BoardQueue { board: string; pending: DecisionRow[]; history: DecisionRow[]; error?: string; url?: string }

/** Fetch a peer board's /decisions.json. Never throws: an unreachable peer is
 *  reported as an error entry so the queue still renders the other boards. */
export async function fetchPeerQueue(peer: PeerBoard, env: Record<string, string | undefined>, fetchImpl: typeof fetch = fetch, timeoutMs = 4000): Promise<BoardQueue> {
  const headers: Record<string, string> = {};
  const token = peer.token_env ? env[peer.token_env] : undefined;
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const res = await fetchImpl(`${peer.url}/decisions.json`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { board: peer.board, pending: [], history: [], error: `HTTP ${res.status}`, url: peer.url };
    const body: any = await res.json();
    return { board: peer.board, pending: Array.isArray(body.pending) ? body.pending : [], history: Array.isArray(body.history) ? body.history : [], url: peer.url };
  } catch (e: any) {
    return { board: peer.board, pending: [], history: [], error: e?.message ?? String(e), url: peer.url };
  }
}
