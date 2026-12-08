import type { CreateTaskArgs, IStore, IntakeTaskRow } from "./istore.js";
import {
  getGithubLabelRule,
  getPartylineBridgePolicy,
  labelsToTaskFields,
  loadPolicy,
  type PartylineBridgePolicy,
  type PartylineTransition,
  type Policy,
} from "./policy.js";
import { githubPrimaryRepo, githubTaskId } from "./github-ids.js";
import { normalizeTimestamp } from "./digest.js";

// gh-526: Partyline queue → underwright board bridge.
//
// Partyline ranks work (`queue list`, claim-aware); the board dispatches it.
// One tick:
//   feed       — survey each configured queue in rank order; skip items that
//                are claimed by someone other than the fleet identity, closed,
//                privileged (skip_labels) or already on the board (task id or
//                spec_ref — the gh-321 dedupe applied to the manual path);
//                walk `Blocked by`/`Depends on`/`Child of` refs and feed open
//                prerequisites first, wiring blocked_by edges so the
//                dependent cannot dispatch ahead of them; claim each fed
//                issue in partyline under the fleet identity.
//   write-back — for bridge-fed tasks, emit the partyline sprint event that
//                matches the board status (claimed/done/blocked).
//
// Idempotency rides on schedule_firings receipts (`claimScheduleSlot`) keyed
// `partyline:<task-id>` with one slot per transition: "fed" marks a task as
// bridge-fed, the others guard each sprint event — at-most-once on both
// backends, no new schema. Every mutation goes through the store and is
// audit-logged (`partyline_feed`, `partyline_event`, `*_failed`).
//
// Process execution (partyline, gh) is injected: this module never spawns.

export const PARTYLINE_BRIDGE_ACTOR = "partyline-bridge";
export const partylineReceipt = (taskId: string) => `partyline:${taskId}`;

/** Run `partyline <args>` and return stdout; throw on non-zero exit. */
export type PartylineRunner = (args: string[]) => string | Promise<string>;

export interface BridgeIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string; // OPEN | CLOSED
  labels: { name: string }[];
}
/** Fetch one issue (any state); null when it does not exist. */
export type IssueFetcher = (repo: string, number: number) => BridgeIssue | null | Promise<BridgeIssue | null>;

export interface PartylineQueueItem {
  repo: string;
  number: number;
  title: string;
  points: number | null;
  priority: number | null;
  cluster: string | null;
  claimed_by: string | null;
}

export interface BridgeDeps {
  partyline: PartylineRunner;
  fetchIssue: IssueFetcher;
  policy?: Policy;
  nowMs?: number;
}

export interface FeedOptions {
  dryRun?: boolean;
  /** Restrict to these repos (must also be configured). */
  repos?: string[];
  /** Override max_feed_per_tick. */
  max?: number;
  /** Feed even when the policy block is disabled (manual CLI run). */
  force?: boolean;
}

export interface FedTask {
  id: string;
  repo: string;
  number: number;
  estimate: string;
  ac_ids: string[];
  blocked_by: string[];
  prerequisite_of?: string;
}

export interface FeedResult {
  enabled: boolean;
  dry_run: boolean;
  identity: string;
  fed: FedTask[];
  skipped: { ref: string; reason: string }[];
  errors: { repo: string; error: string }[];
}

export interface WriteBackResult {
  dry_run: boolean;
  emitted: { id: string; transition: PartylineTransition; event: string }[];
  failed: { id: string; transition: PartylineTransition; error: string }[];
}

// ---------------------------------------------------------------- parsing

const ISSUE_URL_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/;

/** owner/name + number from an issue URL spec_ref, or null. */
export function issueRefOf(specRef: string | null | undefined): { repo: string; number: number } | null {
  const m = String(specRef ?? "").match(ISSUE_URL_RE);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const m = String(v).match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
};

const claimOf = (it: any): string | null => {
  const v = it.claimed_by ?? it.claim_agent ?? it.claimed_by_agent ?? it.claim?.agent_id ?? it.claim?.agent ?? null;
  if (typeof v === "string" && v.trim()) return v.trim();
  return it.claimed === true ? "unknown" : null;
};

/** Normalize `partyline queue list --json` output (array, or {items|queue|results}). Keeps rank order. */
export function normalizeQueue(raw: unknown, repo: string): PartylineQueueItem[] {
  const list: any[] = Array.isArray(raw) ? raw
    : raw && typeof raw === "object"
      ? ((raw as any).items ?? (raw as any).queue ?? (raw as any).results ?? [])
      : [];
  const out: PartylineQueueItem[] = [];
  for (const it of Array.isArray(list) ? list : []) {
    if (!it || typeof it !== "object") continue;
    const src = String(it.source_ref ?? it.ref ?? "");
    const srcM = src.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
    const urlM = String(it.url ?? it.html_url ?? "").match(ISSUE_URL_RE);
    const number = numOrNull(it.number ?? it.issue_number ?? it.issue) ?? (srcM ? Number(srcM[2]) : urlM ? Number(urlM[2]) : null);
    if (!number || !Number.isInteger(number)) continue;
    out.push({
      repo: typeof it.repo === "string" && it.repo.includes("/") ? it.repo : srcM?.[1] ?? urlM?.[1] ?? repo,
      number,
      title: String(it.title ?? ""),
      points: numOrNull(it.points ?? it.story_points),
      priority: numOrNull(it.priority),
      cluster: typeof it.cluster === "string" && it.cluster ? it.cluster : null,
      claimed_by: claimOf(it),
    });
  }
  return out;
}

/** Issue refs following any dependency keyword on the same line.
 *  Prose with no ref ("Blocked by the reviewed assessment") yields nothing. */
export function parseDepRefs(body: string, repo: string, keywords: string[]): { repo: string; number: number }[] {
  const out: { repo: string; number: number }[] = [];
  const seen = new Set<string>();
  const ref = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)|([\w.-]+\/[\w.-]+)#(\d+)|#(\d+)/g;
  for (const line of String(body ?? "").split(/\r?\n/)) {
    const lower = line.toLowerCase();
    let at = -1;
    for (const k of keywords) {
      const i = lower.indexOf(k);
      if (i !== -1 && (at === -1 || i < at)) at = i;
    }
    if (at === -1) continue;
    for (const m of line.slice(at).matchAll(ref)) {
      const r = m[1] ?? m[3] ?? repo;
      const n = Number(m[2] ?? m[4] ?? m[5]);
      const key = `${r}#${n}`;
      if (!seen.has(key)) { seen.add(key); out.push({ repo: r, number: n }); }
    }
  }
  return out;
}

const slug = (text: string) => {
  const s = text.toLowerCase().replace(/[`*_~]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (s.length <= 64) return s;
  const cut = s.slice(0, 64);
  return cut.includes("-") ? cut.slice(0, cut.lastIndexOf("-")) : cut;
};

/** AC checklist from the issue body: list items under an "Acceptance
 *  criteria" heading, else every `- [ ]` checkbox. Returns [id, text] pairs. */
export function parseAcChecklist(body: string): [string, string][] {
  const lines = String(body ?? "").split(/\r?\n/);
  const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/;
  let texts: string[] = [];
  let inAc = false;
  for (const line of lines) {
    if (/^\s*(?:#{1,6}\s*|\*\*)?\s*acceptance criteria\b/i.test(line)) { inAc = true; continue; }
    if (!inAc) continue;
    if (/^\s*#{1,6}\s/.test(line) || /^\s*\*\*[^*]+\*\*\s*:?\s*$/.test(line)) break;
    const m = line.match(item);
    if (m) texts.push(m[1]);
  }
  if (!texts.length) {
    texts = lines.map(l => l.match(/^\s*[-*+]\s+\[[ xX]\]\s+(.+?)\s*$/)?.[1]).filter((t): t is string => !!t);
  }
  const out: [string, string][] = [];
  const used = new Set<string>();
  for (const t of texts) {
    let id = slug(t) || `ac${out.length + 1}`;
    for (let n = 2; used.has(id); n++) id = `${slug(t)}-${n}`;
    used.add(id);
    out.push([id, t]);
  }
  return out;
}

/** Story points → S/M/L (≤2 S, ≤5 M, else L). */
export function estimateFromPoints(points: number | null | undefined): "S" | "M" | "L" | undefined {
  if (points === null || points === undefined || !Number.isFinite(points) || points <= 0) return undefined;
  return points <= 2 ? "S" : points <= 5 ? "M" : "L";
}

const fill = (argv: string[], vars: Record<string, string>) =>
  argv.map(a => a.replace(/\{(repo|number|identity|event)\}/g, (_, k) => vars[k] ?? ""));

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).trim().split("\n")[0].slice(0, 500);

// -------------------------------------------------------------------- feed

interface BoardIndex {
  byId: Map<string, IntakeTaskRow | { id: string; status: string }>;
  bySpec: Map<string, string>;
}

const indexBoard = (rows: IntakeTaskRow[]): BoardIndex => {
  const byId = new Map<string, IntakeTaskRow | { id: string; status: string }>();
  const bySpec = new Map<string, string>();
  for (const r of rows) {
    byId.set(r.id, r);
    if (r.spec_ref) bySpec.set(r.spec_ref, r.id);
  }
  return { byId, bySpec };
};

/** Bridge-fed tasks that are not done, across the configured repos. */
async function inFlight(store: IStore, rows: IntakeTaskRow[], repos: string[]) {
  let n = 0;
  for (const r of rows) {
    if (r.status === "done") continue;
    const ref = issueRefOf(r.spec_ref);
    if (!ref || !repos.includes(ref.repo)) continue;
    if (await store.lastScheduleFiring(partylineReceipt(r.id))) n++;
  }
  return n;
}

type NodeResult = { ok: true; taskId: string | null; done: boolean } | { ok: false; reason: string };

/** Pull ranked selections and feed them onto the board. */
export async function feedPartyline(store: IStore, deps: BridgeDeps, opts: FeedOptions = {}): Promise<FeedResult> {
  const policy = deps.policy ?? loadPolicy();
  const cfg: PartylineBridgePolicy = getPartylineBridgePolicy(policy);
  const dryRun = opts.dryRun === true;
  const result: FeedResult = { enabled: cfg.enabled, dry_run: dryRun, identity: cfg.identity, fed: [], skipped: [], errors: [] };
  if (!cfg.enabled && !opts.force) return result;
  const repos = opts.repos?.length ? opts.repos.filter(r => cfg.repos.includes(r) || opts.force) : cfg.repos;
  const max = opts.max && opts.max > 0 ? Math.floor(opts.max) : cfg.max_feed_per_tick;

  const rows = await store.intakeTasks();
  const board = indexBoard(rows);
  let flying = cfg.max_in_flight > 0 ? await inFlight(store, rows, repos) : 0;

  for (const repo of repos) {
    let items: PartylineQueueItem[];
    try {
      const raw = await deps.partyline(fill(cfg.commands.list, { repo, identity: cfg.identity }));
      items = normalizeQueue(JSON.parse(String(raw || "[]")), repo);
    } catch (e) {
      result.errors.push({ repo, error: `queue list failed: ${errMsg(e)}` });
      await store.log("partyline", repo, "partyline_feed_failed", PARTYLINE_BRIDGE_ACTOR, { repo, error: errMsg(e) });
      continue;
    }
    const queued = new Map(items.map(i => [`${i.repo}#${i.number}`, i]));
    const primaries = new Map<string, string>();
    const primaryOf = async (r: string) => {
      if (!primaries.has(r)) primaries.set(r, await githubPrimaryRepo(store, r, policy));
      return primaries.get(r)!;
    };
    let budget = max;

    const feedNode = async (r: string, number: number, depth: number, chain: Set<string>, parent?: string): Promise<NodeResult> => {
      const key = `${r}#${number}`;
      if (chain.has(key)) return { ok: false, reason: `dependency cycle at ${key}` };
      const issue = await deps.fetchIssue(r, number);
      if (!issue) return { ok: false, reason: `${key} not found` };
      const id = githubTaskId(r, number, await primaryOf(r));
      const existing = board.byId.get(id) ?? (board.bySpec.has(issue.url) ? board.byId.get(board.bySpec.get(issue.url)!) : undefined);
      if (existing) return { ok: true, taskId: existing.id, done: existing.status === "done" };
      if (String(issue.state).toUpperCase() === "CLOSED") return { ok: true, taskId: null, done: true };
      const label = issue.labels?.find(l => cfg.skip_labels.includes(String(l.name).toLowerCase()));
      if (label) return { ok: false, reason: `${key} carries skip label "${label.name}"` };
      const q = queued.get(key);
      if (q?.claimed_by && q.claimed_by !== cfg.identity) return { ok: false, reason: `${key} claimed in partyline by ${q.claimed_by}` };

      // Prerequisites first: each open dep must be on the board (or fed now).
      const blocked_by: string[] = [];
      const next = new Set(chain).add(key);
      for (const dep of parseDepRefs(issue.body, r, cfg.dep_keywords)) {
        if (dep.repo === r && dep.number === number) continue;
        const depKey = `${dep.repo}#${dep.number}`;
        if (depth + 1 > cfg.dep_depth) {
          // Already resolved deps are fine at any depth; only feeding is bounded.
          const depIssue = await deps.fetchIssue(dep.repo, dep.number);
          const depId = githubTaskId(dep.repo, dep.number, await primaryOf(dep.repo));
          const onBoard = board.byId.get(depId) ?? (depIssue && board.bySpec.has(depIssue.url) ? board.byId.get(board.bySpec.get(depIssue.url)!) : undefined);
          if (!depIssue || String(depIssue.state).toUpperCase() === "CLOSED" || onBoard?.status === "done") continue;
          if (onBoard) { blocked_by.push(onBoard.id); continue; }
          return { ok: false, reason: `prerequisite ${depKey} is beyond dep_depth ${cfg.dep_depth}` };
        }
        const res = await feedNode(dep.repo, dep.number, depth + 1, next, id);
        if (!res.ok) return { ok: false, reason: `prerequisite ${depKey}: ${res.reason}` };
        if (res.taskId && !res.done) blocked_by.push(res.taskId);
      }

      if (budget <= 0) return { ok: false, reason: `max_feed_per_tick (${max}) reached before ${key}` };
      if (cfg.max_in_flight > 0 && flying >= cfg.max_in_flight) return { ok: false, reason: `max_in_flight (${cfg.max_in_flight}) reached` };

      const mapped = labelsToTaskFields(issue.labels ?? [], getGithubLabelRule(r, policy));
      const acs = parseAcChecklist(issue.body);
      const estimate = estimateFromPoints(q?.points) ?? mapped.estimate;
      const priority = q?.priority !== null && q?.priority !== undefined && q.priority >= 0 && q.priority <= 4
        ? q.priority : (mapped.priority ?? 2);
      const args: CreateTaskArgs = {
        id,
        title: `[#${number}] ${issue.title}`,
        description: (issue.body ?? "") + (acs.length
          ? `\n\nAcceptance criteria (partyline-bridge):\n${acs.map(([k, v]) => `${k}: ${v}`).join("\n")}`
          : ""),
        spec_ref: issue.url,
        priority,
        ac_ids: acs.map(([k]) => k),
        ...(estimate ? { estimate } : {}),
        ...(mapped.type ? { type: mapped.type } : {}),
        ...((q?.cluster ?? mapped.cluster) ? { cluster: (q?.cluster ?? mapped.cluster)! } : {}),
        blocked_by,
        created_by: PARTYLINE_BRIDGE_ACTOR,
      };
      const fed: FedTask = {
        id, repo: r, number, estimate: estimate ?? "", ac_ids: args.ac_ids!, blocked_by,
        ...(parent ? { prerequisite_of: parent } : {}),
      };

      if (!dryRun) {
        // Claim in partyline first: losing the race there means someone else
        // owns the issue, so it must not land on the board.
        if (q?.claimed_by !== cfg.identity) {
          try { await deps.partyline(fill(cfg.commands.claim, { repo: r, number: String(number), identity: cfg.identity })); }
          catch (e) { return { ok: false, reason: `${key} partyline claim failed: ${errMsg(e)}` }; }
        }
        const created = await store.createTask(args);
        if (!created || created.error) {
          const error = created?.error ?? "createTask returned nothing";
          await store.log("task", id, "partyline_feed_failed", PARTYLINE_BRIDGE_ACTOR, { repo: r, number, error });
          return { ok: false, reason: `${key} create failed: ${error}` };
        }
        await store.log("task", id, "partyline_feed", PARTYLINE_BRIDGE_ACTOR, {
          repo: r, number, identity: cfg.identity, estimate: fed.estimate, ac_ids: fed.ac_ids, blocked_by,
          ...(parent ? { prerequisite_of: parent } : {}),
        });
        if (await store.claimScheduleSlot(partylineReceipt(id), "fed", PARTYLINE_BRIDGE_ACTOR, { repo: r, number })) {
          await emitEvent(store, deps, cfg, id, number, "fed");
        }
      }
      board.byId.set(id, { id, status: "open" });
      board.bySpec.set(issue.url, id);
      budget--;
      flying++;
      result.fed.push(fed);
      return { ok: true, taskId: id, done: false };
    };

    for (const item of items) {
      const ref = `${item.repo}#${item.number}`;
      if (budget <= 0) break;
      if (item.claimed_by && item.claimed_by !== cfg.identity) { result.skipped.push({ ref, reason: `claimed in partyline by ${item.claimed_by}` }); continue; }
      const before = result.fed.length;
      let res: NodeResult;
      try { res = await feedNode(item.repo, item.number, 0, new Set()); }
      catch (e) { res = { ok: false, reason: errMsg(e) }; }
      if (!res.ok) {
        result.skipped.push({ ref, reason: res.reason });
        if (/^max_in_flight/.test(res.reason)) break; // nothing further can feed this tick
        continue;
      }
      if (result.fed.length === before) {
        result.skipped.push({ ref, reason: res.taskId ? `already on board as ${res.taskId}` : "issue closed" });
      }
    }
  }
  return result;
}

// --------------------------------------------------------------- write-back

async function emitEvent(
  store: IStore, deps: BridgeDeps, cfg: PartylineBridgePolicy,
  taskId: string, number: number, transition: PartylineTransition,
): Promise<{ event: string } | { error: string } | null> {
  const event = cfg.events[transition];
  if (!event) return null;
  const argv = fill(cfg.commands.event, { number: String(number), event, identity: cfg.identity });
  if (event === "validation_passed") argv.push("--result", "PASS");
  if (event === "validation_failed") argv.push("--result", "FAIL");
  const receipt = partylineReceipt(taskId);
  try {
    await deps.partyline(argv);
    await store.finishScheduleSlot(receipt, transition, "done", { event }, PARTYLINE_BRIDGE_ACTOR);
    await store.log("task", taskId, "partyline_event", PARTYLINE_BRIDGE_ACTOR, { number, transition, event });
    return { event };
  } catch (e) {
    const error = errMsg(e);
    await store.finishScheduleSlot(receipt, transition, "failed", { event, error }, PARTYLINE_BRIDGE_ACTOR);
    await store.log("task", taskId, "partyline_event_failed", PARTYLINE_BRIDGE_ACTOR, { number, transition, event, error });
    return { error };
  }
}

const transitionOf = (status: string): PartylineTransition | null =>
  status === "claimed" || status === "in_review" ? "claimed"
    : status === "done" ? "done"
      : status === "blocked" ? "blocked"
        : null;

/** Emit partyline sprint events for bridge-fed tasks whose board status moved. */
export async function writeBackPartyline(store: IStore, deps: BridgeDeps, opts: { dryRun?: boolean; force?: boolean } = {}): Promise<WriteBackResult> {
  const cfg = getPartylineBridgePolicy(deps.policy ?? loadPolicy());
  const dryRun = opts.dryRun === true;
  const out: WriteBackResult = { dry_run: dryRun, emitted: [], failed: [] };
  if (!cfg.enabled && !opts.force) return out;
  const cutoff = (deps.nowMs ?? Date.now()) - cfg.writeback_window_hours * 3_600_000;
  for (const row of await store.intakeTasks()) {
    const transition = transitionOf(row.status);
    if (!transition) continue;
    const ref = issueRefOf(row.spec_ref);
    if (!ref || !cfg.repos.includes(ref.repo)) continue;
    const updated = Date.parse(normalizeTimestamp(row.updated_at) ?? "");
    if (Number.isFinite(updated) && updated < cutoff) continue;
    const receipt = partylineReceipt(row.id);
    if (!(await store.lastScheduleFiring(receipt))) continue; // not bridge-fed
    const event = cfg.events[transition];
    if (!event) continue;
    if (dryRun) { out.emitted.push({ id: row.id, transition, event }); continue; }
    if (!(await store.claimScheduleSlot(receipt, transition, PARTYLINE_BRIDGE_ACTOR, { number: ref.number }))) continue;
    const res = await emitEvent(store, deps, cfg, row.id, ref.number, transition);
    if (res && "event" in res) out.emitted.push({ id: row.id, transition, event: res.event });
    else if (res) out.failed.push({ id: row.id, transition, error: res.error });
  }
  return out;
}

/** One bridge tick: feed, then write back. Used by the schedule hook and CLI. */
export async function partylineBridgeTick(store: IStore, deps: BridgeDeps, opts: FeedOptions = {}) {
  const feed = await feedPartyline(store, deps, opts);
  const writeback = await writeBackPartyline(store, deps, { dryRun: opts.dryRun, force: opts.force });
  return { feed, writeback };
}
