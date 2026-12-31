/** Per-provider health rollup for the board/dashboard: attested quota state
 *  aggregated across nodes plus execution-detected issues from recent job
 *  results. Token-level burn arrives with usage sampling (gh-149); until then
 *  job counts are the activity signal. */

export type IssueKind = "billing" | "rate_limit" | "auth" | "config" | "aborted" | "other";

/** Outcome of a per-harness smoke job (gh-288): attestation means proven. */
export interface SmokeResult {
  ok: boolean;
  at: string;
  kind?: IssueKind;
  detail?: string;
  duration_ms?: number;
}

export interface ProviderIssue {
  kind: IssueKind;
  count: number;
  last_at: string | null;
  last_msg: string;
}

export interface ProviderRow {
  id: string;
  nodes: number;           // nodes attesting it installed
  ready: number;           // installed + auth ready + quota allows + smoke not failed
  proven: number;          // nodes whose last smoke job through this harness passed (gh-288)
  smoke_failed: number;    // nodes whose last smoke job failed — present but not runnable
  exhausted: number;       // nodes declaring quota exhausted
  resets_at: string | null; // nearest future reset among exhausted entries
  jobs_6h: { done: number; failed: number; other: number };
  issues: ProviderIssue[];
}

/** Classify a finished job's result tail into the failure bucket that matters
 *  for "at a glance" provider health. Order matters — billing strings also
 *  contain words that would hit weaker buckets. */
export function classifyFailure(result: string | null | undefined): IssueKind {
  const r = result ?? "";
  if (/out of credits|usageLimitExceeded|insufficient_quota|payment|billing/i.test(r)) return "billing";
  if (/hit your .*limit|rate.?limit|usage.?limit|quota( has been| is)? exhausted|exhausted.*quota|429|too many requests/i.test(r)) return "rate_limit";
  if (/\b401\b|unauthorized|invalid (api )?key|authentication failed/i.test(r)) return "auth";
  if (/unknown option|a value is required|REPL-only|requires the|missing .*package|command not found/i.test(r)) return "config";
  // gh-288: unattended tool-permission refusals — the CLI ran, but its
  // configured args never granted tool use. Fix is node config, not auth.
  if (/haven'?t granted|requested permissions?|requires? (your )?approval|permission (was |is )?denied|not (been )?(granted|allowed) (permission )?to use|dangerously-skip-permissions|--allow-all-tools|approve (this|the) (tool|command|edit)/i.test(r)) return "config";
  if (/aborted|timed out|outcome_unknown/i.test(r)) return "aborted";
  return "other";
}

/** gh-801: store-side outcome class for a failed node job — the retry
 *  disposition, not the process exit. Extend, never rename: jobs rows and
 *  the strike ceiling read these values. */
export type JobOutcomeClass = "quota_exhausted" | "env_broken" | "permission_refused" | "auth" | "work_failed";

const ENV_BROKEN = /(?:_HOME|_DIR|_PATH) points to "[^"]*", but that path does not exist|path does not exist|ENOENT|command not found|cannot find module|requires the '[^']+' package|missing .* package|no such file or directory|spawn .* ENOENT/i;
const PERMISSION_REFUSED = /auto-rejected permission|pass --auto|permission (was |is )?denied|haven'?t granted|requires? (your )?approval|approve (this|the) (tool|command|edit)/i;

/** Classify a failed job's result tail into its outcome class. Empty result
 *  stays null (nothing to classify — caller keeps the reported reason);
 *  a non-empty tail with no environmental signature is genuine work. */
export function classifyJobOutcome(result: string | null | undefined): JobOutcomeClass | null {
  const r = (result ?? "").trim();
  if (!r) return null;
  if (PERMISSION_REFUSED.test(r)) return "permission_refused";
  if (ENV_BROKEN.test(r)) return "env_broken";
  const kind = classifyFailure(r);
  if (kind === "billing" || kind === "rate_limit") return "quota_exhausted";
  if (kind === "auth") return "auth";
  if (kind === "config") return "env_broken";
  return "work_failed";
}

/** gh-801/gh-802: outcome classes whose retry disposition is not a task
 *  strike — the environment failed, not the work. */
export function isStrikeExemptOutcome(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return reason.startsWith("hook_") || reason.startsWith("lease_lost") ||
    ["quota_exhausted", "task_closed", "env_broken", "permission_refused", "auth"].includes(reason);
}

/** Extract a reset time from provider error text. Understands explicit ISO
 *  timestamps, "resets 8:50am"-style clock times (next occurrence, capped at
 *  +12h — over-blocking a window beats burning retries), and "resets in N
 *  hours/minutes" relatives. Returns ISO or null when nothing parses. */
export function parseResetAt(result: string | null | undefined, now = Date.now()): string | null {
  const r = result ?? "";
  const iso = r.match(/\b(20\d{2}-\d{2}-\d{2}[T ][0-2]\d:[0-5]\d(?::[0-5]\d)?\s*(?:Z|[+-][0-2]\d:?[0-5]\d)?)\b/);
  if (iso) {
    const t = Date.parse(iso[1].replace(" ", "T"));
    if (Number.isFinite(t) && t > now) return new Date(t).toISOString();
  }
  const rel = r.match(/resets? (?:in|after) (\d+)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/i);
  if (rel) {
    const ms = /^h/i.test(rel[2]) ? Number(rel[1]) * 3_600_000 : Number(rel[1]) * 60_000;
    if (ms > 0) return new Date(now + ms).toISOString();
  }
  const tod = r.match(/resets? (?:at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (tod) {
    let h = Number(tod[1]) % 12;
    if (tod[3].toLowerCase() === "pm") h += 12;
    const d = new Date(now);
    d.setHours(h, Number(tod[2] ?? 0), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    const capped = Math.min(d.getTime(), now + 12 * 3_600_000);
    return new Date(capped).toISOString();
  }
  return null;
}

/** One line to show next to an issue kind — the tail of the last failure. */
function excerpt(result: string): string {
  const line = (result ?? "").split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("Omnigent session:") && !l.startsWith("omnigent:")).pop() ?? "";
  return line.slice(0, 90);
}

const harnessOf = (agentId: string) => agentId.split("@")[0];

export function aggregateProviders(
  nodes: Array<{ name?: string; harnesses?: Array<{ id: string; installed?: boolean; auth_status?: string; quota?: { state?: string; resets_at?: string }; smoke?: { ok?: boolean; at?: string; kind?: string; detail?: string } }> }>,
  failures: Array<{ agent_id: string; result?: string; finished_at?: string }>,
  jobCounts: Array<{ agent_id: string; status: string; n: number }>,
  now = Date.now(),
): ProviderRow[] {
  const map = new Map<string, ProviderRow>();
  const row = (id: string) => {
    let r = map.get(id);
    if (!r) { r = { id, nodes: 0, ready: 0, proven: 0, smoke_failed: 0, exhausted: 0, resets_at: null, jobs_6h: { done: 0, failed: 0, other: 0 }, issues: [] }; map.set(id, r); }
    return r;
  };

  const issueByProvider = new Map<string, Map<IssueKind, ProviderIssue>>();
  const addIssue = (id: string, kind: IssueKind, at: string | null, msg: string) => {
    let kinds = issueByProvider.get(id);
    if (!kinds) { kinds = new Map(); issueByProvider.set(id, kinds); }
    const cur = kinds.get(kind) ?? { kind, count: 0, last_at: null, last_msg: "" };
    cur.count++;
    if (!cur.last_at || (at ?? "") > cur.last_at) { cur.last_at = at; cur.last_msg = msg; }
    kinds.set(kind, cur);
  };
  const KINDS: IssueKind[] = ["billing", "rate_limit", "auth", "config", "aborted", "other"];

  for (const node of nodes) {
    for (const h of node.harnesses ?? []) {
      if (!h.installed) continue;
      const smokeFailed = h.smoke?.ok === false;
      if (h.smoke?.ok === true) row(h.id).proven++;
      if (smokeFailed) {
        // Attestation-time failure: surfaces before any real job burns on it.
        row(h.id).smoke_failed++;
        const kind = (KINDS as string[]).includes(h.smoke!.kind ?? "") ? h.smoke!.kind as IssueKind : "other";
        addIssue(h.id, kind, h.smoke!.at ?? null, `smoke failed on ${node.name ?? "node"}: ${h.smoke!.detail ?? ""}`.slice(0, 90));
      }
      const r = row(h.id);
      r.nodes++;
      const quotaState = h.quota?.state ?? "unknown";
      const resets = h.quota?.resets_at ? Date.parse(h.quota.resets_at) : NaN;
      const quotaOk = quotaState !== "exhausted" || (Number.isFinite(resets) && resets <= now);
      if (quotaState === "exhausted") {
        r.exhausted++;
        if (Number.isFinite(resets) && resets > now && (!r.resets_at || resets < Date.parse(r.resets_at))) r.resets_at = h.quota!.resets_at!;
      }
      const smokeBlocks = smokeFailed && h.smoke!.kind !== "billing" && h.smoke!.kind !== "rate_limit";
      if (h.auth_status === "ready" && quotaOk && !smokeBlocks) r.ready++;
    }
  }

  for (const j of jobCounts) {
    const r = row(harnessOf(j.agent_id));
    if (j.status === "done") r.jobs_6h.done += j.n;
    else if (j.status === "failed") r.jobs_6h.failed += j.n;
    else r.jobs_6h.other += j.n;
  }

  for (const f of failures) {
    addIssue(harnessOf(f.agent_id), classifyFailure(f.result), f.finished_at ?? null, excerpt(f.result ?? ""));
  }
  const sev: IssueKind[] = ["billing", "rate_limit", "auth", "config", "aborted", "other"];
  for (const [id, kinds] of issueByProvider) {
    row(id).issues = [...kinds.values()].sort((a, b) => sev.indexOf(a.kind) - sev.indexOf(b.kind));
  }

  return [...map.values()].sort((a, b) => {
    const aIssue = a.issues.length ? sev.indexOf(a.issues[0].kind) : 99;
    const bIssue = b.issues.length ? sev.indexOf(b.issues[0].kind) : 99;
    return aIssue - bIssue || b.ready - a.ready || a.id.localeCompare(b.id);
  });
}
