# ADR-0013: Extensible integration hooks, durable event outbox, and active agent notifications

Status: proposed · 2026-12-01 · Tracks: #323

## Context

ADR-0001 settles stateless HTTP MCP on the control plane and ADR-0011 fixes the
deployment boundary: the control plane owns coordination metadata while worker
nodes execute inside the customer environment. Integrating UnderWright with
external operational tools — starting with PartyLine (Lakebase Sprint
Operational Ledger, Validation Queue, cross-fleet claims, and cross-harness
wake channels) — exposes three structural gaps:

1. **Integrations are hardcoded.** Today only GitHub (`src/github.ts`,
   `src/webhook.ts`) and a 2-event fire-and-forget human webhook
   (`human_notify` in `src/digest.ts`) exist. Adding another external tool
   requires editing core control-plane code or `src/schema.ts`.
2. **Customer-perimeter auth cannot cross ADR-0011.** Tools like PartyLine sit
   behind Databricks Apps OAuth (`databricks auth token -p <profile>`) and
   per-clone `.partyline/config.json`. Storing customer OAuth credentials on a
   hosted control plane or running arbitrary hook subprocesses on the server
   would break ADR-0011, and synchronous network I/O inside SQLite/Postgres
   transactions risks `SQLITE_BUSY` and poll stalls.
3. **Agent notifications are passive and incomplete.** Today `watches` writes
   pull-only rows into `messages`; `reportEvidence` (invoked by GitHub
   `check_run`, `check_suite`, and `pull_request_review` webhooks) never
   notifies watchers; `unblockDependents` leaves explicit `status='blocked'`
   tasks closed to dispatch; scoped node workers (`src/node-worker.ts`) cannot
   call `watch_task` or `inbox`; and neither exited workers nor live
   interactive agents are actively woken when a previous blocker resolves.

## Decision

UnderWright will expose **three composable extensibility primitives** plus a
**two-lifecycle active notification model**, preserving ADR-0001 and ADR-0011
throughout.

### 1. Node-side `pre_exec` and `post_exec` hooks (#327)

- Locally approved hook commands live exclusively in the node's
  `ExecutorConfig` (never controllable from `node_spec`), spawned with
  `shell: false`, sanitized environment plus scoped `UNDERWRIGHT_*` worker
  vars, a strict timeout (default 10s), and explicit `on_error` policy
  (`fail_open` default, `fail_closed` for lock guards).
- **`pre_exec`** runs after `prepareLaunchDir` and before `runPlan`, receiving
  JSON on stdin and returning JSON on stdout:
  `{ decision?: "allow" | "skip" | "block", reason?, prompt_append?, env?, metadata? }`.
  Nodes use this to check/acquire local locks (e.g., PartyLine `claim-issue` +
  `src:` refs), inject fresh local context into the prompt, or emit start events
  using local credentials.
- **`post_exec`** runs after `runPlan` exits and before `finishNodeJob`,
  receiving execution outcome + `UW-RESULT` metadata and returning optional
  `metadata` merged (redacted) into `finishNodeJob`.

### 2. Control-plane durable event outbox and pull-cursor API (#326)

- Every canonical Store mutation (`task.*`, `job.*`, `evidence.reported`,
  `artifact.posted`, `wait.resolved`) appends an `outbox_events` row in the
  **same SQLite/Postgres transaction** as the state change.
- Outbox events are delivered asynchronously via two modes (never inside a DB
  transaction):
  1. **Signed outbound HTTP webhooks** configured in `underwright.policy.json`
     with `X-Underwright-Signature-256` and `X-Underwright-Event-Id`, retrying
     with bounded backoff via the sweeper loop (subsuming `human_notify`).
  2. **Authenticated pull-cursor API (`GET /events?after=<seq>&types=...`)** so
     customer-network bridges (such as a PartyLine bridge) can tail events
     outbound and push to internal systems using local OAuth — zero customer
     credentials on the control plane.
- Complements the inbound event ingestion surface specified in #305
  (`underwright emit` + HTTP ingest with `idempotency_key`).

### 3. Namespaced `external_context` store (#328)

- A domain-neutral `external_context(namespace, entity_type, entity_id,
  payload_json, summary, source, updated_at, expires_at)` table lets external
  sync bridges (PartyLine sprint ledger/VQ/claims, Jira, Linear, Datadog) push
  structured metadata into UnderWright without adding tool-specific tables to
  `src/schema.ts`.
- Read paths (`get_task`, `board`, `dashboard`, `node-dispatch.ts` policy
  rules, and `evaluateDoD`) query `external_context` locally with zero network
  I/O on the hot path.

### 4. Active agent notifications and blocker-resolution wakeups (#324, #325)

Because the fleet has two distinct agent lifecycles, blocker-resolution
notifications use one subscription model (`task_waits`, extending `watches`)
with lifecycle-appropriate delivery:

- **Auto-subscription (#325):** Blocking on `claim_task` (`unfinished_blockers`),
  posting `post_artifact(kind="blocked")`, recording `record_progress(status="blocked")`,
  or calling `submit_job` with a `task_id` automatically registers a typed wait
  (`task_done`, `all_blockers`, `ci_check`, `pr_review`, `job_done`, or
  `external_context`) carrying `wake_mode` (`redispatch` | `partyline` | `inbox`),
  `blocker_artifact_id`, and optional `resume_ref`.
- **Complete store triggers (#324):**
  - `reportEvidence` notifies watchers for `ci_check`, `review`, and `deploy`
    so GitHub CI build and PR review webhooks reach waiting agents.
  - `unblockDependents` honors `watch.unblock` (`dep_satisfied: true -> reopen`)
    to transition explicitly `status='blocked'` tasks back to `'open'`, also
    fires when `updateTask` clears `blocked_by` and when `finishNodeJob` moves a
    review subject to `in_review`, and auto-posts a structured `"Blocker
    resolved"` note artifact citing the blocker, closing evidence/PR, and prior
    `blocked` artifact.
- **Delivery by lifecycle:**
  - **`redispatch` (ephemeral node workers):** An exited worker cannot be
    pinged. Reopening the task makes it immediately dispatchable, and
    `buildLaunchSpec` injects the `"Blocker resolved"` artifact into
    `promptExtra` (preserving branch `uw/<task_id>` or Omnigent `resume_ref`).
  - **`partyline` (live interactive agents):** The customer-side PartyLine
    bridge tails `wait.resolved` / `task.unblocked` / `evidence.reported` from
    `GET /events?after=` and posts a directed PartyLine message (`recipient`,
    `issue_ref`, resolution digest), reusing PartyLine's existing cross-harness
    wake layer (`partyline-channel`, `partyline watch`, `check_unread.py`).
  - **`inbox` (standalone fallback):** Writes to UnderWright `messages`.

### 5. System-of-truth boundaries (anti-split-brain)

| Concern | Authoritative System | Integration Role |
|---|---|---|
| Issue existence, scope, labels, closure | **GitHub** | Mirrored by both |
| Sprint ledger (`1a`–`2b`, `committed/spillover/touched`), VQ, cross-fleet locks, live wake bus | **PartyLine** | Synced into UnderWright `external_context`; UnderWright emits `sprint_events` with `idempotency_key: "uw:<event_id>"` |
| Autonomous dispatch, dependency graph, DoD/rubric gates, review loops | **UnderWright** | Publishes canonical lifecycle events via outbox |

## Rejected Alternatives

- **Synchronous `pre_*` / `post_*` shell hooks on every `IStore` method:**
  Violates ADR-0011 (control-plane command execution & credential storage) and
  creates SQLite/Postgres transaction lock contention.
- **Tool-specific schema tables (e.g. `partyline_sprints`) in `src/schema.ts`:**
  Couples UnderWright's core schema to one integration and duplicates upstream
  state.
- **Duplicating per-harness wake hooks inside UnderWright:** PartyLine already
  maintains wake shims for Claude Code, Codex, Antigravity, Cursor, Cline,
  Kimi, Grok, Devin, and Qwen; routing interactive wakeups through the outbox
  bridge avoids maintaining two parallel hook ecosystems.

## Consequences

- **ADR-0001 and ADR-0011 remain intact:** No session state on the HTTP MCP
  server, no customer OAuth credentials on the control plane, and no
  control-plane-supplied executables on worker nodes.
- **Incremental delivery:** Tracked as five independent slices — #324 (store
  notification/unblock fixes + resume context), #325 (typed waits +
  auto-subscribe), #326 (durable outbox + cursor API + webhooks), #327 (node
  `pre_exec`/`post_exec` hooks), and #328 (`external_context` + PartyLine
  bridge).
