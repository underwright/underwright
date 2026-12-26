/** gh-275: fleet starvation alerting.
 *
 *  Monitors that report into the board are useless when the board is the
 *  thing that is stuck — the human inbox filled with 205 unread messages
 *  during a 2-day total outage. This module closes that gap:
 *
 *  1. Starvation detector: demand exists (open/blocked tasks) and zero jobs
 *     finished `done` over a configurable window → critical alert, with a
 *     reason breakdown (no-eligible / no-capable-node / all-failing / stalled).
 *  2. Out-of-band last mile: the alert POSTs to an external webhook (the
 *     starvation webhook_url, else the human_notify webhook) — ntfy, Slack,
 *     Discord, an SMS bridge — so delivery does not depend on the fleet.
 *  3. Dead-man switch: every check GETs an external heartbeat URL
 *     (healthchecks.io-style). If the control-plane host dies, the pings stop
 *     and the external service raises the alarm.
 *
 *  Alert state is durable (events table), so restarts neither re-spam nor
 *  forget an open alert. */
import type { FleetActivity, IStore } from "./istore.js";
export type { FleetActivity } from "./istore.js";
import { nodeAcceptsWork } from "./node-protocol.js";
import { getHumanNotifyPolicy, loadPolicy, type Policy } from "./policy.js";

const HOUR_MS = 3_600_000;

export type StarvationReason = "no-eligible" | "no-capable-node" | "all-failing" | "stalled";

export interface StarvationRule {
  enabled?: boolean;
  window_hours?: number;
  cooldown_hours?: number;
  check_minutes?: number;
  webhook_url?: string;
  heartbeat_url?: string;
  notify_agent?: string;
}

export interface StarvationPolicy {
  enabled: boolean;
  window_hours: number;
  cooldown_hours: number;
  check_minutes: number;
  /** Out-of-band alert target; falls back to the human_notify webhook. */
  webhook_url: string | null;
  /** Dead-man switch ping target; null disables the heartbeat. */
  heartbeat_url: string | null;
  /** In-band inbox that also receives the alert (best effort). */
  notify_agent: string;
}

export const STARVATION_ENTITY = "fleet";
export const STARVATION_ENTITY_ID = "starvation";

function positive(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function url(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/** Policy `starvation` block. On by default: detection is cheap and the alert
 *  still lands in the human inbox when no webhook is configured. */
export function getStarvationPolicy(policy: Policy = loadPolicy()): StarvationPolicy {
  const raw = ((policy as any).starvation ?? {}) as StarvationRule;
  const rule = raw && typeof raw === "object" ? raw : {};
  const notify = getHumanNotifyPolicy(policy);
  return {
    enabled: rule.enabled !== false,
    window_hours: positive(rule.window_hours, 6),
    cooldown_hours: positive(rule.cooldown_hours, 6),
    check_minutes: positive(rule.check_minutes, 10),
    webhook_url: url(rule.webhook_url) ?? notify.webhook_url,
    heartbeat_url: url(rule.heartbeat_url),
    notify_agent: typeof rule.notify_agent === "string" && rule.notify_agent.trim() ? rule.notify_agent.trim() : "human",
  };
}

export interface StarvationSnapshot {
  window_hours: number;
  /** Open tasks with no unfinished blockers — work a node could pick up now. */
  eligible: number;
  /** Tasks waiting on blockers or parked as blocked. */
  blocked: number;
  jobs_done: number;
  jobs_failed: number;
  nodes_approved: number;
  /** Approved nodes currently polling for work. */
  nodes_capable: number;
}

export interface StarvationVerdict {
  starved: boolean;
  reasons: StarvationReason[];
  snapshot: StarvationSnapshot;
  text: string;
}

/** Pure classifier. Starved = demand exists and no job finished `done` in the
 *  window. Reasons are non-exclusive; `stalled` means none of the specific
 *  causes explain it (nodes polling, nothing failing, nothing finishing). */
export function detectStarvation(s: StarvationSnapshot): StarvationVerdict {
  const demand = s.eligible + s.blocked;
  const starved = demand > 0 && s.jobs_done === 0;
  const reasons: StarvationReason[] = [];
  if (starved) {
    if (s.eligible === 0) reasons.push("no-eligible");
    if (s.nodes_capable === 0) reasons.push("no-capable-node");
    if (s.jobs_failed > 0) reasons.push("all-failing");
    if (!reasons.length) reasons.push("stalled");
  }
  const facts =
    `${s.eligible} eligible, ${s.blocked} blocked; ` +
    `jobs ${s.jobs_done} done / ${s.jobs_failed} failed in ${s.window_hours}h; ` +
    `${s.nodes_capable}/${s.nodes_approved} approved nodes polling`;
  const text = starved
    ? `[underwright] CRITICAL fleet starved: 0 jobs completed in ${s.window_hours}h with work waiting (${reasons.join(", ")}). ${facts}`
    : `[underwright] fleet throughput ok: ${facts}`;
  return { starved, reasons, snapshot: s, text };
}

export type StarvationStore = Pick<IStore, "listTasks" | "listNodes" | "log" | "sendMessage" | "fleetActivity">;

export async function snapshotFleet(store: StarvationStore, windowHours: number, now = Date.now()): Promise<{ snapshot: StarvationSnapshot; activity: FleetActivity }> {
  const since = new Date(now - windowHours * HOUR_MS).toISOString();
  const [tasks, nodes, activity] = await Promise.all([store.listTasks(), store.listNodes(), store.fleetActivity(since)]);
  let eligible = 0;
  let blocked = 0;
  for (const t of tasks ?? []) {
    if (t.status === "open") eligible++;
    else if (t.status === "blocked") blocked++;
  }
  const approved = (nodes ?? []).filter((n: any) => n.state === "approved");
  return {
    activity,
    snapshot: {
      window_hours: windowHours,
      eligible,
      blocked,
      jobs_done: activity.jobs_done,
      jobs_failed: activity.jobs_failed,
      nodes_approved: approved.length,
      nodes_capable: approved.filter((n: any) => n.poll_liveness === "polling" && nodeAcceptsWork(n)).length,
    },
  };
}

export interface StarvationCheckResult {
  verdict: StarvationVerdict;
  action: "alerted" | "recovered" | "suppressed" | "none";
  webhook?: { sent: boolean; status?: number; error?: string; reason?: string };
  heartbeat?: { sent: boolean; status?: number; error?: string; reason?: string };
}

async function post(target: string | null, body: unknown, fetchImpl: typeof fetch) {
  if (!target) return { sent: false, reason: "no webhook configured" };
  try {
    const res = await fetchImpl(target, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { sent: res.ok, status: res.status };
  } catch (error: any) {
    return { sent: false, error: String(error?.message ?? error) };
  }
}

async function ping(target: string | null, fetchImpl: typeof fetch) {
  if (!target) return { sent: false, reason: "no heartbeat configured" };
  try {
    const res = await fetchImpl(target, { method: "GET" });
    return { sent: res.ok, status: res.status };
  } catch (error: any) {
    return { sent: false, error: String(error?.message ?? error) };
  }
}

/** One monitor tick: ping the dead-man switch, classify, and alert or
 *  announce recovery with cooldown — state lives in the events table. */
export async function checkStarvation(
  store: StarvationStore,
  policy: Policy = loadPolicy(),
  fetchImpl: typeof fetch = globalThis.fetch,
  now = Date.now(),
): Promise<StarvationCheckResult> {
  const cfg = getStarvationPolicy(policy);
  // Heartbeat first: it proves the control plane is alive even if the
  // classification below throws.
  const heartbeat = await ping(cfg.heartbeat_url, fetchImpl);
  const { snapshot, activity } = await snapshotFleet(store, cfg.window_hours, now);
  const verdict = detectStarvation(snapshot);
  const lastMs = activity.last_at ? Date.parse(activity.last_at) : NaN;
  const alertOpen = activity.last_action === "starvation_alert";

  if (verdict.starved) {
    if (alertOpen && Number.isFinite(lastMs) && now - lastMs < cfg.cooldown_hours * HOUR_MS) {
      return { verdict, action: "suppressed", heartbeat };
    }
    const payload = {
      event: "fleet_starved",
      severity: "critical",
      reasons: verdict.reasons,
      ...snapshot,
      timestamp: new Date(now).toISOString(),
      text: verdict.text,
      content: verdict.text,
    };
    const webhook = await post(cfg.webhook_url, payload, fetchImpl);
    await store.log(STARVATION_ENTITY, STARVATION_ENTITY_ID, "starvation_alert", "starvation-monitor", { ...payload, webhook });
    try { await store.sendMessage(cfg.notify_agent, "starvation-monitor", verdict.text); } catch { /* in-band is best effort */ }
    return { verdict, action: "alerted", webhook, heartbeat };
  }

  if (alertOpen) {
    const text = `[underwright] fleet recovered: ${snapshot.jobs_done} job(s) completed in the last ${snapshot.window_hours}h`;
    const payload = { event: "fleet_recovered", severity: "info", ...snapshot, timestamp: new Date(now).toISOString(), text, content: text };
    const webhook = await post(cfg.webhook_url, payload, fetchImpl);
    await store.log(STARVATION_ENTITY, STARVATION_ENTITY_ID, "starvation_recovered", "starvation-monitor", { ...payload, webhook });
    try { await store.sendMessage(cfg.notify_agent, "starvation-monitor", text); } catch { /* best effort */ }
    return { verdict, action: "recovered", webhook, heartbeat };
  }
  return { verdict, action: "none", heartbeat };
}

/** Run checkStarvation every `check_minutes` (policy re-read each tick). */
export function startStarvationMonitor(
  store: StarvationStore,
  opts: { intervalMs?: number; loadPolicy?: () => Policy; fetchImpl?: typeof fetch; onError?: (e: unknown) => void } = {},
) {
  const load = opts.loadPolicy ?? (() => loadPolicy());
  const onError = opts.onError ?? (e => console.error("[underwright] starvation check failed:", e));
  const intervalMs = opts.intervalMs ?? getStarvationPolicy(load()).check_minutes * 60_000;
  let running = false;
  let pending: Promise<unknown> = Promise.resolve();
  const tick = () => {
    if (running) return;
    running = true;
    pending = (async () => {
      try {
        const policy = load();
        if (!getStarvationPolicy(policy).enabled) return;
        await checkStarvation(store, policy, opts.fetchImpl ?? globalThis.fetch);
      } catch (error) {
        onError(error);
      } finally {
        running = false;
      }
    })();
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
