# ADR-0018: Optional MLflow GenAI tracing for agent runs

Status: accepted · 2026-12-11 · Tracks: #225

## Context

The control plane records *ops* truth — jobs, leases, evidence, events, and
the gh-136 JSONL telemetry spans — but not *run* truth: why an agent thrashed,
which prompts and tools it burned, or whether "done" work was any good.
MLflow 3 GenAI tracing is a widely deployed store and UI for exactly that, and
it is where the eval roadmap (scorers over evidence) will run. It must not
become a hard dependency of an open-core control plane that also runs on
laptops and air-gapped nodes.

## Decision

1. **Env-gated, off by default.** `UNDERWRIGHT_MLFLOW_URI` (an http(s)
   tracking-server URL) turns tracing on. Unset — or a non-http value — means
   no tracer object, no network, no timers: zero behavior change.
2. **No dependency.** `src/mlflow-trace.ts` talks to the tracking server's
   REST API with Node's built-in `fetch`. The `mlflow` npm/Python packages are
   neither imported nor declared. MLflow 3 `StartTraceV3`
   (`POST /api/3.0/mlflow/traces`) records the trace info, tags and metadata,
   then one root `AGENT` span is uploaded under the same trace id through the
   server's OTLP/JSON endpoint (`POST /v1/traces`, MLflow ≥3.6) so the trace
   opens with span data. Servers without StartTraceV3 (404/501) get the
   MLflow 2.x `StartTrace`/`EndTrace` pair. Verified against MLflow 3.18.1.
3. **One trace per job execution, emitted where the job runs.** Both execution
   paths are instrumented: the node daemon (`src/node-run.ts`, around the
   `job.execute` span) and the legacy `uw-runner` supervisor
   (`src/runner.ts`, `executeLeasedJob`). The trace is written after the
   executor returns, fire-and-forget, with a bounded timeout
   (`UNDERWRIGHT_MLFLOW_TIMEOUT_MS`, default 5000). Export failures log once
   and never fail, delay, or alter the job.
4. **Metadata, not transcripts.** Prompts and job output are not exported —
   they can contain file contents and secrets (ADR-0011: execution-side data
   stays in the customer perimeter). The omnigent session link is the pointer
   to the full transcript (ADR-0012).

## Trace schema

Every key below is written both as a trace **tag** and as trace **metadata**,
so it can be searched in the MLflow UI (`tags.job_id = 'job-…'`,
`metadata.task_id = 'gh-225'`) and through `mlflow.search_traces`. Empty
values are omitted.

| Key | Source | Notes |
|---|---|---|
| `job_id` | job | Always present. |
| `task_id` | job | Board task, e.g. `gh-225`. |
| `attempt_id` | job lease | Distinguishes retries of one job. |
| `node` | node credential / runner host | `node_id` on the daemon, `--host` on `uw-runner`. |
| `runner` | — | `node` or `uw-runner`. |
| `agent_id` | runner | `uw-runner` path only. |
| `task_type` | node spec kind / job type | `launch-agent`, `run-script`, `test`, … |
| `backend` | invocation / result metadata | `omnigent` or `raw`. |
| `harness`, `model`, `model_tier`, `workspace` | launch spec | When the spec carries them. |
| `omnigent_session`, `omnigent_session_url` | result metadata, else the `omnigent session: X` marker in output | AC3 correlation key to the omnigent server session. |
| `omnigent_server` | invocation | `--server` endpoint when set (uw-runner). |
| `telemetry_trace_id` | gh-136 span | Joins the MLflow trace to `telemetry.jsonl` on the node. |
| `outcome`, `outcome_reason`, `exit_code` | executor result | `outcome` is `done`/`failed`; trace state is `OK`/`ERROR` accordingly. |
| `source` | — | Always `underwright`. |
| `mlflow.traceName` | — | `job <job_id>` (tag only). |

The experiment is `UNDERWRIGHT_MLFLOW_EXPERIMENT_ID`, else the experiment
named `UNDERWRIGHT_MLFLOW_EXPERIMENT` (default `underwright`), created on first
use. `UNDERWRIGHT_MLFLOW_TOKEN` (or `MLFLOW_TRACKING_TOKEN`) is sent as a
bearer token.

## Roadmap

1. **Harness spans (next).** Omnigent is the first integration point: with
   `omnigent_session` on the trace, an adapter can pull the session's
   LLM/tool-call history from the omnigent server and attach it as child spans
   (`LLM`, `TOOL` span types) — keeping transcripts in-perimeter when the
   tracking server is in-perimeter. Other harnesses follow where they expose
   structured session logs.
2. **Scorers / eval (follow-on issue).** MLflow 3 scorers run over the traced
   jobs: evidence quality (does `report_evidence` output actually show the
   tests passing?), evidence-vs-done correctness (was a `done` task reopened or
   its PR reverted?), and thrash signals (attempts per task, tokens per AC).
   Scores feed back as trace assessments and, later, into dispatch routing.
3. **Failed launches** are already traced (`outcome=failed`, `outcome_reason`)
   so they can be sliced once the launch-failure classifier lands.

## Consequences

- Operators get a searchable per-job run record with no new install.
- Each trace has a single root span today; LLM/tool child spans arrive with
  the harness adapters (roadmap 1). On MLflow 2.x / pre-3.6 servers the trace
  carries info and metadata only — still searchable.
- A trace is lost if the process dies between job end and export; the
  JSONL telemetry and the job row remain the source of ops truth.

## Validation

`node scripts/validate-mlflow-tracing.mjs [--uri http://<tracking-server>]`
(after `npm run build`) — negative cases (unset/invalid URI ⇒ no tracing, no
network) and positive cases (trace with job/task/attempt/node tags and the
omnigent session) against an in-process fake server; `--uri` adds a live
write + `tags.job_id` search round-trip. Unit coverage: `test/mlflow-trace.test.ts`.
