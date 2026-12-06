/** gh-64: declarative scheduled activities — policy `schedule` parsing.
 *
 *  Shape (underwright.policy.json):
 *    "schedule": [
 *      { "name": "daily-digest", "cron": "0 9 * * *", "action": { "type": "digest", "to": "human" } },
 *      { "name": "build-check", "interval": "1h", "action": { "type": "job", "job": { "type": "build", "command": "npm run build" } } }
 *    ]
 *
 *  Exactly one of `cron` (five-field, UTC) or `interval` (seconds, or a
 *  duration string like "90s", "10m", "2h", "1d"; minimum 60s) is required.
 *  Validation collects every problem so a bad policy fails once with all of
 *  them, each prefixed by its location (e.g. `schedule[2] "nightly".cron`).
 *  This module has no imports so policy.ts can validate at load. */

export const SCHEDULE_ACTION_TYPES = ["digest", "job", "node_task", "groom", "node_health", "hook"] as const;
export type ScheduleActionType = typeof SCHEDULE_ACTION_TYPES[number];
export const MIN_INTERVAL_SECONDS = 60;

export interface CronSpec {
  expr: string;
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

export interface ScheduleAction {
  type: ScheduleActionType;
  [key: string]: unknown;
}

export interface ScheduleEntry {
  name: string;
  /** Exactly one of cron / interval_seconds is set. */
  cron?: CronSpec;
  interval_seconds?: number;
  action: ScheduleAction;
}

export class ScheduleConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid policy schedule:\n  - ${problems.join("\n  - ")}`);
    this.name = "ScheduleConfigError";
  }
}

const CRON_FIELDS: Array<{ key: keyof Pick<CronSpec, "minute" | "hour" | "dom" | "month" | "dow">; label: string; min: number; max: number }> = [
  { key: "minute", label: "minute", min: 0, max: 59 },
  { key: "hour", label: "hour", min: 0, max: 23 },
  { key: "dom", label: "day-of-month", min: 1, max: 31 },
  { key: "month", label: "month", min: 1, max: 12 },
  { key: "dow", label: "day-of-week", min: 0, max: 7 },
];

function parseCronField(text: string, label: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`${label} field "${text}": "${part}" is not a number, range (a-b), list, or step (*/n); names are not supported`);
    const step = m[4] === undefined ? 1 : Number(m[4]);
    if (!Number.isInteger(step) || step < 1) throw new Error(`${label} field "${text}": step must be >= 1`);
    let lo: number, hi: number;
    if (m[1] === "*") { lo = min; hi = max; }
    else {
      lo = Number(m[2]);
      hi = m[3] === undefined ? (m[4] === undefined ? lo : max) : Number(m[3]);
    }
    if (lo < min || hi > max) throw new Error(`${label} field "${text}": values must be within ${min}-${max}`);
    if (lo > hi) throw new Error(`${label} field "${text}": range start ${lo} is after end ${hi}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Parse a five-field UTC cron expression: minute hour day-of-month month day-of-week. */
export function parseCron(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron "${expr}" must have 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`);
  }
  const sets = CRON_FIELDS.map((f, i) => parseCronField(fields[i], f.label, f.min, f.max));
  const dow = sets[4];
  if (dow.has(7)) { dow.delete(7); dow.add(0); } // 7 is Sunday too
  return {
    expr: fields.join(" "),
    minute: sets[0], hour: sets[1], dom: sets[2], month: sets[3], dow,
    domAny: fields[2] === "*", dowAny: fields[4] === "*",
  };
}

/** True when `date`'s UTC minute matches. Vixie semantics: when both
 *  day-of-month and day-of-week are restricted, either may match. */
export function cronMatches(spec: CronSpec, date: Date): boolean {
  if (!spec.minute.has(date.getUTCMinutes()) || !spec.hour.has(date.getUTCHours())) return false;
  if (!spec.month.has(date.getUTCMonth() + 1)) return false;
  const domOk = spec.dom.has(date.getUTCDate());
  const dowOk = spec.dow.has(date.getUTCDay());
  if (spec.domAny && spec.dowAny) return true;
  if (spec.domAny) return dowOk;
  if (spec.dowAny) return domOk;
  return domOk || dowOk;
}

const DURATION_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

/** Seconds from a number (seconds) or a duration string ("90s", "10m", "2h", "1d"). */
export function parseInterval(raw: unknown): number {
  let seconds: number;
  if (typeof raw === "number") seconds = raw;
  else if (typeof raw === "string") {
    const m = /^\s*(\d+(?:\.\d+)?)\s*([smhd])\s*$/i.exec(raw);
    if (!m) throw new Error(`interval "${raw}" must be seconds or a duration like "90s", "10m", "2h", "1d"`);
    seconds = Number(m[1]) * DURATION_UNITS[m[2].toLowerCase()];
  } else {
    throw new Error(`interval must be a number of seconds or a duration string, got ${JSON.stringify(raw)}`);
  }
  if (!Number.isFinite(seconds) || seconds < MIN_INTERVAL_SECONDS) {
    throw new Error(`interval ${JSON.stringify(raw)} is below the ${MIN_INTERVAL_SECONDS}s minimum`);
  }
  return Math.floor(seconds);
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v: unknown) => typeof v === "string" && v.trim() !== "";

function actionProblems(action: Record<string, unknown>, hasHook: (name: string) => boolean): string[] {
  const p: string[] = [];
  const optString = (k: string) => {
    if (action[k] !== undefined && !nonEmpty(action[k])) p.push(`action.${k} must be a non-empty string`);
  };
  switch (action.type) {
    case "digest":
      optString("to"); optString("since");
      if (action.sms !== undefined && typeof action.sms !== "boolean") p.push("action.sms must be a boolean");
      break;
    case "groom":
    case "node_health":
      optString("to"); break;
    case "job": {
      const job = action.job;
      if (!isObj(job)) { p.push(`action.job must be an object like {"type":"build","command":"npm run build"}`); break; }
      if (!nonEmpty(job.type)) p.push("action.job.type is required (test|build|deploy|review|agent)");
      else if (job.type === "node") p.push(`action.job.type "node" is not allowed here; use action type "node_task"`);
      else if (job.type === "agent" ? !isObj(job.agent) : !nonEmpty(job.command)) {
        p.push(job.type === "agent" ? "action.job.agent is required for agent jobs" : "action.job.command is required");
      }
      break;
    }
    case "node_task":
      if (!isObj(action.node_spec)) p.push("action.node_spec must be an object (see submit_node_task)");
      optString("target_node_id");
      break;
    case "hook":
      if (!nonEmpty(action.hook)) p.push(`action.hook must name a registered hook`);
      else if (!hasHook(String(action.hook))) p.push(`action.hook "${action.hook}" is not a registered hook`);
      break;
    default:
      p.push(`action.type ${JSON.stringify(action.type)} is not one of ${SCHEDULE_ACTION_TYPES.join(", ")}`);
  }
  return p;
}

export interface ParseScheduleOptions {
  /** Names of hooks the caller can run; omit to accept any hook name. */
  hooks?: string[];
}

/** Validate and normalize policy `schedule`. Throws ScheduleConfigError
 *  listing every problem. Missing/null schedule is an empty list. Entries
 *  with `enabled: false` are validated but skipped. */
export function parseSchedule(raw: unknown, options: ParseScheduleOptions = {}): ScheduleEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ScheduleConfigError([`schedule must be an array of {name, cron|interval, action}, got ${typeof raw}`]);
  const hasHook = (name: string) => !options.hooks || options.hooks.includes(name);
  const problems: string[] = [];
  const entries: ScheduleEntry[] = [];
  const seen = new Set<string>();
  raw.forEach((item, i) => {
    const where = isObj(item) && nonEmpty(item.name) ? `schedule[${i}] "${String(item.name).trim()}"` : `schedule[${i}]`;
    if (!isObj(item)) { problems.push(`${where}: must be an object`); return; }
    const local: string[] = [];
    const name = nonEmpty(item.name) ? String(item.name).trim() : "";
    if (!name) local.push("name is required");
    else if (seen.has(name)) local.push(`duplicate name; schedule names must be unique`);
    else seen.add(name);
    if (item.enabled !== undefined && typeof item.enabled !== "boolean") local.push("enabled must be true or false");

    const hasCron = item.cron !== undefined;
    const hasInterval = item.interval !== undefined;
    let cron: CronSpec | undefined;
    let interval_seconds: number | undefined;
    if (hasCron === hasInterval) local.push(`exactly one of "cron" or "interval" is required`);
    else if (hasCron) {
      if (typeof item.cron !== "string") local.push(`cron must be a string like "0 9 * * *"`);
      else try { cron = parseCron(item.cron); } catch (e) { local.push((e as Error).message); }
    } else {
      try { interval_seconds = parseInterval(item.interval); } catch (e) { local.push((e as Error).message); }
    }

    if (!isObj(item.action)) local.push(`action must be an object with a "type" (${SCHEDULE_ACTION_TYPES.join(", ")})`);
    else local.push(...actionProblems(item.action, hasHook));

    if (local.length) { problems.push(...local.map(msg => `${where}: ${msg}`)); return; }
    if (item.enabled === false) return;
    entries.push({ name, ...(cron ? { cron } : { interval_seconds }), action: item.action as ScheduleAction });
  });
  if (problems.length) throw new ScheduleConfigError(problems);
  return entries;
}
