#!/usr/bin/env node
// gh-225 post-deploy validator: MLflow GenAI job tracing.
//
// Requirements: Node 18+, `npm run build` done (imports ../dist). No network
// beyond localhost unless --uri is given. Fixtures: an in-process fake MLflow
// tracking server on 127.0.0.1 (started and torn down here). With
// --uri <tracking-url> the positive case additionally writes one real trace to
// that server (tagged source=underwright, job_id=validate-gh225-<ts>) and
// reads it back via search — harmless, but it does leave that trace behind.
//
// Usage: node scripts/validate-mlflow-tracing.mjs [--uri http://mlflow:5000]
// Exit 0 when every case PASSes, 1 otherwise.
import { createServer } from "node:http";

const mod = await import(new URL("../dist/mlflow-trace.js", import.meta.url).href).catch(e => {
  console.error(`FAIL setup: cannot import dist/mlflow-trace.js — run npm run build (${e.message})`);
  process.exit(1);
});
const { mlflowTracer, mlflowConfigFromEnv, startJobTrace, omnigentSessionFrom } = mod;

let failures = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); if (!ok) failures++; };

const reqs = [];
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", c => (raw += c));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : null;
    reqs.push({ method: req.method, path: req.url, body });
    const send = (s, j) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (req.url.startsWith("/api/2.0/mlflow/experiments/get-by-name")) return send(200, { experiment: { experiment_id: "1" } });
    if (req.url === "/v1/traces") return send(200, {});
    if (req.url === "/api/3.0/mlflow/traces") return send(200, { trace: { trace_info: body.trace.trace_info } });
    send(404, {});
  });
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const fake = `http://127.0.0.1:${server.address().port}`;

try {
  // Negative: unset env → disabled, no requests.
  const off = startJobTrace({ job_id: "neg" }, mlflowTracer({}));
  const offId = await off.end({ status: "done" });
  check("negative: UNDERWRIGHT_MLFLOW_URI unset → tracing off, no network", !off.enabled && offId === null && reqs.length === 0);

  // Negative: bad URI is refused, not crashing.
  check("negative: non-http URI rejected", mlflowConfigFromEnv({ UNDERWRIGHT_MLFLOW_URI: "databricks" }) === null);

  // Positive: set env → one trace carrying job/task/attempt/node + omnigent session.
  const t = startJobTrace({ job_id: "job-v", task_id: "gh-225", attempt_id: "att-v", node: "node-v", runner: "node" },
    mlflowTracer({ UNDERWRIGHT_MLFLOW_URI: fake }));
  const id = await t.end({ status: "done" }, omnigentSessionFrom("omnigent session: sess-v"));
  const info = reqs.find(r => r.path === "/api/3.0/mlflow/traces")?.body?.trace?.trace_info;
  const tags = info?.tags ?? {};
  check("positive: trace emitted when URI set", t.enabled && typeof id === "string" && !!info);
  check("positive: job/task/attempt/node tags searchable",
    tags.job_id === "job-v" && tags.task_id === "gh-225" && tags.attempt_id === "att-v" && tags.node === "node-v",
    JSON.stringify(tags));
  const span = reqs.find(r => r.path === "/v1/traces")?.body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
  check("positive: root AGENT span uploaded under the same trace id", !!span && `tr-${span.traceId}` === info?.trace_id);
  check("positive: omnigent session captured", tags.omnigent_session === "sess-v" && info?.trace_metadata?.omnigent_session === "sess-v");

  // Optional: real tracking server round-trip.
  const real = process.argv.includes("--uri") ? process.argv[process.argv.indexOf("--uri") + 1] : null;
  if (real) {
    const env = { ...process.env, UNDERWRIGHT_MLFLOW_URI: real };
    const tracer = mlflowTracer(env);
    const jobId = `validate-gh225-${Date.now()}`;
    const rid = await startJobTrace({ job_id: jobId, task_id: "gh-225", attempt_id: "validate", node: "validator", runner: "validator" }, tracer).end({ status: "done" });
    check(`live: trace written to ${real}`, typeof rid === "string", String(rid));
    if (rid) {
      const exp = await tracer.experimentId();
      const headers = { "content-type": "application/json", ...(tracer.config.token ? { authorization: `Bearer ${tracer.config.token}` } : {}) };
      const q = new URLSearchParams({ experiment_ids: exp, filter: `tags.job_id = '${jobId}'` });
      const r = await fetch(`${real.replace(/\/+$/, "")}/api/2.0/mlflow/traces?${q}`, { headers }).then(x => x.json()).catch(() => ({}));
      check("live: trace found by tags.job_id search", (r.traces ?? []).length >= 1, `${(r.traces ?? []).length} match(es)`);
    }
  } else {
    console.log("SKIP live: pass --uri <tracking-server> to round-trip against a real MLflow");
  }
} finally {
  server.close();
}
console.log(failures ? `FAIL ${failures} case(s)` : "PASS all cases");
process.exit(failures ? 1 : 0);
