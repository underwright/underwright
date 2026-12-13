// gh-225: optional MLflow GenAI tracing for agent-job introspection.
//
// Env-gated and dependency-free: when UNDERWRIGHT_MLFLOW_URI is unset every
// entry point here is a no-op (no fetch, no timers, no allocation beyond the
// null check). When set, each finished agent job is recorded as one MLflow
// trace via the tracking server's REST API (`fetch` — no `mlflow` package is
// imported, so there is nothing to install and nothing to break). Trace
// emission is best-effort: it never throws into, or delays, the job path.
//
// Schema (see docs/adr/0018-mlflow-genai-tracing.md): every trace carries the same
// underwright keys both as trace *tags* (searchable in the MLflow UI as
// `tags.job_id = '…'`) and as trace *metadata* (`metadata.job_id`). Job output
// and prompts are deliberately NOT exported — transcripts can contain file
// contents and secrets; the omnigent session link is the pointer to them.
import { randomBytes } from "node:crypto";

export interface MlflowConfig {
  uri: string;
  experimentId?: string;
  experimentName: string;
  token?: string;
  timeoutMs: number;
}

/** Null (tracing off) unless UNDERWRIGHT_MLFLOW_URI is an http(s) URL. */
export function mlflowConfigFromEnv(env: NodeJS.ProcessEnv = process.env): MlflowConfig | null {
  const raw = env.UNDERWRIGHT_MLFLOW_URI?.trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) {
    warnOnce(`UNDERWRIGHT_MLFLOW_URI must be an http(s) tracking-server URL; got "${raw}" — MLflow tracing disabled`);
    return null;
  }
  return {
    uri: raw.replace(/\/+$/, ""),
    experimentId: env.UNDERWRIGHT_MLFLOW_EXPERIMENT_ID?.trim() || undefined,
    experimentName: env.UNDERWRIGHT_MLFLOW_EXPERIMENT?.trim() || "underwright",
    token: env.UNDERWRIGHT_MLFLOW_TOKEN?.trim() || env.MLFLOW_TRACKING_TOKEN?.trim() || undefined,
    timeoutMs: Number(env.UNDERWRIGHT_MLFLOW_TIMEOUT_MS) > 0 ? Number(env.UNDERWRIGHT_MLFLOW_TIMEOUT_MS) : 5000,
  };
}

const warned = new Set<string>();
function warnOnce(msg: string) {
  if (warned.has(msg)) return;
  warned.add(msg);
  console.error(`[underwright] ${msg}`);
}

/** Run metadata attached to every job trace (AC2/AC3). Null/undefined keys are dropped. */
export interface JobTraceMeta {
  job_id: string;
  task_id?: string | null;
  attempt_id?: string | null;
  agent_id?: string | null;
  node?: string | null;
  runner?: "node" | "uw-runner" | string | null;
  backend?: string | null;
  harness?: string | null;
  model?: string | null;
  model_tier?: string | null;
  workspace?: string | null;
  omnigent_session?: string | null;
  omnigent_session_url?: string | null;
  omnigent_server?: string | null;
  [k: string]: string | number | boolean | null | undefined;
}

export interface JobTraceOutcome {
  status: "done" | "failed";
  outcome_reason?: string | null;
  exit_code?: number | null;
}

const SESSION_MARKER = /omnigent session[:\s]+(\S+)/gi;
const SESSION_URL = /https?:\/\/\S*omni\S*/gi;

/** AC3: the omnigent session from job result metadata first (structured,
 *  authoritative), else from the normalized `omnigent session: X` marker the
 *  runner appends to the result text, else an omnigent-looking URL. */
export function omnigentSessionFrom(result: string | null | undefined, metadata?: Record<string, unknown> | null):
  { omnigent_session?: string; omnigent_session_url?: string } {
  const m = metadata ?? {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  let session = str(m.omnigent_session) ?? str(m.omnigent_session_id) ?? str((m as any).omnigent?.session_id);
  let url = str(m.omnigent_session_url) ?? str((m as any).omnigent?.session_url);
  if (!session && !url && result) {
    const markers = [...result.matchAll(SESSION_MARKER)].map(x => x[1]);
    const urls = [...result.matchAll(SESSION_URL)].map(x => x[0]);
    session = markers.at(-1) ?? urls.at(-1);
  }
  if (session && !url && /^https?:\/\//i.test(session)) url = session;
  return { ...(session ? { omnigent_session: session } : {}), ...(url ? { omnigent_session_url: url } : {}) };
}

type Fetch = typeof fetch;

/** Started-job handle. `end` resolves once the trace is written (or dropped);
 *  callers should not await it on the hot path — `void handle.end(...)`. */
export interface JobTrace {
  readonly enabled: boolean;
  end(outcome: JobTraceOutcome, extra?: Partial<JobTraceMeta>): Promise<string | null>;
}

const DISABLED: JobTrace = { enabled: false, end: async () => null };

function clean(meta: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === null || v === undefined || v === "") continue;
    // MLflow caps tag values; keep well under it.
    out[k] = String(v).slice(0, 4000);
  }
  return out;
}

export class MlflowTracer {
  private experiment: Promise<string | null> | null = null;
  constructor(readonly config: MlflowConfig, private readonly fetchImpl: Fetch = fetch) {}

  private async req(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; json: any }> {
    const res = await this.fetchImpl(this.config.uri + path, {
      method,
      headers: { "content-type": "application/json", ...(this.config.token ? { authorization: `Bearer ${this.config.token}` } : {}), ...extraHeaders },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { status: res.status, json };
  }

  /** Experiment id: explicit env, else get-or-create by name. Cached; a
   *  failure is retried on the next job rather than latched off. */
  experimentId(): Promise<string | null> {
    if (this.config.experimentId) return Promise.resolve(this.config.experimentId);
    this.experiment ??= (async () => {
      const name = this.config.experimentName;
      const got = await this.req("GET", `/api/2.0/mlflow/experiments/get-by-name?experiment_name=${encodeURIComponent(name)}`);
      if (got.status === 200 && got.json?.experiment?.experiment_id) return String(got.json.experiment.experiment_id);
      const made = await this.req("POST", "/api/2.0/mlflow/experiments/create", { name });
      if (made.status === 200 && made.json?.experiment_id) return String(made.json.experiment_id);
      throw new Error(`experiment "${name}" unavailable (get ${got.status}, create ${made.status})`);
    })().catch(error => { this.experiment = null; throw error; });
    return this.experiment;
  }

  /** Begin timing one job. Nothing is sent until `end`. */
  startJob(meta: JobTraceMeta): JobTrace {
    const started = Date.now();
    return {
      enabled: true,
      end: async (outcome, extra = {}) => {
        try {
          return await this.write({ ...meta, ...extra }, outcome, started, Date.now());
        } catch (error) {
          warnOnce(`MLflow trace export failed (${error instanceof Error ? error.message : String(error)}); jobs are unaffected`);
          return null;
        }
      },
    };
  }

  /** One trace per job. MLflow 3 `StartTraceV3` first; tracking servers that
   *  predate it (404/501) get the MLflow 2.x start/end trace pair. */
  private async write(meta: JobTraceMeta, outcome: JobTraceOutcome, startMs: number, endMs: number): Promise<string> {
    const experiment_id = await this.experimentId();
    const kv = clean({
      ...meta,
      outcome: outcome.status,
      outcome_reason: outcome.outcome_reason,
      exit_code: outcome.exit_code,
      source: "underwright",
    });
    const state = outcome.status === "done" ? "OK" : "ERROR";
    const preview = JSON.stringify({ job_id: meta.job_id, task_id: meta.task_id ?? null, outcome: outcome.status,
      ...(outcome.outcome_reason ? { outcome_reason: outcome.outcome_reason } : {}) });
    const trace_id = `tr-${randomBytes(16).toString("hex")}`;
    const v3 = await this.req("POST", "/api/3.0/mlflow/traces", {
      trace: {
        trace_info: {
          trace_id,
          trace_location: { type: "MLFLOW_EXPERIMENT", mlflow_experiment: { experiment_id } },
          request_time: new Date(startMs).toISOString(),
          execution_duration: `${((endMs - startMs) / 1000).toFixed(3)}s`,
          state,
          request_preview: preview,
          response_preview: preview,
          trace_metadata: kv,
          tags: { ...kv, "mlflow.traceName": `job ${meta.job_id}` },
        },
      },
    });
    if (v3.status === 200) {
      // Root AGENT span via the server's OTLP/JSON endpoint (MLflow ≥3.6), so
      // the trace opens with span data in the UI and `search_traces` loads it.
      // Same trace id → the span attaches to the trace created above. Older
      // servers lack /v1/traces; the trace info alone still stands.
      const otlp = await this.req("POST", "/v1/traces", {
        resourceSpans: [{
          resource: { attributes: [{ key: "service.name", value: { stringValue: "underwright" } }] },
          scopeSpans: [{ scope: { name: "underwright" }, spans: [{
            traceId: trace_id.slice(3), spanId: randomBytes(8).toString("hex"), name: `job ${meta.job_id}`, kind: 1,
            startTimeUnixNano: `${startMs}000000`, endTimeUnixNano: `${endMs}000000`,
            attributes: [
              { key: "mlflow.spanType", value: { stringValue: JSON.stringify("AGENT") } },
              ...Object.entries(kv).map(([key, v]) => ({ key, value: { stringValue: v } })),
            ],
            status: { code: state === "OK" ? 1 : 2, ...(outcome.outcome_reason ? { message: String(outcome.outcome_reason) } : {}) },
          }] }],
        }],
      }, { "x-mlflow-experiment-id": experiment_id! });
      if (otlp.status !== 200 && otlp.status !== 404) warnOnce(`MLflow OTLP span upload HTTP ${otlp.status}; trace info was recorded without spans`);
      return v3.json?.trace?.trace_info?.trace_id ?? trace_id;
    }
    if (v3.status !== 404 && v3.status !== 501) throw new Error(`StartTraceV3 HTTP ${v3.status}`);
    const pairs = (o: Record<string, string>) => Object.entries(o).map(([key, value]) => ({ key, value }));
    const start = await this.req("POST", "/api/2.0/mlflow/traces", {
      experiment_id, timestamp_ms: startMs, request_metadata: pairs(kv), tags: pairs({ ...kv, "mlflow.traceName": `job ${meta.job_id}` }),
    });
    const request_id = start.json?.trace_info?.request_id;
    if (start.status !== 200 || !request_id) throw new Error(`StartTrace HTTP ${start.status}`);
    const end = await this.req("PATCH", `/api/2.0/mlflow/traces/${encodeURIComponent(request_id)}`, {
      request_id, timestamp_ms: endMs, status: state, request_metadata: pairs(kv), tags: pairs(kv),
    });
    if (end.status !== 200) throw new Error(`EndTrace HTTP ${end.status}`);
    return request_id;
  }
}

let cached: { key: string; tracer: MlflowTracer | null } | null = null;

/** Process-wide tracer from env (null when UNDERWRIGHT_MLFLOW_URI is unset). */
export function mlflowTracer(env: NodeJS.ProcessEnv = process.env): MlflowTracer | null {
  const key = [env.UNDERWRIGHT_MLFLOW_URI, env.UNDERWRIGHT_MLFLOW_EXPERIMENT_ID, env.UNDERWRIGHT_MLFLOW_EXPERIMENT].join("\u0000");
  if (cached?.key !== key) {
    const config = mlflowConfigFromEnv(env);
    cached = { key, tracer: config ? new MlflowTracer(config) : null };
  }
  return cached.tracer;
}

/** AC1 entry point: a job trace when tracing is configured, else an inert
 *  handle whose `end` resolves null without touching the network. */
export function startJobTrace(meta: JobTraceMeta, tracer: MlflowTracer | null = mlflowTracer()): JobTrace {
  return tracer ? tracer.startJob(meta) : DISABLED;
}
