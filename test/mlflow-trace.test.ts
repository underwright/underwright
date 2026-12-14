import { afterEach, beforeEach, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { MlflowTracer, mlflowConfigFromEnv, mlflowTracer, omnigentSessionFrom, startJobTrace } from "../src/mlflow-trace.js";

type Req = { method: string; path: string; body: any };
let server: Server;
let uri: string;
let reqs: Req[];
let v3Status = 200;

beforeEach(async () => {
  reqs = [];
  v3Status = 200;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", c => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      reqs.push({ method: req.method!, path: req.url!, body });
      const send = (status: number, json: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
      if (req.url!.startsWith("/api/2.0/mlflow/experiments/get-by-name")) return send(404, { error_code: "RESOURCE_DOES_NOT_EXIST" });
      if (req.url === "/api/2.0/mlflow/experiments/create") return send(200, { experiment_id: "42" });
      if (req.url === "/api/3.0/mlflow/traces") return v3Status === 200 ? send(200, { trace: { trace_info: body.trace.trace_info } }) : send(v3Status, {});
      if (req.url === "/v1/traces") return send(200, {});
      if (req.method === "POST" && req.url === "/api/2.0/mlflow/traces") return send(200, { trace_info: { request_id: "tr-v2" } });
      if (req.method === "PATCH" && req.url === "/api/2.0/mlflow/traces/tr-v2") return send(200, { trace_info: { request_id: "tr-v2" } });
      send(404, {});
    });
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
  uri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => { await new Promise(r => server.close(r)); });

const meta = { job_id: "job-1", task_id: "gh-225", attempt_id: "att-1", node: "node-a", runner: "node", harness: "claude", backend: "omnigent", model_tier: "heavy" };

it("AC1: unset UNDERWRIGHT_MLFLOW_URI is a no-op — no tracer, inert handle, no network", async () => {
  expect(mlflowConfigFromEnv({})).toBeNull();
  expect(mlflowTracer({})).toBeNull();
  const t = startJobTrace(meta, mlflowTracer({}));
  expect(t.enabled).toBe(false);
  expect(await t.end({ status: "done" })).toBeNull();
  expect(reqs).toHaveLength(0);
});

it("AC1: non-http URI is refused (disabled, not crashing)", () => {
  expect(mlflowConfigFromEnv({ UNDERWRIGHT_MLFLOW_URI: "databricks" })).toBeNull();
  expect(mlflowConfigFromEnv({ UNDERWRIGHT_MLFLOW_URI: `${uri}/` })?.uri).toBe(uri);
});

it("AC1/AC2/AC3: set URI emits one MLflow 3 trace with searchable job metadata + omnigent session", async () => {
  const tracer = mlflowTracer({ UNDERWRIGHT_MLFLOW_URI: uri })!;
  const t = startJobTrace(meta, tracer);
  expect(t.enabled).toBe(true);
  const id = await t.end({ status: "failed", outcome_reason: "timeout", exit_code: 137 },
    omnigentSessionFrom("work...\nomnigent session: https://omni.example/s/abc123\n"));
  expect(id).toMatch(/^tr-[0-9a-f]{32}$/);
  expect(reqs.map(r => `${r.method} ${r.path.split("?")[0]}`)).toEqual([
    "GET /api/2.0/mlflow/experiments/get-by-name", "POST /api/2.0/mlflow/experiments/create", "POST /api/3.0/mlflow/traces", "POST /v1/traces"]);
  const info = reqs[2].body.trace.trace_info;
  expect(info.trace_location.mlflow_experiment.experiment_id).toBe("42");
  expect(info.state).toBe("ERROR");
  for (const bag of [info.tags, info.trace_metadata]) {
    expect(bag).toMatchObject({ job_id: "job-1", task_id: "gh-225", attempt_id: "att-1", node: "node-a", runner: "node",
      backend: "omnigent", model_tier: "heavy", outcome: "failed", outcome_reason: "timeout", exit_code: "137",
      omnigent_session: "https://omni.example/s/abc123", omnigent_session_url: "https://omni.example/s/abc123" });
  }
  // Root AGENT span lands under the same trace id via OTLP/JSON.
  const span = reqs[3].body.resourceSpans[0].scopeSpans[0].spans[0];
  expect(`tr-${span.traceId}`).toBe(info.trace_id);
  expect(span.status.code).toBe(2);
  expect(span.attributes).toContainEqual({ key: "job_id", value: { stringValue: "job-1" } });
  expect(span.attributes).toContainEqual({ key: "mlflow.spanType", value: { stringValue: '"AGENT"' } });
  // Transcripts never leave the node: previews carry ids/outcome only.
  expect(info.request_preview).not.toContain("work...");
  // Experiment id is cached across jobs.
  await tracer.startJob({ job_id: "job-2" }).end({ status: "done" });
  expect(reqs.filter(r => r.path.includes("experiments"))).toHaveLength(2);
});

it("falls back to the MLflow 2.x start/end trace API when StartTraceV3 is missing", async () => {
  v3Status = 404;
  const tracer = new MlflowTracer({ ...mlflowConfigFromEnv({ UNDERWRIGHT_MLFLOW_URI: uri, UNDERWRIGHT_MLFLOW_EXPERIMENT_ID: "7" })! });
  expect(await tracer.startJob(meta).end({ status: "done" })).toBe("tr-v2");
  const start = reqs.find(r => r.method === "POST" && r.path === "/api/2.0/mlflow/traces")!;
  expect(start.body.experiment_id).toBe("7");
  expect(start.body.tags).toContainEqual({ key: "job_id", value: "job-1" });
  const end = reqs.find(r => r.method === "PATCH")!;
  expect(end.body.status).toBe("OK");
});

it("export failures never throw into the job path", async () => {
  const tracer = new MlflowTracer({ uri: "http://127.0.0.1:1", experimentId: "1", experimentName: "x", timeoutMs: 500 });
  await expect(tracer.startJob(meta).end({ status: "done" })).resolves.toBeNull();
});

it("AC3: omnigent session prefers structured result metadata over output text", () => {
  expect(omnigentSessionFrom("omnigent session: from-text", { omnigent_session: "sess-9", omnigent_session_url: "https://omni/x" }))
    .toEqual({ omnigent_session: "sess-9", omnigent_session_url: "https://omni/x" });
  expect(omnigentSessionFrom("a\nomnigent session: s1\nomnigent session: s2")).toEqual({ omnigent_session: "s2" });
  expect(omnigentSessionFrom("no session here", {})).toEqual({});
});

it("AC4: mlflow is not a runtime dependency", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(Object.keys(pkg.dependencies ?? {}).filter(d => /mlflow/i.test(d))).toEqual([]);
  expect(readFileSync(new URL("../src/mlflow-trace.ts", import.meta.url), "utf8")).not.toMatch(/from ["']mlflow/);
});

it("AC1/AC2 end-to-end: executeLeasedJob emits a trace only when UNDERWRIGHT_MLFLOW_URI is set", async () => {
  const { SqliteStore } = await import("../src/store.js");
  const { executeLeasedJob } = await import("../src/runner.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "uw-mlflow-"));
  const store = new SqliteStore(join(dir, "jobs.db"));
  const call = async (name: string, a: any) => name === "renew_job" ? store.renewJob(a.job_id, a.agent_id, a.lease_token, a.ttl_seconds, a.result) :
    store.finishJob(a.job_id, a.status, a.result, a.agent_id, a.lease_token);
  const prev = process.env.UNDERWRIGHT_MLFLOW_URI;
  try {
    delete process.env.UNDERWRIGHT_MLFLOW_URI;
    store.submitJob({ agent_id: "a", type: "test", command: "echo off" });
    await executeLeasedJob(store.nextJob("r", "A"), call as any, { agentId: "r", host: "A" });
    await new Promise(r => setTimeout(r, 100));
    expect(reqs).toHaveLength(0);

    process.env.UNDERWRIGHT_MLFLOW_URI = uri;
    const j = store.submitJob({ agent_id: "a", type: "test", command: "echo on", task_id: undefined } as any);
    await executeLeasedJob(store.nextJob("r", "A"), call as any, { agentId: "r", host: "A" });
    for (let i = 0; i < 50 && !reqs.some(r => r.path === "/api/3.0/mlflow/traces"); i++) await new Promise(r => setTimeout(r, 20));
    const info = reqs.find(r => r.path === "/api/3.0/mlflow/traces")!.body.trace.trace_info;
    expect(info.tags).toMatchObject({ job_id: j.id, runner: "uw-runner", node: "A", agent_id: "r", outcome: "done", backend: "raw" });
    expect(store.getJob(j.id).status).toBe("done");
  } finally {
    if (prev === undefined) delete process.env.UNDERWRIGHT_MLFLOW_URI; else process.env.UNDERWRIGHT_MLFLOW_URI = prev;
    store.close(); rmSync(dir, { recursive: true, force: true });
  }
});
