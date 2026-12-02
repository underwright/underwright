/** gh-64: serve-owned scheduler for declarative policy `schedule` entries.
 *
 *  One non-overlapping timer ticks (default every 30s). For each entry the
 *  tick computes the cadence slot that is due now:
 *    - interval: the epoch-aligned window floor(now / interval) — at most one
 *      firing per window, the first tick inside an unfired window fires it.
 *    - cron: the latest matching UTC minute since the previous tick (bounded
 *      look-back, so a stalled loop or restart does not replay a backlog).
 *  The slot is claimed durably via store.claimScheduleSlot before the action
 *  runs. The (name, slot) primary key means restarts, overlapping ticks, and
 *  concurrent servers sharing a store cannot double-fire. A failed or crashed
 *  slot is not retried; the next slot fires normally (no catch-up storm).
 *  Every firing and outcome is audit-logged under entity_type "schedule". */
import type { IStore, IntakeTaskRow } from "./istore.js";
import { loadPolicy, type Policy } from "./policy.js";
import { cronMatches, parseSchedule, type ScheduleAction, type ScheduleEntry } from "./schedule-policy.js";
import { telemetry } from "./telemetry.js";

export const SCHEDULER_ACTOR = "scheduler";
const DEFAULT_TICK_MS = 30_000;
const CRON_LOOKBACK_MINUTES = 10;
const MINUTE_MS = 60_000;

export type SchedulerStore = Pick<IStore, "claimScheduleSlot" | "finishScheduleSlot" | "log">
  & Partial<Pick<IStore, "digest" | "submitJob" | "submitNodeTask" | "sendMessage" | "intakeTasks" | "listNodes">>;

export interface ScheduleContext {
  store: SchedulerStore;
  entry: ScheduleEntry;
  slot: string;
  now: Date;
  policy: Policy;
}

/** A hook runs an action and returns a JSON-able outcome (recorded on the slot). */
export type ScheduleHook = (ctx: ScheduleContext) => unknown | Promise<unknown>;

export interface SchedulerOptions {
  policy?: Policy;
  /** Named hooks for `{"type":"hook","hook":"<name>"}` actions. A hook named
   *  after a built-in type (e.g. "groom") overrides that built-in. */
  hooks?: Record<string, ScheduleHook>;
  tickMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}

const errorMessage = (e: unknown) => e instanceof Error ? e.message : String(e);
const str = (v: unknown, fallback: string) => typeof v === "string" && v.trim() ? v.trim() : fallback;

const floorMinute = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;

/** Slot due for `entry` at `nowMs`, or null. `sinceMs` is the previous tick
 *  (inclusive minute) for cron look-back. Pure — exported for tests. */
export function dueSlot(entry: ScheduleEntry, nowMs: number, sinceMs: number): string | null {
  if (entry.interval_seconds) {
    const ms = entry.interval_seconds * 1000;
    return `every:${entry.interval_seconds}s@${new Date(Math.floor(nowMs / ms) * ms).toISOString()}`;
  }
  if (!entry.cron) return null;
  const end = floorMinute(nowMs);
  const start = Math.max(floorMinute(sinceMs), end - (CRON_LOOKBACK_MINUTES - 1) * MINUTE_MS);
  for (let t = end; t >= start; t -= MINUTE_MS) {
    if (cronMatches(entry.cron, new Date(t))) return `cron:${entry.cron.expr}@${new Date(t).toISOString()}`;
  }
  return null;
}

function defaultSince(entry: ScheduleEntry) {
  return entry.interval_seconds ? `${Math.max(1, Math.round(entry.interval_seconds / 60))}m` : "24h";
}

/** Untriaged = open, unclaimed, and missing acceptance criteria or an estimate. */
function groomReport(rows: IntakeTaskRow[]) {
  const acs = (r: IntakeTaskRow) => {
    if (Array.isArray(r.ac_ids)) return r.ac_ids;
    try { const v = JSON.parse(r.ac_ids || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
  };
  const untriaged = rows
    .filter(r => r.status === "open" && !r.claimed_by)
    .map(r => ({ id: r.id, title: r.title, missing: [
      ...(acs(r).length ? [] : ["ac_ids"]),
      ...(r.estimate ? [] : ["estimate"]),
    ] }))
    .filter(r => r.missing.length);
  return untriaged;
}

const BUILTIN: Record<string, ScheduleHook> = {
  async digest({ store, entry }) {
    if (!store.digest) throw new Error("store does not support digest");
    const a = entry.action;
    const to = str(a.to, "human");
    const d = await store.digest({ since: str(a.since, defaultSince(entry)), to_agent: to, from_agent: SCHEDULER_ACTOR });
    return { sent_to: to, since: d.since, total_events: d.counts?.total_events };
  },

  async job({ store, entry, slot }) {
    if (!store.submitJob) throw new Error("store does not support submitJob");
    const job = entry.action.job as Record<string, any>;
    const res = await store.submitJob({
      type: job.type, command: job.command, host: job.host, target_agent_id: job.target_agent_id,
      task_id: job.task_id, agent: job.agent, agent_id: SCHEDULER_ACTOR,
      auto_wait: false, // the scheduler has no inbox to wake (gh-325)
    });
    if (res?.error) throw new Error(`submitJob: ${res.error}`);
    return { job_id: res?.id, slot };
  },

  async node_task({ store, entry, slot }) {
    if (!store.submitNodeTask) throw new Error("store does not support submitNodeTask");
    const a = entry.action as ScheduleAction & Record<string, any>;
    const res = await store.submitNodeTask({
      node_spec: a.node_spec, target_node_id: a.target_node_id, task_id: a.task_id,
      agent_id: SCHEDULER_ACTOR, dedupe_key: `schedule:${entry.name}:${slot}`,
    });
    if (res?.error) throw new Error(`submitNodeTask: ${res.error}`);
    return { job_id: res?.id ?? res?.job_id, slot };
  },

  /** Hook point for backlog grooming (gh-84): the built-in only reports
   *  untriaged tasks to the triage mailbox; register a `groom` hook to act. */
  async groom({ store, entry }) {
    if (!store.intakeTasks || !store.sendMessage) throw new Error("store does not support grooming reports");
    const untriaged = groomReport(await store.intakeTasks());
    const to = str(entry.action.to, "triage");
    if (untriaged.length) {
      const lines = untriaged.slice(0, 50).map(t => `- ${t.id} ${t.title} (missing: ${t.missing.join(", ")})`);
      const more = untriaged.length > 50 ? `\n…and ${untriaged.length - 50} more` : "";
      await store.sendMessage(to, SCHEDULER_ACTOR, `Backlog groom (${entry.name}): ${untriaged.length} untriaged open task(s)\n${lines.join("\n")}${more}`);
    }
    return { sent_to: untriaged.length ? to : null, untriaged: untriaged.length };
  },

  async node_health({ store, entry }) {
    if (!store.listNodes || !store.sendMessage) throw new Error("store does not support node health");
    const nodes = (await store.listNodes()).filter((n: any) => n.state === "approved");
    const unhealthy = nodes.filter((n: any) => n.liveness !== "online" || n.poll_liveness === "silent");
    const to = str(entry.action.to, "human");
    if (unhealthy.length) {
      const lines = unhealthy.map((n: any) => `- ${n.name ?? n.id}: liveness=${n.liveness} poll=${n.poll_liveness} last_seen=${n.last_seen_at ?? "never"}`);
      await store.sendMessage(to, SCHEDULER_ACTOR, `Node health (${entry.name}): ${unhealthy.length}/${nodes.length} approved node(s) unhealthy\n${lines.join("\n")}`);
    }
    return { nodes: nodes.length, unhealthy: unhealthy.length, sent_to: unhealthy.length ? to : null };
  },
};

/** Build a scheduler without timers. `tick(nowMs)` runs one pass and
 *  resolves to the slots this process fired. Exported for tests. */
export function createScheduler(store: SchedulerStore, options: SchedulerOptions = {}) {
  const policy = options.policy ?? loadPolicy();
  const entries = parseSchedule(policy.schedule);
  const hooks = options.hooks ?? {};
  const now = options.now ?? Date.now;
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  const onError = options.onError ?? (error => console.error("[underwright] scheduled activity failed:", error));
  let lastTick = now() - tickMs;

  const resolve = (entry: ScheduleEntry): ScheduleHook | undefined => {
    if (entry.action.type === "hook") return hooks[String(entry.action.hook)];
    return hooks[entry.action.type] ?? BUILTIN[entry.action.type];
  };

  for (const e of entries) {
    if (!resolve(e)) onError(new Error(`schedule "${e.name}": hook "${String(e.action.hook)}" is not registered; firings will fail`));
  }

  async function fire(entry: ScheduleEntry, slot: string, at: Date) {
    const claimed = await store.claimScheduleSlot(entry.name, slot, SCHEDULER_ACTOR, { action: entry.action.type });
    if (!claimed) return false;
    const started = Date.now();
    try {
      const run = resolve(entry);
      if (!run) throw new Error(`hook "${String(entry.action.hook)}" is not registered`);
      const outcome = await run({ store, entry, slot, now: at, policy });
      await store.finishScheduleSlot(entry.name, slot, "done", outcome ?? null, SCHEDULER_ACTOR);
      telemetry().event("schedule_fired", { name: entry.name, action: entry.action.type, status: "ok", duration_ms: Date.now() - started });
    } catch (error) {
      const detail = errorMessage(error);
      try { await store.finishScheduleSlot(entry.name, slot, "failed", { error: detail }, SCHEDULER_ACTOR); }
      catch (e) { onError(e); }
      telemetry().event("schedule_fired", { name: entry.name, action: entry.action.type, status: "error", error: detail, duration_ms: Date.now() - started });
      onError(new Error(`schedule "${entry.name}" (${slot}): ${detail}`));
    }
    return true;
  }

  async function tick(nowMs = now()) {
    const since = Math.min(lastTick, nowMs); // clock moved backward: look at this minute only
    lastTick = nowMs;
    const fired: Array<{ name: string; slot: string }> = [];
    for (const entry of entries) {
      const slot = dueSlot(entry, nowMs, since);
      if (!slot) continue;
      try {
        if (await fire(entry, slot, new Date(nowMs))) fired.push({ name: entry.name, slot });
      } catch (error) {
        onError(error); // claim failed (store down) — the next tick retries this slot
      }
    }
    return fired;
  }

  return { entries, tick };
}

/** Start the serve-owned scheduler. No-op when policy has no schedule.
 *  Ticks never overlap; stop() waits for an in-flight tick. */
export function startScheduler(store: SchedulerStore, options: SchedulerOptions = {}) {
  const { entries, tick } = createScheduler(store, options);
  if (!entries.length) return async () => {};
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  telemetry().event("scheduler", { status: "started", entries: entries.map(e => e.name).join(","), tick_ms: tickMs });

  let stopped = false;
  let running = false;
  let pending: Promise<unknown> = Promise.resolve();
  const run = () => {
    if (stopped || running) return;
    running = true;
    pending = tick().catch(options.onError ?? (e => console.error("[underwright] scheduler tick failed:", e)))
      .finally(() => { running = false; });
  };
  const timer = setInterval(run, tickMs);
  timer.unref();
  run();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  };
}
