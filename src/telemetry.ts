// gh-136 telemetry port: OTel-shaped spans/metrics behind an interface so the
// backend is swappable — JSONL file (default), stdout, OTLP/HTTP JSON, or off.
// Correlation keys (trace_id, span_id, job/task/node/session ids) are emitted
// as span attributes so analysis and alerting can join automation telemetry.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";

export interface SpanAttrs { [k: string]: string | number | boolean | null | undefined }

export interface Span {
  readonly trace_id: string;
  readonly span_id: string;
  /** Record a point-in-time inside the span (e.g. lease renewed, executor exited). */
  event(name: string, attrs?: SpanAttrs): void;
  end(status?: "ok" | "error", error?: unknown, attrs?: SpanAttrs): void;
}

export interface Telemetry {
  /** Start a span; parent links the trace when given, else a new trace starts. */
  span(name: string, attrs?: SpanAttrs, parent?: Span): Span;
  /** Standalone point event (poll outcome, session reauth, loop exit). */
  event(name: string, attrs?: SpanAttrs): void;
  /** Numeric observation (queue depth, running jobs, poll wait ms). */
  metric(name: string, value: number, attrs?: SpanAttrs): void;
  /** Wait for queued exporter writes (OTLP only; otherwise immediate). */
  flush?(): Promise<void>;
}

type Line = { ts: string; kind: "span" | "event" | "metric"; name: string } & Record<string, unknown>;

class NoopTelemetry implements Telemetry {
  span(_name: string, _a?: SpanAttrs, _p?: Span): Span {
    return { trace_id: "", span_id: "", event: () => {}, end: () => {} };
  }
  event(): void {}
  metric(): void {}
}

/** Appends one JSON object per line — ops/debugging output, rotation is the
 *  operator's (logrotate/journald) concern, same posture as console output. */
class Sink {
  constructor(private readonly write: (line: string) => void) {}
  emit(line: Line) { try { this.write(JSON.stringify(line) + "\n"); } catch { /* telemetry must never break the caller */ } }
}

const newTraceId = () => randomUUID().replaceAll("-", "");
const newSpanId = () => randomBytes(8).toString("hex");

class JsonlTelemetry implements Telemetry {
  constructor(private readonly sink: Sink, private readonly resource: SpanAttrs = {}) {}
  private base(): Pick<Line, "ts"> { return { ts: new Date().toISOString() }; }
  span(name: string, attrs: SpanAttrs = {}, parent?: Span): Span {
    const trace_id = parent?.trace_id || newTraceId();
    const span_id = newSpanId();
    const sink = this.sink, res = this.resource, base = this.base;
    const started = Date.now();
    sink.emit({ ...base(), kind: "span", name, phase: "start", trace_id, span_id,
      ...(parent ? { parent_span_id: parent.span_id } : {}), ...res, ...attrs });
    const events: Array<{ ts: string; name: string; attrs?: SpanAttrs }> = [];
    return {
      trace_id, span_id,
      event(evName: string, evAttrs?: SpanAttrs) { events.push({ ts: new Date().toISOString(), name: evName, attrs: evAttrs }); },
      end(status: "ok" | "error" = "ok", error?: unknown, endAttrs?: SpanAttrs) {
        sink.emit({ ...base(), kind: "span", name, phase: "end", trace_id, span_id,
          ...(parent ? { parent_span_id: parent.span_id } : {}), ...res, ...attrs, ...endAttrs,
          status, duration_ms: Date.now() - started,
          ...(events.length ? { events } : {}),
          ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}) });
      },
    };
  }
  event(name: string, attrs: SpanAttrs = {}) {
    this.sink.emit({ ...this.base(), kind: "event", name, ...this.resource, ...attrs });
  }
  metric(name: string, value: number, attrs: SpanAttrs = {}) {
    this.sink.emit({ ...this.base(), kind: "metric", name, value, ...this.resource, ...attrs });
  }
}

type FetchLike = typeof fetch;

const ns = (ms: number) => (BigInt(ms) * 1_000_000n).toString();

function otlpValue(value: string | number | boolean): Record<string, unknown> {
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  return { stringValue: value };
}

function otlpAttributes(attrs: SpanAttrs): Array<Record<string, unknown>> {
  return Object.entries(attrs)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => ({ key, value: otlpValue(value as string | number | boolean) }));
}

function parseHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (raw ?? "").split(",")) {
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

function otlpBaseEndpoint(endpoint?: string): string {
  const raw = (endpoint ?? process.env.UNDERWRIGHT_OTLP_ENDPOINT ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
  return raw.replace(/\/v1\/(traces|metrics|logs)$/, "");
}

/** Minimal OTLP/HTTP JSON exporter. It deliberately implements the wire
 *  format rather than pulling the full OTel SDK into the control plane: the
 *  exporter is additive, must never throw inside automation paths, and uses
 *  the same span/metric shapes an OTLP collector accepts. */
class OtlpTelemetry implements Telemetry {
  private queue: Promise<void> = Promise.resolve();
  private readonly resource: Record<string, unknown>;
  private readonly headers: Record<string, string>;

  constructor(private readonly endpoint: string, resource: SpanAttrs = {}, private readonly fetchImpl: FetchLike = globalThis.fetch) {
    const { service: serviceAlias, ...rest } = resource;
    const serviceName = rest["service.name"] ?? serviceAlias ?? "underwright";
    this.resource = { attributes: otlpAttributes({ ...rest, "service.name": serviceName }) };
    this.headers = {
      "content-type": "application/json",
      ...parseHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
      ...(process.env.UNDERWRIGHT_OTLP_TOKEN ? { authorization: `Bearer ${process.env.UNDERWRIGHT_OTLP_TOKEN}` } : {}),
    };
  }

  private post(path: string, body: unknown): void {
    this.queue = this.queue.then(async () => {
      try {
        await this.fetchImpl(`${this.endpoint}${path}`, { method: "POST", headers: this.headers, body: JSON.stringify(body) });
      } catch {
        // Telemetry is observability, not a second failure domain. The caller's
        // automation path must keep working when the collector is down.
      }
    });
  }

  flush(): Promise<void> { return this.queue; }

  private postSpans(spans: Array<Record<string, unknown>>): void {
    this.post("/v1/traces", {
      resourceSpans: [{ resource: this.resource, scopeSpans: [{ scope: { name: "underwright" }, spans }] }],
    });
  }

  span(name: string, attrs: SpanAttrs = {}, parent?: Span): Span {
    const trace_id = parent?.trace_id || newTraceId();
    const span_id = newSpanId();
    const startMs = Date.now();
    const events: Array<Record<string, unknown>> = [];
    return {
      trace_id,
      span_id,
      event(evName: string, evAttrs: SpanAttrs = {}) {
        events.push({ name: evName, timeUnixNano: ns(Date.now()), attributes: otlpAttributes(evAttrs) });
      },
      end: (status: "ok" | "error" = "ok", error?: unknown, endAttrs: SpanAttrs = {}) => {
        const message = error instanceof Error ? error.message : error ? String(error) : undefined;
        this.postSpans([{
          traceId: trace_id,
          spanId: span_id,
          ...(parent ? { parentSpanId: parent.span_id } : {}),
          name,
          kind: 1,
          startTimeUnixNano: ns(startMs),
          endTimeUnixNano: ns(Date.now()),
          attributes: otlpAttributes({ ...attrs, ...endAttrs, ...(message ? { error: message } : {}), ...(error ? { error_class: error instanceof Error ? error.constructor.name : "Error" } : {}) }),
          ...(events.length ? { events } : {}),
          status: { code: status === "error" ? 2 : 1, ...(message && status === "error" ? { message } : {}) },
        }]);
      },
    };
  }

  event(name: string, attrs: SpanAttrs = {}) {
    const at = Date.now();
    const failed = attrs.status === "error" || Boolean(attrs.error);
    this.postSpans([{
      traceId: newTraceId(),
      spanId: newSpanId(),
      name,
      kind: 1,
      startTimeUnixNano: ns(at),
      endTimeUnixNano: ns(at),
      attributes: otlpAttributes(attrs),
      status: { code: failed ? 2 : 1, ...(attrs.error ? { message: String(attrs.error) } : {}) },
    }]);
  }

  metric(name: string, value: number, attrs: SpanAttrs = {}) {
    this.post("/v1/metrics", {
      resourceMetrics: [{
        resource: this.resource,
        scopeMetrics: [{
          scope: { name: "underwright" },
          metrics: [{
            name,
            gauge: {
              dataPoints: [{
                asDouble: value,
                timeUnixNano: ns(Date.now()),
                attributes: otlpAttributes(attrs),
              }],
            },
          }],
        }],
      }],
    });
  }
}

let current: Telemetry = new NoopTelemetry();

/** Backend selection: UNDERWRIGHT_TELEMETRY=file|stdout|otlp|off (default off
 *  on import so library/test callers stay silent until entry points init).
 *  OTLP uses UNDERWRIGHT_OTLP_ENDPOINT or OTEL_EXPORTER_OTLP_ENDPOINT and
 *  optionally UNDERWRIGHT_OTLP_TOKEN / OTEL_EXPORTER_OTLP_HEADERS. */
export function initTelemetry(opts: { backend?: string; file?: string; endpoint?: string; resource?: SpanAttrs; fetchImpl?: FetchLike } = {}): Telemetry {
  const backend = (opts.backend ?? process.env.UNDERWRIGHT_TELEMETRY ?? "off").toLowerCase();
  if (backend === "off" || backend === "noop") { current = new NoopTelemetry(); return current; }
  if (backend === "stdout") { current = new JsonlTelemetry(new Sink(l => process.stdout.write(l)), opts.resource); return current; }
  if (backend === "otlp" || backend === "otlp-http" || backend === "otlp/json") {
    current = new OtlpTelemetry(otlpBaseEndpoint(opts.endpoint), opts.resource, opts.fetchImpl);
    return current;
  }
  const file = opts.file ?? process.env.UNDERWRIGHT_TELEMETRY_FILE ?? "underwright-telemetry.jsonl";
  mkdirSync(dirname(file), { recursive: true });
  current = new JsonlTelemetry(new Sink(l => appendFileSync(file, l)), opts.resource);
  return current;
}

export function telemetry(): Telemetry { return current; }

/** Run fn inside a span; ends it with ok/error from the outcome. */
export async function withSpan<T>(name: string, attrs: SpanAttrs, fn: (span: Span) => T | Promise<T>, parent?: Span): Promise<T> {
  const s = telemetry().span(name, attrs, parent);
  try {
    const out = await fn(s);
    s.end("ok");
    return out;
  } catch (error) {
    s.end("error", error);
    throw error;
  }
}
