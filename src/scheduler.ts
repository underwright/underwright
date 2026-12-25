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
import type { IStore } from "./istore.js";
import { loadPolicy, type Policy } from "./policy.js";
import { cronMatches, MIN_INTERVAL_SECONDS, parseSchedule, type ScheduleAction, type ScheduleEntry } from "./schedule-policy.js";
import { telemetry } from "./telemetry.js";
import {
  GROOM_ESCALATION_TITLE, GROOM_ID_PREFIX, groomCandidates, groomEscalation, groomSettings, groomTaskSpec,
  isGroomTask, needsGroom, type GroomCandidate,
} from "./groom.js";
import { groomSubjects } from "./worker-scope.js";
import { buildVelocity, DEFAULT_VELOCITY_WEEKS, formatVelocityDigest, MAX_VELOCITY_WEEKS, velocitySince } from "./velocity.js";
import { randomUUID } from "node:crypto";

export const SCHEDULER_ACTOR = "scheduler";
const DEFAULT_TICK_MS = 30_000;
const CRON_LOOKBACK_MINUTES = 10;
const MINUTE_MS = 60_000;

export type SchedulerStore = Pick<IStore, "claimScheduleSlot" | "finishScheduleSlot" | "log">
  & Partial<Pick<IStore, "digest" | "velocityData" | "submitJob" | "submitNodeTask" | "sendMessage" | "intakeTasks" | "listNodes"
    | "getTask" | "createTask" | "updateTask" | "listArtifacts" | "postArtifact">>;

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

const isObj = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const posNum = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;

export const SYNTHESIZED_GROOM_NAME = "groom-cadence";

/** gh-588: `lifecycle.groom` / `sdlc.grooming` declare a grooming cadence
 *  but nothing turns those knobs into a firing (schedule_firings was empty
 *  in production while 71 tasks sat untriaged). When `policy.schedule` has
 *  no groom action, synthesize the entry those blocks describe — the config
 *  operators already wrote is real intent. An explicit `groom` entry always
 *  wins, so synthesis can never double-fire. */
function synthesizedScheduleEntries(policy: Policy, parsed: ScheduleEntry[]): ScheduleEntry[] {
  if (parsed.some(e => e.action.type === "groom")) return [];
  const sg = isObj((policy as any).sdlc?.grooming) ? (policy as any).sdlc.grooming : undefined;
  const lg = isObj((policy as any).lifecycle?.groom) ? (policy as any).lifecycle.groom : undefined;
  const enabled = lg ? lg.enabled !== false : sg?.enabled === true;
  if (!enabled) return [];
  const everyMin = posNum(lg?.every_minutes) ?? posNum(sg?.every_minutes) ?? 60;
  return [{
    name: SYNTHESIZED_GROOM_NAME,
    interval_seconds: Math.max(MIN_INTERVAL_SECONDS, everyMin * 60),
    action: { type: "groom" },
  }];
}

/** gh-588: surface config that looks scheduled but can never fire — the
 *  missing `schedule` entry hid behind exactly this kind of dead knob. */
function deadConfigWarnings(policy: Policy, entries: ScheduleEntry[], synthesized: ScheduleEntry[]): string[] {
  const warnings: string[] = [];
  const types = new Set([...entries, ...synthesized].map(e => e.action.type));
  const sdlc = isObj((policy as any).sdlc) ? (policy as any).sdlc : {};
  if (isObj(sdlc.retro) && sdlc.retro.enabled !== false) {
    warnings.push(`sdlc.retro declares cadence (every ${sdlc.retro.every_days ?? "?"} days) but no "retro" schedule action type exists — nothing will ever fire it`);
  }
  const groomConfigured = isObj(sdlc.grooming) || isObj((policy as any).lifecycle?.groom);
  const groomExplicitlyOff = isObj(sdlc.grooming) && sdlc.grooming.enabled === false && !isObj((policy as any).lifecycle?.groom);
  if (groomConfigured && !types.has("groom") && !groomExplicitlyOff) {
    warnings.push("grooming is configured (sdlc.grooming / lifecycle.groom) but no groom schedule entry exists and no block enables it — untriaged tasks will never be groomed");
  }
  return warnings;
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

  /** gh-84 cadence producer: enqueue `type: groom` tasks for untriaged,
   *  stale, and blocked-past-re-eval items, forward undecidable groom items
   *  to the human mailbox, and post a summary to the triage mailbox.
   *  `{"mode":"report"}` keeps the pre-gh-84 report-only behaviour. */
  async groom(ctx) {
    return runGroomProducer(ctx);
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

/** Hooks shipped with the server, run by `{"type":"hook","hook":"<name>"}`.
 *  Named hooks, not new action types: a build that predates one still loads
 *  the policy, where an unknown action type fails every loadPolicy(). A
 *  `deps.scheduleHooks` entry with the same name overrides it. */
const BUILTIN_HOOKS: Record<string, ScheduleHook> = {
  /** gh-624: post the velocity digest as an artifact on `task_id`, or on the
   *  board (no task) when unset. */
  async "velocity-digest"({ store, entry, now }) {
    if (!store.velocityData || !store.postArtifact || !store.getTask) throw new Error("store does not support velocity");
    const { weeks = DEFAULT_VELOCITY_WEEKS, task_id } = entry.action;
    if (typeof weeks !== "number" || !Number.isInteger(weeks) || weeks < 1 || weeks > MAX_VELOCITY_WEEKS) {
      throw new Error(`action.weeks must be an integer from 1 to ${MAX_VELOCITY_WEEKS}, got ${JSON.stringify(weeks)}`);
    }
    if (task_id !== undefined && (typeof task_id !== "string" || !task_id.trim())) throw new Error("action.task_id must be a non-empty string");
    const taskId = task_id?.trim();
    if (taskId && !(await store.getTask(taskId))) throw new Error(`task ${taskId} not found`);
    const report = buildVelocity(await store.velocityData(velocitySince(now.getTime(), weeks)), { nowMs: now.getTime(), weeks });
    const res = await store.postArtifact({
      task_id: taskId, agent_id: SCHEDULER_ACTOR, kind: "note",
      title: `Velocity digest ${report.generated_at.slice(0, 10)}`, content: formatVelocityDigest(report),
    });
    if (res?.error) throw new Error(`postArtifact: ${res.error}`);
    return { artifact_id: res.id, task_id: taskId ?? null, trend: report.trend };
  },
};

/** Build a scheduler without timers. `tick(nowMs)` runs one pass and
 *  resolves to the slots this process fired. `warnings` names policy
 *  blocks that look scheduled but can never fire (gh-588 dead-config
 *  detection). Exported for tests. */
export function createScheduler(store: SchedulerStore, options: SchedulerOptions = {}) {
  const policy = options.policy ?? loadPolicy();
  const parsed = parseSchedule(policy.schedule);
  const synthesized = synthesizedScheduleEntries(policy, parsed);
  const entries = [...parsed, ...synthesized];
  const warnings = deadConfigWarnings(policy, parsed, synthesized);
  const hooks = options.hooks ?? {};
  const now = options.now ?? Date.now;
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  const onError = options.onError ?? (error => console.error("[underwright] scheduled activity failed:", error));
  let lastTick = now() - tickMs;

  const resolve = (entry: ScheduleEntry): ScheduleHook | undefined => {
    if (entry.action.type === "hook") {
      const name = String(entry.action.hook);
      return hooks[name] ?? BUILTIN_HOOKS[name];
    }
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

  return { entries, tick, warnings };
}

/** Start the serve-owned scheduler. No-op when policy has no schedule.
 *  Ticks never overlap; stop() waits for an in-flight tick. */
export function startScheduler(store: SchedulerStore, options: SchedulerOptions = {}) {
  const { entries, tick, warnings } = createScheduler(store, options);
  const onWarnErr = options.onError ?? (e => console.error("[underwright] dead-config audit failed:", e));
  for (const warning of warnings) {
    console.error(`[underwright] dead policy config: ${warning}`);
    void Promise.resolve(store.log("policy", "schedule", "dead_config", SCHEDULER_ACTOR, { warning })).catch(onWarnErr);
    telemetry().event("dead_config", { warning });
  }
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

/** The groom producer (gh-84). Exported for tests. Order per firing:
 *  1. escalate undecidable groom tasks (a `blocked` artifact, not yet
 *     escalated) to the human mailbox with lettered options;
 *  2. enqueue groom tasks for new candidates, skipping types whose pipeline
 *     has no groom stage and subjects already blocked by an unfinished
 *     groom task; each groom task is added to its subject's blocked_by so
 *     the subject stays unclaimable until grooming is done;
 *  3. report to the triage mailbox. */
export async function runGroomProducer({ store, entry, now, policy }: ScheduleContext) {
  if (!store.intakeTasks || !store.sendMessage) throw new Error("store does not support grooming");
  const settings = groomSettings(policy);
  const rows = await store.intakeTasks();
  const candidates = groomCandidates(rows, settings, now.getTime());
  const to = str(entry.action.to, "triage");
  const reportOnly = entry.action.mode === "report" || !store.getTask || !store.createTask || !store.updateTask;
  const maxPerRun = typeof entry.action.max_per_run === "number" && entry.action.max_per_run > 0
    ? Math.floor(entry.action.max_per_run) : settings.max_per_run;

  const escalated: string[] = [];
  const created: Array<{ id: string; subject: string; reason: string }> = [];
  const skipped: Array<{ id: string; why: string }> = [];

  if (!reportOnly) {
    // 1. Escalations: unfinished groom tasks that recorded a blocked artifact.
    const groomRows = rows.filter(r => r.status !== "done" && r.id.startsWith(GROOM_ID_PREFIX));
    for (const r of groomRows) {
      if (!store.listArtifacts || !store.postArtifact) break;
      try {
      const g = await store.getTask!(r.id);
      if (!g || !isGroomTask(g)) continue;
      const arts = (await store.listArtifacts(g.id)) as any[];
      const blocked = arts.filter(a => a.kind === "blocked");
      if (!blocked.length) continue;
      const lastBlocked = blocked[blocked.length - 1];
      const done = arts.some(a => a.title === GROOM_ESCALATION_TITLE && String(a.created_at) >= String(lastBlocked.created_at));
      if (done) continue;
      const subjects = [];
      for (const id of groomSubjects(g)) {
        const t = await store.getTask!(id);
        if (t) subjects.push({ id: t.id, title: t.title });
      }
      const body = groomEscalation({ groomTask: g, subjects, reason: String(lastBlocked.content ?? "") });
      await store.postArtifact({ task_id: g.id, agent_id: SCHEDULER_ACTOR, kind: "note", title: GROOM_ESCALATION_TITLE, content: body });
      await store.sendMessage(settings.escalate_to, SCHEDULER_ACTOR, body, g.id);
      escalated.push(g.id);
      } catch (error) {
        // gh-682: one bad groom row must not skip the remaining escalations
        console.error(`[underwright] groom escalation ${r.id}: ${error instanceof Error ? error.message : error}`);
      }
    }

    // 2. Enqueue groom tasks.
    for (const c of candidates) {
      if (created.length >= maxPerRun) { skipped.push({ id: c.id, why: "max_per_run" }); continue; }
      try {
      const subject = await store.getTask!(c.id);
      if (!subject || subject.claim) { skipped.push({ id: c.id, why: "claimed or missing" }); continue; }
      if (!needsGroom(subject.type, policy)) { skipped.push({ id: c.id, why: `pipeline ${subject.type || "default"} has no groom stage` }); continue; }
      let pending = false;
      for (const b of (subject.unfinished_blockers ?? []) as string[]) {
        if (b.startsWith(GROOM_ID_PREFIX) || isGroomTask(await store.getTask!(b))) { pending = true; break; }
      }
      if (pending) { skipped.push({ id: c.id, why: "groom already pending" }); continue; }
      const id = `${GROOM_ID_PREFIX}${c.id}-${randomUUID().slice(0, 6)}`;
      const res = await store.createTask!(groomTaskSpec(subject, c.reason, id));
      if (res?.error) { skipped.push({ id: c.id, why: `create failed: ${res.error}` }); continue; }
      const linked = await store.updateTask!(c.id, { blocked_by: [...(subject.blocked_by ?? []), id] }, SCHEDULER_ACTOR);
      if (linked?.error) { skipped.push({ id: c.id, why: `link failed: ${linked.error}` }); continue; }
      await store.log("task", c.id, "groom_enqueued", SCHEDULER_ACTOR, { groom_task_id: id, reason: c.reason, detail: c.detail, schedule: entry.name });
      created.push({ id, subject: c.id, reason: c.reason });
      } catch (error) {
        // gh-682: one candidate's store error must not skip the rest of the run
        skipped.push({ id: c.id, why: `error: ${error instanceof Error ? error.message : error}` });
      }
    }
  }

  // 3. Report.
  const reportable: GroomCandidate[] = reportOnly ? candidates : candidates.filter(c => created.some(g => g.subject === c.id));
  if (reportable.length || escalated.length) {
    const groomOf = new Map(created.map(g => [g.subject, g.id]));
    const lines = reportable.slice(0, 50).map(t => {
      const detail = t.reason === "untriaged" ? `(${t.detail})` : `(${t.reason}: ${t.detail})`;
      return `- ${t.id} ${t.title} ${detail}${groomOf.has(t.id) ? ` → ${groomOf.get(t.id)}` : ""}`;
    });
    const more = reportable.length > 50 ? `\n…and ${reportable.length - 50} more` : "";
    const esc = escalated.length ? `\nEscalated to ${settings.escalate_to}: ${escalated.join(", ")}` : "";
    const head = reportOnly
      ? `Backlog groom (${entry.name}): ${reportable.length} task(s) need grooming`
      : `Backlog groom (${entry.name}): enqueued ${created.length} groom task(s)`;
    await store.sendMessage(to, SCHEDULER_ACTOR, `${head}\n${lines.join("\n")}${more}${esc}`);
  }
  return {
    sent_to: reportable.length || escalated.length ? to : null,
    candidates: candidates.length,
    untriaged: candidates.filter(c => c.reason === "untriaged").length,
    created: created.map(g => g.id),
    escalated,
    skipped: skipped.length,
  };
}
