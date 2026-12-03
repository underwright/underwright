/** gh-408: independent automation alert probe.
 *
 *  This monitor intentionally does not read the control-plane database and
 *  does not report through the board. It consumes the small automation state
 *  written by the OTLP receiver, probes the control-plane health endpoint
 *  from outside, and posts to an external webhook. That keeps the last mile
 *  useful when the control plane — or the fleet's own job dispatch — is the
 *  broken thing. */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { readAutomationState, type AutomationEvent, type AutomationState } from "./otel-collector.js";

export interface AutomationViolation {
  rule: "watch_silence" | "sync_failure" | "node_heartbeat_absent" | "health_endpoint";
  severity: "critical";
  message: string;
  details?: Record<string, unknown>;
}

export interface HealthProbe {
  ok: boolean;
  status?: number;
  error?: string;
  duration_ms: number;
}

export interface AutomationMonitorOptions {
  stateFile?: string;
  /** Remote collector /state URL; preferred when the monitor runs off the collector host. */
  stateUrl?: string;
  /** Bearer token for a collector started with UNDERWRIGHT_OTLP_TOKEN. */
  collectorToken?: string;
  monitorStateFile: string;
  healthUrl: string;
  webhookUrl?: string;
  heartbeatUrl?: string;
  now?: number;
  fetchImpl?: typeof fetch;
  watchMaxSilenceMinutes?: number;
  syncWindowMinutes?: number;
  nodeHeartbeatMaxSilenceMs?: number;
  cooldownMinutes?: number;
}

interface MonitorState {
  open_rules: string[];
  last_alert_at?: string;
  last_recovery_at?: string;
}

const minutes = (n: number) => n * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const ageMs = (ts: string | undefined, now: number) => ts && Number.isFinite(Date.parse(ts)) ? now - Date.parse(ts) : Infinity;

function latest(events: AutomationEvent[], pred: (e: AutomationEvent) => boolean): AutomationEvent | undefined {
  return events.filter(pred).sort((a, b) => b.ts.localeCompare(a.ts))[0];
}

/** Pure four-rule evaluation. The absence of a signal is itself a failure:
 *  it means either the automation stopped or telemetry stopped — both are
 *  exactly the silent-failure shape this monitor exists to catch. */
export function evaluateAutomation(args: {
  events: AutomationEvent[];
  health: HealthProbe;
  now?: number;
  watchMaxSilenceMinutes?: number;
  syncWindowMinutes?: number;
  nodeHeartbeatMaxSilenceMs?: number;
}): AutomationViolation[] {
  const now = args.now ?? Date.now();
  const events = args.events;
  const violations: AutomationViolation[] = [];
  const watchMax = minutes(args.watchMaxSilenceMinutes ?? 30);
  const syncWindow = minutes(args.syncWindowMinutes ?? 30);
  const nodeMax = args.nodeHeartbeatMaxSilenceMs ?? 30_000;

  const watchOk = latest(events, e => e.component === "watch" && e.status === "ok");
  const watchAge = ageMs(watchOk?.ts, now);
  if (watchAge > watchMax) {
    violations.push({
      rule: "watch_silence", severity: "critical",
      message: `watch timer has not succeeded in ${Math.round(watchMax / 60000)} minutes`,
      details: { last_success_at: watchOk?.ts ?? null, age_ms: Number.isFinite(watchAge) ? watchAge : null },
    });
  }

  const syncFailures = events.filter(e => e.component === "github-sync" && e.status === "error" && ageMs(e.ts, now) <= syncWindow);
  if (syncFailures.length) {
    violations.push({
      rule: "sync_failure", severity: "critical",
      message: `board sync failed ${syncFailures.length} time(s) in the last ${Math.round(syncWindow / 60000)} minutes`,
      details: { failures: syncFailures.slice(-5).map(e => ({ ts: e.ts, repo: e.repo ?? null, error: e.error ?? null })) },
    });
  }

  const heartbeatEvents = events.filter(e => e.component === "node-heartbeat" && e.node_id);
  const byNode = new Map<string, AutomationEvent>();
  for (const e of heartbeatEvents) {
    const prior = byNode.get(e.node_id!);
    if (!prior || e.ts > prior.ts) byNode.set(e.node_id!, e);
  }
  if (!byNode.size) {
    violations.push({
      rule: "node_heartbeat_absent", severity: "critical",
      message: "no node daemon heartbeat telemetry has been received",
      details: { expected_signal: "node.heartbeat", max_silence_ms: nodeMax },
    });
  } else {
    for (const [nodeId, e] of byNode) {
      const age = ageMs(e.ts, now);
      const maxSilence = e.heartbeat_interval_ms && e.heartbeat_interval_ms > 0 ? 2 * e.heartbeat_interval_ms : nodeMax;
      if (age > maxSilence) {
        violations.push({
          rule: "node_heartbeat_absent", severity: "critical",
          message: `node ${nodeId} heartbeat absent for more than ${Math.round(maxSilence / 1000)} seconds`,
          details: { node_id: nodeId, last_heartbeat_at: e.ts, age_ms: age, max_silence_ms: maxSilence },
        });
      }
    }
  }

  if (!args.health.ok) {
    violations.push({
      rule: "health_endpoint", severity: "critical",
      message: `control-plane health endpoint is non-200${args.health.status ? ` (${args.health.status})` : ""}`,
      details: { status: args.health.status ?? null, error: args.health.error ?? null, duration_ms: args.health.duration_ms },
    });
  }
  return violations;
}

function readMonitorState(file: string): MonitorState {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return { open_rules: Array.isArray(parsed.open_rules) ? parsed.open_rules.filter((x: unknown) => typeof x === "string") : [], ...parsed };
  } catch {
    return { open_rules: [] };
  }
}

function writeMonitorState(file: string, state: MonitorState): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

async function fetchWithTimeout(fetchImpl: typeof fetch, url: string, init: RequestInit = {}, timeoutMs = 5000) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try { return await fetchImpl(url, { ...init, signal: abort.signal }); }
  finally { clearTimeout(timer); }
}

async function probeHealth(fetchImpl: typeof fetch, url: string): Promise<HealthProbe> {
  const started = Date.now();
  try {
    const res = await fetchWithTimeout(fetchImpl, url, { method: "GET" });
    return { ok: res.status === 200, status: res.status, duration_ms: Date.now() - started };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), duration_ms: Date.now() - started };
  }
}

async function postJson(fetchImpl: typeof fetch, url: string | undefined, payload: unknown) {
  if (!url) return { sent: false, reason: "no webhook configured" };
  try {
    const res = await fetchWithTimeout(fetchImpl, url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    return { sent: res.ok, status: res.status };
  } catch (error) {
    return { sent: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function ping(fetchImpl: typeof fetch, url: string | undefined) {
  if (!url) return { sent: false, reason: "no heartbeat configured" };
  try {
    const res = await fetchWithTimeout(fetchImpl, url, { method: "GET" });
    return { sent: res.ok, status: res.status };
  } catch (error) {
    return { sent: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function loadAutomationState(opts: AutomationMonitorOptions, fetchImpl: typeof fetch): Promise<AutomationState> {
  if (opts.stateUrl) {
    try {
      const res = await fetchWithTimeout(fetchImpl, opts.stateUrl, { method: "GET", headers: opts.collectorToken ? { authorization: `Bearer ${opts.collectorToken}` } : {} });
      if (!res.ok) return { version: 1, updated_at: "", events: [], metrics: [] };
      const parsed = await res.json() as Partial<AutomationState>;
      if (parsed?.version === 1 && Array.isArray(parsed.events)) {
        return { version: 1, updated_at: parsed.updated_at ?? "", events: parsed.events, metrics: parsed.metrics ?? [] };
      }
    } catch {
      // Collector absence means telemetry is absent; the normal watch/node
      // silence rules below turn that into the critical signal operators need.
    }
    return { version: 1, updated_at: "", events: [], metrics: [] };
  }
  return readAutomationState(opts.stateFile ?? "automation-telemetry-state.json");
}

/** One monitor pass. Exit-level semantics are intentionally simple so cron,
 *  systemd timers, or a watchdog host can run this without orchestration. */
export async function runAutomationMonitor(opts: AutomationMonitorOptions) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? Date.now();
  const heartbeat = await ping(fetchImpl, opts.heartbeatUrl);
  const health = await probeHealth(fetchImpl, opts.healthUrl);
  const state = await loadAutomationState(opts, fetchImpl);
  const violations = evaluateAutomation({
    events: state.events,
    health,
    now,
    watchMaxSilenceMinutes: opts.watchMaxSilenceMinutes,
    syncWindowMinutes: opts.syncWindowMinutes,
    nodeHeartbeatMaxSilenceMs: opts.nodeHeartbeatMaxSilenceMs,
  });
  const monitorState = readMonitorState(opts.monitorStateFile);
  const open = new Set(monitorState.open_rules);
  const current = [...new Set(violations.map(v => v.rule))].sort();
  const cooldown = minutes(opts.cooldownMinutes ?? 30);
  const lastAlertMs = monitorState.last_alert_at ? Date.parse(monitorState.last_alert_at) : NaN;
  let action: "alerted" | "suppressed" | "recovered" | "none" = "none";
  let webhook: unknown = { sent: false, reason: "not needed" };

  if (violations.length) {
    const sameOpen = current.length === open.size && current.every(rule => open.has(rule));
    if (sameOpen && Number.isFinite(lastAlertMs) && now - lastAlertMs < cooldown) {
      action = "suppressed";
    } else {
      const text = `[underwright] CRITICAL automation alert: ${violations.map(v => v.message).join("; ")}`;
      webhook = await postJson(fetchImpl, opts.webhookUrl, {
        event: "automation_alert",
        severity: "critical",
        rules: current,
        violations,
        timestamp: iso(now),
        text,
        content: text,
      });
      const delivered = (webhook as { sent?: boolean }).sent || !opts.webhookUrl;
      if (delivered) writeMonitorState(opts.monitorStateFile, { open_rules: current, last_alert_at: iso(now), last_recovery_at: monitorState.last_recovery_at });
      action = "alerted";
    }
  } else if (open.size) {
    const text = "[underwright] automation alert recovered: watch, sync, node heartbeat, and health checks are healthy";
    webhook = await postJson(fetchImpl, opts.webhookUrl, {
      event: "automation_recovered",
      severity: "info",
      timestamp: iso(now),
      text,
      content: text,
    });
    if ((webhook as { sent?: boolean }).sent || !opts.webhookUrl) writeMonitorState(opts.monitorStateFile, { open_rules: [], last_alert_at: monitorState.last_alert_at, last_recovery_at: iso(now) });
    action = "recovered";
  }

  return {
    ok: violations.length === 0,
    action,
    violations,
    health,
    heartbeat,
    webhook,
    state: { events: state.events.length, updated_at: state.updated_at || null },
  };
}
