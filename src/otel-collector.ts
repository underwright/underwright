/** gh-408: boring single-process OTLP/HTTP receiver for automation telemetry.
 *
 *  The full OpenTelemetry collector is deliberately not a dependency of the
 *  fleet's first alert loop. This receiver accepts OTLP/JSON traces/metrics,
 *  reduces them to a small local state file, and exposes that state to the
 *  independent automation monitor. It is small enough to audit and boring
 *  enough to run on the same reliable host as the rest of the automation —
 *  while the monitor itself remains independent of the control-plane store. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AutomationEvent {
  ts: string;
  name: string;
  component: string;
  status: "ok" | "error";
  service?: string;
  node_id?: string;
  repo?: string;
  duration_ms?: number;
  heartbeat_interval_ms?: number;
  error?: string;
}

export interface AutomationMetric {
  ts: string;
  name: string;
  component: string;
  value: number;
  service?: string;
  node_id?: string;
  repo?: string;
  status?: string;
}

export interface AutomationState {
  version: 1;
  updated_at: string;
  events: AutomationEvent[];
  metrics: AutomationMetric[];
}

export const EMPTY_AUTOMATION_STATE: AutomationState = { version: 1, updated_at: "", events: [], metrics: [] };
const MAX_EVENTS = 5000;
const MAX_BODY = 1024 * 1024;

function valueOf(v: any): unknown {
  if (!v || typeof v !== "object") return v;
  if ("stringValue" in v) return v.stringValue;
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("boolValue" in v) return v.boolValue;
  return undefined;
}

function attrsOf(list: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of Array.isArray(list) ? list : []) {
    if (item?.key) out[item.key] = valueOf(item.value);
  }
  return out;
}

function isoFromUnixNano(raw: unknown, fallback = Date.now()): string {
  try {
    if (raw === undefined || raw === null || raw === "") return new Date(fallback).toISOString();
    const ms = typeof raw === "number" ? raw / 1e6 : Number(BigInt(String(raw)) / 1_000_000n);
    return new Date(ms).toISOString();
  } catch {
    return new Date(fallback).toISOString();
  }
}

function statusOf(raw: any, attrs: Record<string, unknown>): { status: "ok" | "error"; error?: string } {
  const code = raw?.code ?? raw;
  const errorish =
    code === 2 || code === "2" || code === "STATUS_CODE_ERROR" ||
    attrs.status === "error" || Boolean(attrs.error);
  const message = raw?.message ?? (attrs.error ? String(attrs.error) : undefined);
  return { status: errorish ? "error" : "ok", ...(message && errorish ? { error: String(message).slice(0, 500) } : {}) };
}

function inferComponent(name: string, attrs: Record<string, unknown>): string {
  const explicit = attrs["automation.component"] ?? attrs.component;
  if (typeof explicit === "string" && explicit) return explicit;
  if (name === "github_sync" || name.startsWith("github_sync")) return "github-sync";
  if (name === "node.heartbeat" || name.startsWith("node.heartbeat")) return "node-heartbeat";
  if (name.startsWith("dispatch.")) return "dispatcher";
  if (name.startsWith("watch.") || name.includes("uw-watch")) return "watch";
  return "other";
}

/** Extract automation-relevant span facts from an OTLP/JSON trace request. */
export function automationEventsFromOtlpTraces(body: any, receivedAt = Date.now()): AutomationEvent[] {
  const out: AutomationEvent[] = [];
  for (const resourceSpan of Array.isArray(body?.resourceSpans) ? body.resourceSpans : []) {
    const resourceAttrs = attrsOf(resourceSpan?.resource?.attributes);
    const service = typeof resourceAttrs["service.name"] === "string" ? resourceAttrs["service.name"] : undefined;
    for (const scopeSpan of Array.isArray(resourceSpan?.scopeSpans) ? resourceSpan.scopeSpans : []) {
      for (const span of Array.isArray(scopeSpan?.spans) ? scopeSpan.spans : []) {
        const attrs = attrsOf(span?.attributes);
        const name = String(span?.name ?? "");
        if (!name) continue;
        const component = inferComponent(name, attrs);
        if (component === "other") continue;
        const end = span.endTimeUnixNano ?? span.end_time_unix_nano ?? span.timeUnixNano;
        const start = span.startTimeUnixNano ?? span.start_time_unix_nano;
        const endedMs = (() => { try { return end ? Number(BigInt(String(end)) / 1_000_000n) : receivedAt; } catch { return receivedAt; } })();
        const startedMs = (() => { try { return start ? Number(BigInt(String(start)) / 1_000_000n) : endedMs; } catch { return endedMs; } })();
        const st = statusOf(span?.status, attrs);
        const nodeRaw = attrs.node_id ?? attrs.node ?? resourceAttrs.node_id ?? resourceAttrs.node;
        out.push({
          ts: isoFromUnixNano(end, receivedAt),
          name,
          component,
          status: st.status,
          ...(st.error ? { error: st.error } : {}),
          ...(service ? { service } : {}),
          ...(nodeRaw ? { node_id: String(nodeRaw).slice(0, 128) } : {}),
          ...(attrs.repo ? { repo: String(attrs.repo).slice(0, 200) } : {}),
          ...(endedMs >= startedMs ? { duration_ms: endedMs - startedMs } : {}),
          ...(Number.isFinite(Number(attrs.heartbeat_interval_ms)) ? { heartbeat_interval_ms: Number(attrs.heartbeat_interval_ms) } : {}),
        });
      }
    }
  }
  return out;
}

export function readAutomationState(file: string): AutomationState {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed?.version === 1 && Array.isArray(parsed.events)) return { ...EMPTY_AUTOMATION_STATE, ...parsed };
  } catch { /* absent/corrupt state starts empty; corrupt files are quarantined by the next atomic write */ }
  return { ...EMPTY_AUTOMATION_STATE, events: [], metrics: [] };
}

export function appendAutomationEvents(state: AutomationState, events: AutomationEvent[], now = Date.now(), maxEvents = MAX_EVENTS): AutomationState {
  if (!events.length) return state;
  const merged = [...state.events, ...events].sort((a, b) => a.ts.localeCompare(b.ts));
  return { ...state, version: 1, updated_at: new Date(now).toISOString(), events: merged.slice(-maxEvents) };
}

/** Extract automation-tagged gauge data points from an OTLP/JSON metrics request. */
export function automationMetricsFromOtlpMetrics(body: any, receivedAt = Date.now()): AutomationMetric[] {
  const out: AutomationMetric[] = [];
  for (const resourceMetric of Array.isArray(body?.resourceMetrics) ? body.resourceMetrics : []) {
    const resourceAttrs = attrsOf(resourceMetric?.resource?.attributes);
    const service = typeof resourceAttrs["service.name"] === "string" ? resourceAttrs["service.name"] : undefined;
    for (const scopeMetric of Array.isArray(resourceMetric?.scopeMetrics) ? resourceMetric.scopeMetrics : []) {
      for (const metric of Array.isArray(scopeMetric?.metrics) ? scopeMetric.metrics : []) {
        const name = String(metric?.name ?? "");
        const points = metric?.gauge?.dataPoints ?? metric?.sum?.dataPoints ?? [];
        for (const point of Array.isArray(points) ? points : []) {
          const attrs = attrsOf(point?.attributes);
          const component = inferComponent(name, attrs);
          if (!name || component === "other") continue;
          const rawValue = point.asDouble ?? point.asInt ?? point.as_int;
          const value = Number(rawValue);
          if (!Number.isFinite(value)) continue;
          const nodeRaw = attrs.node_id ?? attrs.node ?? resourceAttrs.node_id ?? resourceAttrs.node;
          out.push({
            ts: isoFromUnixNano(point.timeUnixNano ?? point.time_unix_nano, receivedAt),
            name,
            component,
            value,
            ...(service ? { service } : {}),
            ...(nodeRaw ? { node_id: String(nodeRaw).slice(0, 128) } : {}),
            ...(attrs.repo ? { repo: String(attrs.repo).slice(0, 200) } : {}),
            ...(attrs.status ? { status: String(attrs.status).slice(0, 32) } : {}),
          });
        }
      }
    }
  }
  return out;
}

export function appendAutomationMetrics(state: AutomationState, metrics: AutomationMetric[], now = Date.now(), maxMetrics = MAX_EVENTS): AutomationState {
  if (!metrics.length) return state;
  const merged = [...(state.metrics ?? []), ...metrics].sort((a, b) => a.ts.localeCompare(b.ts));
  return { ...state, version: 1, updated_at: new Date(now).toISOString(), metrics: merged.slice(-maxMetrics) };
}

export function writeAutomationState(file: string, state: AutomationState): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

async function bodyJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(buf);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

export interface OtlpCollectorHandle {
  server: Server;
  host: string;
  port: number;
  close(): Promise<void>;
}

export async function startOtlpCollector(opts: {
  host?: string;
  port?: number;
  stateFile: string;
  token?: string;
}): Promise<OtlpCollectorHandle> {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 4318;
  const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://otel-collector.local");
      if (url.pathname === "/health") { json(res, 200, { ok: true }); return; }
      if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) {
        json(res, 401, { error: "unauthorized" }); return;
      }
      if (req.method === "GET" && url.pathname === "/state") { json(res, 200, readAutomationState(opts.stateFile)); return; }
      if (req.method === "POST" && url.pathname === "/v1/metrics") {
        const body = await bodyJson(req);
        const metrics = automationMetricsFromOtlpMetrics(body);
        const state = appendAutomationMetrics(readAutomationState(opts.stateFile), metrics);
        if (metrics.length) writeAutomationState(opts.stateFile, state);
        json(res, 200, { accepted: metrics.length });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/traces") {
        const body = await bodyJson(req);
        const events = automationEventsFromOtlpTraces(body);
        const state = appendAutomationEvents(readAutomationState(opts.stateFile), events);
        if (events.length) writeAutomationState(opts.stateFile, state);
        json(res, 200, { accepted: events.length });
        return;
      }
      json(res, 404, { error: "not found" });
    } catch (error) {
      json(res, error instanceof SyntaxError ? 400 : 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  return {
    server,
    host,
    port: typeof address === "object" && address ? address.port : port,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
