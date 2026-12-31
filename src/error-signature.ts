// gh-800: identical environment failures must not be re-dispatched to the
// same (node, harness). A normalized signature (harness + first error line,
// paths and ids scrubbed) is counted per pair. Two hits inside the rolling
// window trip the breaker; dispatch skips that pair until a passing smoke
// re-attests it. A retry of the same task also has to change node, harness,
// or seat — when nothing else can run it, the task defers with the signature
// named instead of burning another attempt.
import { createHash } from "node:crypto";
import { launchableHarnesses } from "./node-dispatch.js";
import { classifyJobOutcome, type JobOutcomeClass } from "./provider-health.js";
import { seatKeyOfEnv, seatNameOf, seatRosterFor } from "./seats.js";

/** Rolling window for signature counts and for how long a trip stays open. */
export const SIGNATURE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Two identical signatures trip; the third dispatch of that pair must not run. */
export const SIGNATURE_TRIP = 2;

const BREAKER_CLASSES = new Set<JobOutcomeClass>(["env_broken", "permission_refused", "auth"]);

/** Environment / auth / permission failures trip the breaker. Quota has its
 *  own exhaustion path, and work failures must keep flowing. */
export function signatureBreaks(result: string | null | undefined): boolean {
  const kind = classifyJobOutcome(result);
  return kind != null && BREAKER_CLASSES.has(kind);
}

export interface NormalizedSignature {
  hash: string;
  /** `harness|scrubbed first line` — the name that shows up in decisions. */
  text: string;
}

const SKIP_LINE = /^(?:omnigent session:|omnigent:|UW-RESULT\b)/i;

export function firstErrorLine(result: string | null | undefined): string | null {
  for (const raw of (result ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || SKIP_LINE.test(line)) continue;
    return line.slice(0, 400);
  }
  return null;
}

/** Drop paths, uuids, and long ids so the same env fault hashes together
 *  across seats and worktrees. */
export function scrubErrorLine(line: string): string {
  return line
    .replace(/"(?:\/|~\/|[A-Za-z]:\\)[^"]*"/g, '"<path>"')
    .replace(/(?:^|[\s=])(?:\/|~\/)(?:[\w.@+-]+\/)*[\w.@+-]+/g, (m) => (/^[\s=]/.test(m) ? m[0] : "") + "<path>")
    .replace(/\b[A-Za-z]:\\(?:[^\\\s"]+\\)*[^\\\s"]+/g, "<path>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b(?:job|attempt|task)-[0-9a-z]+\b/gi, "<id>")
    .replace(/\bgh-\d+\b/g, "<id>")
    .replace(/\b\d{5,}\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function normalizeErrorSignature(harness: string, result: string | null | undefined): NormalizedSignature | null {
  const line = firstErrorLine(result);
  if (!line) return null;
  const scrubbed = scrubErrorLine(line);
  if (!scrubbed) return null;
  const text = `${harness}|${scrubbed}`;
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 20);
  return { hash, text };
}

export function signatureReason(text: string): string {
  return `error_signature:${text}`;
}

/** Short label for the probe line (`CODEX_HOME x222`). */
export function signatureLabel(text: string): string {
  const line = text.includes("|") ? text.slice(text.indexOf("|") + 1) : text;
  if (/CODEX_HOME/i.test(line)) return "CODEX_HOME";
  if (/permission/i.test(line)) return "permission";
  if (/ENOENT|command not found|no such file/i.test(line)) return "ENOENT";
  return line.slice(0, 48);
}

export function nextFailureCount(prior: { failures: number; last_at: string } | null, nowMs: number): { failures: number; rolled: boolean } {
  if (!prior) return { failures: 1, rolled: true };
  const last = Date.parse(prior.last_at);
  if (!Number.isFinite(last) || nowMs - last > SIGNATURE_WINDOW_MS) return { failures: 1, rolled: true };
  return { failures: prior.failures + 1, rolled: false };
}

export function isTripped(failures: number): boolean {
  return failures >= SIGNATURE_TRIP;
}

export function signatureDeferUntil(nowMs: number): string {
  return new Date(nowMs + SIGNATURE_WINDOW_MS).toISOString();
}

export interface SignatureBoardNode {
  id: string;
  capabilities_json: string;
  seen_at: string | null;
}
export interface SignatureBoard {
  rows: SignatureRow[];
  nodes: SignatureBoardNode[];
}

export interface SignatureRow {
  node_id: string;
  harness: string;
  signature: string;
  signature_text: string;
  failures: number;
  last_at: string;
  tripped: number;
}

export function normalizeSignatureRow(r: {
  node_id: unknown; harness: unknown; signature: unknown; signature_text: unknown;
  failures: unknown; last_at: unknown; tripped: unknown;
}): SignatureRow {
  const last = r.last_at instanceof Date ? r.last_at.toISOString() : String(r.last_at ?? "");
  return {
    node_id: String(r.node_id ?? ""),
    harness: String(r.harness ?? ""),
    signature: String(r.signature ?? ""),
    signature_text: String(r.signature_text ?? ""),
    failures: Number(r.failures) || 0,
    last_at: last,
    tripped: Number(r.tripped) ? 1 : 0,
  };
}

export function signatureRowOpen(row: SignatureRow, nowMs: number): boolean {
  if (!row.tripped && row.failures < SIGNATURE_TRIP) return false;
  const last = Date.parse(row.last_at);
  if (Number.isFinite(last) && nowMs - last > SIGNATURE_WINDOW_MS) return false;
  return row.tripped === 1 || row.failures >= SIGNATURE_TRIP;
}

/** A passing smoke restores the pair only when it is at least as new as the
 *  failure that tripped the breaker. An older cached pass does not. */
export function smokeClearsSignature(smoke: { ok?: boolean; at?: string } | undefined, newestLastAt: string | null): boolean {
  if (!smoke?.ok || !newestLastAt) return false;
  const at = Date.parse(smoke.at ?? "");
  const last = Date.parse(newestLastAt);
  if (!Number.isFinite(at) || !Number.isFinite(last)) return false;
  return at >= last;
}

export interface PriorFail {
  node_id: string;
  harness: string;
  seat: string | null;
  signature_text: string;
}

/** Last failed dispatch attempt, when it was an environment-class signature.
 *  Work failures do not constrain the next placement. */
export function priorFromJob(job: {
  target_node_id: string;
  agent_id: string;
  node_spec: string | null;
  result: string | null;
}): PriorFail | null {
  if (!signatureBreaks(job.result)) return null;
  const harness = (job.agent_id ?? "").split("@")[0];
  if (!harness) return null;
  const sig = normalizeErrorSignature(harness, job.result);
  if (!sig) return null;
  let seat: string | null = null;
  try { seat = seatKeyOfEnv(JSON.parse(job.node_spec || "{}").env); } catch { /* spec unreadable */ }
  return { node_id: job.target_node_id, harness, seat, signature_text: sig.text };
}

/** Next seat env for a same-node same-harness retry, or null when the roster
 *  cannot offer a different seat. The unnamed first attempt counts as the
 *  roster's first seat — that is what the node would have run. */
export function rotateSeatEnv(harness: string, priorSeat: string | null, policy: unknown): Record<string, string> | null {
  const roster = seatRosterFor(harness, policy);
  if (!roster.length) return null;
  const prior = priorSeat ? seatNameOf(priorSeat) : seatNameOf(roster[0]);
  const next = roster.find(s => seatNameOf(s) !== prior);
  if (!next) return null;
  const env: Record<string, string> = {
    UW_SEAT: seatNameOf(next),
    UW_SEATS_TRIED: prior,
    UW_CODEX_SEATS_TRIED: prior,
  };
  if (harness === "codex") env.CODEX_HOME = next;
  return env;
}

export interface SignatureDecision {
  decision: "skip_pair" | "retry_must_change";
  reason: string;
  harness: string;
  signature?: string;
}

export interface SignaturePlan {
  avoid: string[];
  decisions: SignatureDecision[];
  /** Attach this env when the matcher picks `harness` (seat rotation). */
  seatEnv: { harness: string; env: Record<string, string> } | null;
  /** No legal placement here and nowhere else can take the task. */
  defer: { harness: string; reason: string } | null;
}

export function planSignatureDispatch(input: {
  nodeId: string;
  launchable: string[];
  backoffAvoid: ReadonlySet<string>;
  open: SignatureRow[];
  prior: PriorFail | null;
  policy: unknown;
  otherNodeCanRun: boolean;
  nowMs: number;
}): SignaturePlan {
  const open = new Map<string, SignatureRow>();
  for (const row of input.open) {
    if (row.node_id !== input.nodeId || !signatureRowOpen(row, input.nowMs)) continue;
    const prev = open.get(row.harness);
    if (!prev || row.failures > prev.failures) open.set(row.harness, row);
  }
  const avoid = new Set<string>();
  const decisions: SignatureDecision[] = [];
  for (const harness of input.launchable) {
    const breaker = open.get(harness);
    if (!breaker) continue;
    avoid.add(harness);
    decisions.push({
      decision: "skip_pair",
      reason: signatureReason(breaker.signature_text),
      harness,
      signature: breaker.signature,
    });
  }

  let seatEnv: SignaturePlan["seatEnv"] = null;
  const prior = input.prior;
  if (prior && prior.node_id === input.nodeId && input.launchable.includes(prior.harness)
      && !avoid.has(prior.harness) && !input.backoffAvoid.has(prior.harness)) {
    const env = rotateSeatEnv(prior.harness, prior.seat, input.policy);
    if (env) {
      seatEnv = { harness: prior.harness, env };
      decisions.push({ decision: "retry_must_change", reason: `seat:${env.UW_SEAT}`, harness: prior.harness });
    } else {
      avoid.add(prior.harness);
      decisions.push({ decision: "retry_must_change", reason: signatureReason(prior.signature_text), harness: prior.harness });
    }
  }

  const remaining = input.launchable.filter(h => !avoid.has(h) && !input.backoffAvoid.has(h));
  let defer: SignaturePlan["defer"] = null;
  if (remaining.length === 0 && decisions.length > 0 && !input.otherNodeCanRun) {
    const named = decisions.find(d => d.decision === "skip_pair") ?? decisions[decisions.length - 1];
    defer = { harness: named.harness, reason: named.reason };
  }
  return { avoid: [...avoid], decisions, seatEnv, defer };
}

export function openHarnessesByNode(rows: SignatureRow[], nowMs: number): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!signatureRowOpen(row, nowMs)) continue;
    const set = map.get(row.node_id) ?? new Set<string>();
    set.add(row.harness);
    map.set(row.node_id, set);
  }
  return map;
}

/** Another fresh node has a launchable harness the breaker has not opened. */
export function anotherNodeCanRun(input: {
  selfId: string;
  nodes: Array<{ id: string; capabilities_json: string; seen_at: string | null }>;
  openByNode: Map<string, Set<string>>;
  harnessOrder: string[];
  nowMs: number;
  freshMs?: number;
}): boolean {
  const fresh = input.freshMs ?? 10 * 60_000;
  for (const node of input.nodes) {
    if (node.id === input.selfId) continue;
    const seen = node.seen_at ? Date.parse(node.seen_at) : NaN;
    if (!Number.isFinite(seen) || input.nowMs - seen > fresh) continue;
    const tripped = input.openByNode.get(node.id) ?? new Set<string>();
    const ready = launchableHarnesses(node.capabilities_json || "{}", input.harnessOrder, input.nowMs);
    if (ready.some(h => !tripped.has(h))) return true;
  }
  return false;
}

export function laterIso(a: unknown, b: unknown): string | null {
  const iso = (v: unknown) => v instanceof Date ? v.toISOString() : typeof v === "string" && v ? v : "";
  const left = iso(a);
  const right = iso(b);
  if (!left) return right || null;
  if (!right) return left;
  return left > right ? left : right;
}

export interface SignatureJob {
  node_id: string | null;
  harness: string;
  result: string | null;
  finished_at?: string | null;
}

export interface SignatureRepeat {
  node_id: string;
  harness: string;
  signature: string;
  text: string;
  count: number;
  label: string;
}

/** (node, harness, signature) counts inside the rolling window. The probe
 *  FAILs when any count exceeds SIGNATURE_TRIP. */
export function countSignatureRepeats(jobs: SignatureJob[], nowMs = Date.now()): SignatureRepeat[] {
  const map = new Map<string, SignatureRepeat>();
  for (const job of jobs) {
    if (!job.node_id || !job.harness) continue;
    if (job.finished_at) {
      const at = Date.parse(job.finished_at);
      if (Number.isFinite(at) && nowMs - at > SIGNATURE_WINDOW_MS) continue;
    }
    if (!signatureBreaks(job.result)) continue;
    const sig = normalizeErrorSignature(job.harness, job.result);
    if (!sig) continue;
    const key = `${job.node_id}\0${job.harness}\0${sig.hash}`;
    const cur = map.get(key) ?? {
      node_id: job.node_id, harness: job.harness, signature: sig.hash, text: sig.text, count: 0, label: signatureLabel(sig.text),
    };
    cur.count++;
    map.set(key, cur);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label) || a.node_id.localeCompare(b.node_id));
}
