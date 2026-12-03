/** gh-407: board→GitHub visibility mirror.
 *
 *  The watch automation used to call `github status` / `github digest --due`
 *  before either command existed. These functions are the repo-backed
 *  implementation: lifecycle comments are cursor-driven from the durable
 *  outbox, and digest comments are cadence-gated through schedule receipts. */
import type { IStore } from "./istore.js";
import type { OutboxDeliveryState, OutboxEvent } from "./outbox.js";
import { loadPolicy, type GithubStatusRule, type Policy } from "./policy.js";
import type { GhRunner } from "./gh-runner.js";

const STATUS_EVENT_TYPES = ["task.claimed", "task.in_review", "task.completed", "task.blocked", "task.unblocked"];
const DIGEST_MARKER = "<!-- underwright-board-digest -->";

export interface GithubStatusPolicy {
  enabled: boolean;
  status_comments: boolean;
  digest_hours: number;
  digest_issue: number | null;
}

export function getGithubStatusPolicy(policy: Policy = loadPolicy()): GithubStatusPolicy {
  const raw = (policy.github_status ?? {}) as GithubStatusRule;
  const hours = Number(raw.digest_hours);
  const issue = Number(raw.digest_issue);
  return {
    enabled: raw.enabled !== false,
    status_comments: raw.status_comments !== false,
    digest_hours: Number.isFinite(hours) && hours > 0 ? hours : 24,
    digest_issue: Number.isInteger(issue) && issue > 0 ? issue : null,
  };
}

function newDelivery(subscriber: string, cursor: number): OutboxDeliveryState {
  return {
    subscriber,
    cursor,
    attempts: 0,
    next_attempt_at: null,
    last_status: null,
    last_error: null,
    delivered: 0,
    dead_lettered: 0,
  };
}

function issueNumberForRepo(specRef: unknown, repo: string): number | null {
  const m = String(specRef ?? "").match(/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/);
  if (!m || m[1] !== repo) return null;
  return Number(m[2]);
}

function statusComment(ev: OutboxEvent, task: any): string {
  const label = ev.type.replace(/^task\./, "").replaceAll("_", " ");
  return [
    `<!-- underwright-status:${ev.event_id} -->`,
    `**Underwright status:** \`${label}\``,
    "",
    `Task \`${task.id}\` — **${task.title}**`,
    `Actor: \`${ev.actor}\` · ${ev.created_at}`,
    "",
    "Posted by `underwright github status` from the durable board outbox.",
  ].join("\n");
}

export interface GithubStatusMirrorResult {
  ok: boolean;
  enabled: boolean;
  comments_posted: number;
  events_scanned: number;
  skipped: number;
  started_cursor: number;
  cursor: number;
  errors: string[];
}

/** Post comments to issue-linked tasks for newly observed lifecycle events.
 *  The first run initializes at the outbox head so enabling the mirror never
 *  backfills years of history; thereafter the cursor advances only after a
 *  comment succeeds or an event is proven irrelevant. */
export async function mirrorGithubStatus(
  store: IStore,
  repo: string,
  options: { runner: GhRunner; policy?: Policy; limit?: number } = { runner: undefined as never },
): Promise<GithubStatusMirrorResult> {
  if (!options.runner) throw new Error("mirrorGithubStatus requires a gh runner");
  const policy = getGithubStatusPolicy(options.policy ?? loadPolicy());
  const subscriber = `github-status:${repo}`;
  let state = await store.getOutboxDelivery(subscriber);
  if (!state) {
    state = newDelivery(subscriber, await store.outboxHead());
    await store.saveOutboxDelivery(state);
  }
  const result: GithubStatusMirrorResult = {
    ok: true,
    enabled: policy.enabled && policy.status_comments,
    comments_posted: 0,
    events_scanned: 0,
    skipped: 0,
    started_cursor: state.cursor,
    cursor: state.cursor,
    errors: [],
  };
  if (!result.enabled) return result;

  const page = await store.listOutboxEvents({ after: state.cursor, types: STATUS_EVENT_TYPES, limit: options.limit ?? 100 });
  for (const ev of page.events) {
    result.events_scanned++;
    try {
      const task = ev.task_id ? await store.getTask(ev.task_id) : null;
      const issue = issueNumberForRepo(task?.spec_ref, repo);
      if (!task || !issue) {
        result.skipped++;
      } else {
        await options.runner(`issue comment ${issue} --repo ${repo} --body-file -`, statusComment(ev, task));
        result.comments_posted++;
        state.delivered++;
      }
      state.cursor = ev.id;
      result.cursor = ev.id;
      await store.saveOutboxDelivery(state);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.ok = false;
      result.errors.push(`${ev.type} ${ev.task_id ?? ev.entity_id}: ${message}`);
      state.attempts++;
      state.last_error = message;
      await store.saveOutboxDelivery(state);
      break;
    }
  }
  return result;
}

function digestIssueBody() {
  return `${DIGEST_MARKER}\n\nRolling board digest target. ` +
    "`underwright github digest --due` comments cadence summaries here; do not remove the marker.";
}

async function ensureDigestIssue(repo: string, runner: GhRunner, configured: number | null): Promise<number> {
  if (configured) return configured;
  const issues = await runner(`issue list --repo ${repo} --state open --limit 200 --json number,title,body`) as Array<{ number: number; title?: string; body?: string }>;
  const existing = issues.find(i => (i.body ?? "").includes(DIGEST_MARKER) || i.title === "Underwright board digest");
  if (existing) return Number(existing.number);
  const created = await runner(`issue create --repo ${repo} --title "Underwright board digest" --body-file -`, digestIssueBody());
  const m = String(created).match(/\/issues\/(\d+)/) ?? String(created).match(/^\s*(\d+)\s*$/);
  if (!m) throw new Error(`could not parse created digest issue from gh output: ${String(created).slice(0, 120)}`);
  return Number(m[1]);
}

export interface GithubDigestResult {
  ok: boolean;
  enabled: boolean;
  due: boolean;
  posted: boolean;
  issue?: number;
  slot?: string;
  reason?: string;
  digest?: string;
  error?: string;
}

/** Post the board digest at most once per github_status.digest_hours. */
export async function postGithubDigest(
  store: IStore,
  repo: string,
  options: { runner: GhRunner; policy?: Policy; dueOnly?: boolean; now?: Date; actor?: string },
): Promise<GithubDigestResult> {
  if (!options.runner) throw new Error("postGithubDigest requires a gh runner");
  const policy = getGithubStatusPolicy(options.policy ?? loadPolicy());
  if (!policy.enabled) return { ok: true, enabled: false, due: false, posted: false, reason: "disabled" };
  const now = options.now ?? new Date();
  const actor = options.actor ?? "github-status";
  const name = `github-digest:${repo}`;
  const hoursMs = policy.digest_hours * 3_600_000;
  const last = await store.lastScheduleFiring(name);
  const due = !last || last.status !== "done" || now.getTime() - Date.parse(last.fired_at) >= hoursMs;
  if (options.dueOnly && !due) return { ok: true, enabled: true, due: false, posted: false, reason: "not_due" };

  // A failed digest may retry on the next watch tick, so attempts need unique
  // slots; successful receipts still suppress repeats for digest_hours.
  const window = String(Math.floor(now.getTime() / hoursMs));
  const slot = `${options.dueOnly ? window : "manual"}:${now.toISOString()}`;
  if (!await store.claimScheduleSlot(name, slot, actor, { repo })) {
    return { ok: true, enabled: true, due: false, posted: false, reason: "already_fired", slot };
  }

  const since = new Date(now.getTime() - hoursMs).toISOString();
  const digest = await store.digest({ since });
  const body = [
    DIGEST_MARKER,
    `## Board digest — ${now.toISOString()}`,
    "",
    digest.summary,
    "",
    `Repo: \`${repo}\` · cadence: ${policy.digest_hours}h · actor: \`${actor}\``,
  ].join("\n");

  try {
    const issue = await ensureDigestIssue(repo, options.runner, policy.digest_issue);
    await options.runner(`issue comment ${issue} --repo ${repo} --body-file -`, body);
    await store.finishScheduleSlot(name, slot, "done", { repo, issue, digest_hours: policy.digest_hours }, actor);
    return { ok: true, enabled: true, due: true, posted: true, issue, slot, digest: digest.summary };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await store.finishScheduleSlot(name, slot, "failed", { repo, error: message }, actor);
    return { ok: false, enabled: true, due: true, posted: false, slot, error: message, digest: digest.summary };
  }
}
