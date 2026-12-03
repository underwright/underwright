# underwright

**Control plane for agentic software development.** Agents that underwrite their work.

Underwright is an [MCP](https://modelcontextprotocol.io) server — a control
plane that makes *any* coding agents (Claude Code, Copilot, Codex, Devin, or
your own) follow a real SDLC: shared tasks instead of scattered prompts,
claims instead of collisions, evidence instead of "looks done to me." It is
not another coding agent; it's the coordination layer above them.

[Docs](https://underwright.github.io/underwright/) ·
[npm](https://www.npmjs.com/package/underwright) ·
[Docker](https://github.com/underwright/underwright/pkgs/container/underwright)

## The problem it solves

Run two agents on the same repo and they duplicate work, write competing
utilities, and grade their own homework. Underwright gives them a shared
control plane:

- **Work registry** — tasks with ownership (file globs/symbols), acceptance
  criteria, and a spec reference
- **Claim/lease semantics** — one agent claims a task atomically; others are
  told who's holding it and until when. Stale claims are reclaimable.
- **Helper index** — agents publish reusable utilities/patterns; `search_context`
  is the required pre-flight check before writing new shared code
- **Code index** — a tree-sitter symbol index (`index_code`) backs
  `search_symbols`, `find_references`, and a deliberately conservative
  `blast_radius` for change-impact checks
- **Artifact communication** — specs, designs, handoffs posted to tasks. Agents
  coordinate through durable artifacts, not chat
- **Evidence gate** — a task cannot be marked done until every declared
  acceptance criterion has attached evidence (test run, CI check, review)
- **Async jobs** — `submit_job` queues tests/builds/deploys; agents de-register
  and do other work instead of burning inference on polling
- **Audit log** — every mutation is an event. The compliance trail is free.

## Quick start

npm publish is currently blocked
([#212](https://github.com/underwright/underwright/issues/212)), so install
from a source tarball until the release workflow is fixed:

```bash
git clone https://github.com/underwright/underwright.git
cd underwright
npm ci && npm pack            # prepack builds dist/ and stamps the build
npm i -g underwright-0.1.2.tgz
```

`npm i -g underwright` and `npx -y underwright` will work once the package is
published.

Point any MCP-capable agent at the server:

```json
{
  "mcpServers": {
    "underwright": {
      "command": "underwright",
      "args": ["serve"],
      "env": { "UNDERWRIGHT_DB": "/path/to/workspace/underwright.db" }
    }
  }
}
```

Scaffold a new workspace in one command:

```bash
underwright init                              # AGENTS.md, .mcp.json, policy, .gitignore + triage task
underwright init --remote http://host:8741    # http .mcp.json variant (Bearer ${UNDERWRIGHT_TOKEN})
underwright init --force                      # regenerate files that already exist
```

`init` skips existing files unless `--force` is passed and is safe to rerun —
it never duplicates the triage task or repeated ignore entries. The `http`
variant expects `UNDERWRIGHT_TOKEN` on the server and every agent host; start
the server with `UNDERWRIGHT_TOKEN=<token> underwright serve --http <host:port>`.

Or build from a local checkout:

```bash
npm install
npm run build
```

Or run the CLI directly:

```bash
underwright init               # scaffold a workspace (AGENTS.md, .mcp.json, policy, triage task)
underwright serve              # MCP server over stdio (local agent)
underwright serve --http H:P   # shared MCP over HTTP (/mcp) — multi-machine
underwright run                # execute queued jobs locally
underwright board              # print the task board
underwright digest --since 24h # standup summary of board delta [--to AGENT] [--text]
underwright digest --intake --repo o/n   # intake lanes: unsynced / untriaged / fossilized
underwright create --template feature --title "Add search"   # create a task from a template
underwright templates          # list builtin + policy-defined templates
underwright speckit import --path .specify --task TASK_ID    # import Spec Kit docs & link ac_ids
underwright github sync --repo o/n   # sync GitHub issues ⇄ tasks
```

For shared HTTP use, set `UNDERWRIGHT_TOKEN` — `/mcp` then requires
`Authorization: Bearer <token>` (`/health` stays open).

Every `serve --http` instance also serves an interactive HTML board at `/board`
(or `/`): tasks, claims and leases, blocked escalations, active resource locks,
enrolled nodes, provider/quota state, open jobs, and recent events —
auto-refreshing (default 15s, `?refresh=<seconds>` to change). It is a small
ops console, not just observability: the board page creates tasks, task pages
claim/release and post artifacts or evidence, and `/chat` + `/inbox/<agent>`
expose the agent mailbox. Mutations ride the same `Store` methods and audit
log as `/mcp`. With `UNDERWRIGHT_TOKEN` set, pass it via `Authorization:
Bearer`, `?token=`, or the `/login` session cookie; when the host platform
authenticates the user (Databricks Apps), that principal is the actor and
form-supplied identities cannot override it.

`serve --http` also exposes `POST /github/webhook`. Set
`UNDERWRIGHT_GITHUB_WEBHOOK_SECRET` and point a repository webhook at that
path so check runs, issue edits, and pull-request reviews update tasks and
evidence without polling. Setup steps are in [docs/webhook.md](docs/webhook.md).
The webhook authenticates with HMAC. The bearer token stays on `/mcp`.

Repos without webhooks can still be imported on a schedule. Add a `github_sync`
block to `underwright.policy.json` and the `serve` process runs the same
idempotent issue sync at startup and every interval, with no manual command:

```json
"github_sync": {
  "enabled": true,
  "interval_minutes": 15,
  "repos": ["owner/name"]
}
```

Each run writes `sync_completed` or `sync_failed` to the audit log (and emits a
`github_sync` telemetry event), so a repo that stops syncing is visible.
Manual `underwright github sync --repo o/n` is unchanged.

Recurring activities run from inside the HTTP `serve` process, not external
timers. Declare them in the policy `schedule` list. Each entry has a unique
`name`, exactly one cadence, and an `action`. The cadence is either `cron`
(five fields, UTC) or `interval` (seconds, or `"90s"`, `"10m"`, `"2h"`, `"1d"`,
minimum 60s):

```json
"schedule": [
  { "name": "daily-digest", "cron": "0 9 * * 1-5", "action": { "type": "digest", "to": "human", "since": "24h" } },
  { "name": "build-check", "interval": "1h", "action": { "type": "job", "job": { "type": "build", "command": "npm run build" } } },
  { "name": "groom", "interval": "6h", "action": { "type": "groom", "to": "triage" } },
  { "name": "nodes", "interval": "15m", "action": { "type": "node_health", "to": "human" } }
]
```

These are the action types:

- `digest` sends the board digest to a mailbox.
- `job` submits a queue job.
- `node_task` submits a node job, deduplicated per slot.
- `groom` reports open, unclaimed tasks that lack `ac_ids` or an estimate. A
  registered `groom` hook can replace it.
- `node_health` reports approved nodes that are not healthy.
- `hook` runs a named hook passed to `serveHttp` as `deps.scheduleHooks`.

`loadPolicy` validates the schedule and fails with every problem listed, for
example `schedule[2] "nightly": hour field "25": values must be within 0-23`.
Before an action runs, serve claims its slot in the `schedule_firings` table:
an epoch-aligned interval window, or a cron minute. The `(name, slot)` key is
unique, so restarts, overlapping ticks, and several servers sharing a database
cannot fire a slot twice. Each firing writes `schedule/<name>` audit events
`fired`, then `completed` or `failed`. Failed slots are not retried, and missed
slots are not caught up after an outage.

Tasks can declare `blocked_by: [task_ids]` in `create_task` or `update_task`.
Updating this field replaces the dependency list; `[]` clears it, while omitting
it preserves existing edges. Task reads, lists, and the board expose `blocked_by`,
reverse `blocks`, and `unfinished_blockers`. Open tasks with unfinished blockers
appear as `blocked`, and cannot be claimed until every blocker is `done`, even
without a DoR policy. Missing blockers, self-dependencies, and cycles are rejected.
Each blocker completion records a progress event and notifies dependent task
watchers. When the last blocker finishes, the dependent becomes open and an `unblocked`
audit event and watcher notification are recorded. Edges remain for traceability;
reopening a blocker blocks its open dependents again. Manually blocked tasks
keep their status until explicitly changed.

Both server modes sweep expired task claims on startup and every 60 seconds.
Each expiration removes the claim, reopens the task if it is still `claimed`,
records a `lease_expired` audit event with the former holder and expiry, and
notifies task watchers. Active or renewed leases are left alone, and task states
such as `in_review`, `blocked`, and `done` are preserved. Sweeps are transactional
and safe to run from multiple server processes; failed sweeps are logged to
stderr and retried on the next interval.

How to point Claude Code, Cursor, Cline, OpenCode, Codex, Kimi, Grok,
Command Code, and agy at one shared server — and how not to open a private
database by mistake — is in [docs/multi-harness.md](docs/multi-harness.md).

Docker (ghcr.io/underwright/underwright, published on tags):

```bash
docker run -v $(pwd)/.uw:/data -p 8741:8741 \
  -e UNDERWRIGHT_TOKEN=$TOKEN ghcr.io/underwright/underwright
```

Releases are published to npm with provenance on `v*` tags (`.github/workflows/release.yml`;
publishing is currently blocked by
[#212](https://github.com/underwright/underwright/issues/212) — install from a
tarball per the Quick start until it lands):

```bash
npm version patch   # or minor / major — runs tests, rebuilds dist/, tags vX.Y.Z
git push origin main --follow-tags
```

## Node daemon fleet

Beyond the `uw-runner` job runner, hosts can run a **node daemon**
(`underwright node run`) that turns a machine into a managed executor:

- **Enrollment** — `underwright node enroll --url <control-plane> --name <n>`
  prints a code on the device; an administrator approves it with an explicit
  policy (`allowed_task_types`, `workspace_ids`, `repository_ids`). The issued
  node credential is scoped to the `/nodes/v1` surface only — it is rejected
  on `/mcp` and the dashboard — expires after 30 days, and lives outside the
  repo at `~/.local/state/underwright/node/credential.json`. Revocation
  invalidates every credential and session at once.
- **Sessions and heartbeat** — the daemon holds a one-hour session, renews
  it in place when it expires, and heartbeats every ~15s with its session id,
  capabilities version, and active job ids.
- **Capabilities inventory** — each tick the daemon attests its platform,
  harness seats (`installed` / `auth_status` / `quota` / last smoke result),
  `daemon_version` + `build_time`, `max_concurrency`, and live
  `current_slots`. The board's Nodes and Providers panels render it; dispatch
  only routes to what the node has proven.
- **Concurrent execution (gh-91)** — `concurrency` in the node config sets
  worker slots (clamped to 8); each slot polls with its own lease and journal,
  and a crashed job takes down only its own slot.
- **Executor config** — a local `node-executors.json` allowlists workspaces,
  repositories, harnesses, installers, scripts, per-job `timeoutMs`, and
  `pre_exec`/`post_exec` hooks. Administrators can push a config remotely
  (`configure-node`) only when the node policy opts in.

Agent launches get a task-scoped worker token and `/worker/mcp` URL — the
worker surface exposes only that task's tools, rechecked against the durable
lease on every call. Setup, smoke attestation, hooks, and the operator
runbook: [docs/node-daemon.md](docs/node-daemon.md) and
[docs/node-executors.md](docs/node-executors.md).

## Dispatch and routing

When a node polls with a free slot and no queued job, the control plane can
**form a job at poll time** (pull-through dispatch): eligible board tasks are
matched against that node's live capabilities, attested harnesses, policy
workspaces, and per-harness quota. Configure it under `dispatch` in
`underwright.policy.json`.

- **Scoring** — eligible tasks rank by `-priority·priority_weight +
  direct_dependents + transitive_dependents·w + age_per_day·days +
  review_boost`, so unblocking work and aging tasks dispatch first.
- **Review-first ordering** — `review` tasks outrank new work by default
  (`review_first: true`), and `review_wip_limit` adds backpressure: above
  that many `in_review` tasks only reviews dispatch, so implementers wait
  for validators instead of piling up unverified work.
- **Model routing** — `model_routing` rules map task type/estimate/ac-count/
  paths to a model tier (`S`/docs → light, architecture or core paths →
  heavy), and the resolved model/flag ships on launches to daemons attesting
  `launch-model-flag`.
- **Quota and fallback** — harnesses attested `exhausted` or `rate_limited`
  are skipped until their reset; `free_fallback` harnesses are promoted first
  so free capacity drains before other paid providers.
- **Dependency edges** — `blocked_by` relations (documented above) keep a
  task undispatchable until every blocker completes.

Separately, the `dispatcher` policy assigns tasks to registered agents by
mailbox (`your next task: <id>`), capped by `max_tasks_per_agent`; an
`idle_minutes` sweep reassigns assignments that sit unclaimed.

## Usage and quota telemetry

Finished agent jobs carry harness-reported usage — token counts, cost,
backend, model — normalized into `result_metadata.usage` regardless of the
harness's output shape. `task_usage` rolls it up per task, and `get_task`
returns the same totals, so cost per delivered task is queryable. Dispatch
additionally gates on attested per-harness quota state (above).

*Not yet shipped:* per-window usage sampling on the node heartbeat
(`usage_samples` history) and pace-aware ordering that prefers the harness
furthest behind its burn curve — implemented on PR
[#177](https://github.com/underwright/underwright/pull/177), open at the time
of writing.

## Build identity

Builds stamp an immutable `build_time` into `dist/build-info.json`
(`scripts/stamp-build.mjs`, run by `npm run build`). `underwright version`
(or `--version`, `--version --json`) reports `0.1.2 (built <timestamp>)` —
the same `version`/`build_time` pair every node daemon attests in its
capabilities inventory, so the board shows which build each host runs.

## Tool surface

| Tool | Purpose |
|---|---|
| `board` | Task board: statuses, claim holders, job counts |
| `digest` | Summarize board delta since a timestamp (`--since`, optional `to_agent` mailbox delivery) |
| `intake_digest` | Intake lanes: untriaged + fossilized tasks (and unsynced issues via CLI) |
| `create_task` / `update_task` / `list_tasks` / `get_task` | Task lifecycle and triage (type, estimate, ac_ids) |
| `list_templates` | Builtin + policy-defined task templates (AC scaffold, DoR checklist) |
| `claim_task` / `release_task` / `renew_lease` | Atomic claims with expiring leases |
| `claim_resources` / `release_resources` / `check_locks` | File/folder/entity locks against duplicate work |
| `send_message` / `inbox` / `watch_task` | Agent mailbox and task-change subscriptions |
| `post_artifact` | Specs, designs, handoffs, reviews, and blocked escalations — durable, searchable |
| `record_progress` | Progress-ledger entries at each task transition |
| `import_speckit` | Import Spec Kit `constitution.md`/`spec.md`/`plan.md`/`tasks.md` as spec artifacts and link `ac_ids` |
| `search_context` | FTS over helpers + artifacts — call before writing shared code |
| `register_helper` | Publish a reusable util/pattern/config |
| `index_code` / `search_symbols` / `find_references` / `blast_radius` | Tree-sitter code index: symbol lookup, references, conservative blast radius |
| `report_evidence` | Attach test/CI/review proof citing acceptance criteria |
| `complete_task` | Refuses unless every AC has cited evidence |
| `submit_job` / `next_job` / `renew_job` / `finish_job` / `job_status` | Async job queue with leased, heartbeated execution — wait on processes, not inference |
| `task_usage` | Summed token/cost usage across a task's finished jobs |
| `list_nodes` / `list_node_enrollments` / `approve_node_enrollment` / `reject_node_enrollment` / `revoke_node` / `set_node_policy` | Node fleet administration (administrator only) |
| `submit_node_task` | Queue a node-targeted job; routed to the best eligible node when untargeted |
| `github_sync` / `github_sync_prs` | Issue/PR sync over HTTP for stores a CLI can't reach |
| `audit_log` | Who did what, when |

## Task templates

Requirements-gathering should be structured, not a blank text box. A task
created from a template carries the shape agents need: an acceptance-criteria
scaffold, a task type, and a Definition-of-Ready checklist.

Builtins ship for `feature`, `bug`, `architecture`, and `tdd`. `create_task`
takes a `template` id; explicit `ac_ids` or `type` still win:

```bash
underwright create --template feature --title "Add search"      # or --ac a,b --type TYPE
```

Add or override templates from the policy file (`underwright.policy.json`) —
they are resolved by id alongside the builtins:

```json
{
  "templates": [
    { "id": "spike", "type": "feature", "ac_ids": ["spike-goal"],
      "description": "## Spike", "dor_checklist": ["Timebox set"] }
  ]
}
```

The template body lands in the task description with a `## Definition of Ready`
checklist for the triager to complete before the task is claimable.

## Design principles

- **Tools over inference.** Every "smart" behavior is a deterministic check:
  lease expiry, evidence gates, ownership scopes. Model judgment is for
  ambiguity only.
- **Independent verification.** The evidence record is separate from the
  worker's claims; completion is enforced structurally.
- **Artifacts, not chat.** Coordination state lives in the store, where every
  agent — and every human reviewer — can inspect it.
- **Local-first.** One SQLite file per workspace is the default; no service
  required. `DATABASE_URL` switches the same `IStore` surface to PostgreSQL
  (see [Storage](#storage)). A hosted, multi-repo control plane is the
  roadmap, not the prerequisite.

## Storage

`openStore()` picks the backend from the environment: `DATABASE_URL` set →
`PgStore` (PostgreSQL, [`postgres`](https://github.com/porsager/postgres)
driver); otherwise `SqliteStore` at `UNDERWRIGHT_DB` (default
`./underwright.db`, better-sqlite3). Both backends implement the same
`IStore` contract; all mutations go through store methods that write the
audit log. `scripts/sqlite-to-pg.mjs` is an idempotent one-shot migration
from SQLite to Postgres (`--dry-run`, `--events-since`).

| Engine | Status | Reality |
|---|---|---|
| SQLite (better-sqlite3) | **Supported — default** | Every test and the contract suite exercise it; single-writer, single-host |
| PostgreSQL via `PgStore` | **Shipped; production use** | Used against Databricks Lakebase in production, incl. the `UW_PG_TOKEN_CMD` credential bridge that mints OAuth tokens per connection (merged in #259). The PG contract tests run when `UNDERWRIGHT_TEST_DATABASE_URL` points at a dedicated test database; a standing CI matrix is tracked in gh-28 |
| Other engines / `Dialect` seam | **In progress — not shipped** | Multi-database portability behind a `Dialect` interface is ADR-0014 / gh-200 (+ gh-206); the ADR and full matrix live on the `uw/gh-200` branch until it merges |

The full engine-by-engine matrix, with "supported" vs "expected" labels and
known SQL divergences, is in [docs/database-support.md](docs/database-support.md).

## Status

Early development (`v0.1.2`). Shipped: the GitHub adapter (issue/PR sync,
webhook, evidence gating), Spec Kit import, the tree-sitter code index, the
node daemon fleet, and the PostgreSQL backend. Roadmap: multi-repo board
federation (gh-22), the ADR-0014 dialect seam and wider engine matrix
(gh-200/206), GitLab/ADO trackers, hosted multi-repo coordination.

## Validation

Run `npm run build` and `npm test`, then `npm run test:contract` to test the
compiled CLI over HTTP. The contract matrix boots a scratch server in both
unauthenticated and bearer-authenticated modes, initializes MCP clients, and
exercises every advertised tool, shared state, and rejection paths. It uses
temporary SQLite databases (ignoring `DATABASE_URL` and the workspace policy),
then stops its servers and removes the temporary files. CI runs all three commands.

### Remote fleet runner

Start the shared control plane with `underwright serve --http 0.0.0.0:8741` and
run a supervisor from each host's workspace directory:

```sh
UNDERWRIGHT_URL=https://control.example/mcp \
UNDERWRIGHT_TOKEN=your-token \
uw-runner --host minipc --agent-id codex-2@minipc
```

`uw-runner` polls the MCP endpoint, runs one job at a time in its current working
directory, and reconnects after transport failures. Use `--poll-ms 2000` to set
the idle interval and `--once` to process at most one job. `SIGINT`/`SIGTERM`
stops the active process group and reports failure. Execution times out after
ten minutes. Stdout and stderr stream locally and are uploaded in heartbeat
snapshots; the final 64,000 characters are retained by `finish_job`.

Agent jobs (`type: "agent"`) may set `backend: "omnigent"` to launch through
Omnigent (`omni run --harness H -p PROMPT`, plus `--server` for a remote
control plane) instead of the raw harness CLI; the runner falls back to the
raw CLI when `omni` or the harness is unavailable. Preferences are pinned in
`underwright.policy.json` under `harness_matrix`. See
[docs/multi-harness.md](docs/multi-harness.md#omnigent-backend-uw-runner) for
the coverage table and the session-link captured into job results.

`submit_job` accepts optional `host` and `target_agent_id` affinity; both must
match when supplied. `agent_id` remains the submitter identity. Unpinned jobs
can run on any idle runner. `next_job` atomically claims a 60-second lease
(configurable `ttl_seconds`), returning `runner_id`, `lease_token`, and
`lease_expires`. `renew_job` and `finish_job` require that runner identity and
attempt token. Expired jobs can be reclaimed; stale attempts cannot finish or
renew them. Supervisors renew during execution and terminate their process
group if they lose ownership. Leases provide at-least-once execution after
host failure, so deploy commands should tolerate retries.

Agent jobs pass a prompt directly to a harness CLI without shell expansion:

```json
{
  "agent_id": "dispatcher@control",
  "task_id": "gh-34",
  "type": "agent",
  "host": "minipc",
  "target_agent_id": "codex-2@minipc",
  "agent": {
    "executable": "codex",
    "args": ["exec", "{{prompt}}"],
    "prompt": "You are {{agent_id}} on {{host}}. Task {{task_id}} is checked out for you on branch uw/{{task_id}} in an isolated git worktree — work there, commit early and often to that branch. An `underwright` MCP server is preconfigured in this workspace with tools scoped to this task (if your client did not load it, the endpoint is $UNDERWRIGHT_MCP_URL with bearer $UNDERWRIGHT_TOKEN). Flow: get_task for the spec and ac_ids, claim_task {{task_id}}, implement the acceptance criteria, run the repo's build/tests, record_progress at transitions, report_evidence citing commits and test output for every ac_id, then complete_task. If the git remote is reachable, push the branch and open a PR (gh pr create) referencing {{task_id}} and include the URL in your evidence. Before escalating, search_context for helpers and check artifacts and handoffs on the task. If the underwright tools are unavailable or the task is still blocked, post_artifact kind=blocked with what you tried, send_message to the human, and exit — do not idle and do not touch other tasks. End your output with one line: UW-RESULT branch=<branch> head=<sha> pr=<url|none> tests=<summary>. Job: {{job_id}}."
  }
}
```

For other installed harnesses, use `"executable": "grok", "args": ["--single"]`
or `"executable": "agy", "args": ["--print"]`. The expanded prompt is appended
as one argument when `{{prompt}}` is absent. Only `{{task_id}}`, `{{agent_id}}`,
`{{host}}`, and `{{job_id}}` inside the prompt are expanded. The launched harness
is responsible for claiming its task; a job lease does not claim that task.
After `complete_task`, read inbox. A message `your next task: <id>` is the
next assignment. Work the board until idle.

For autostart on reboot, `underwright service install runner --url URL --host NAME
--agent-id ID` writes and enables a systemd user unit (and enables lingering so
it starts before login). `underwright service install` does the same for the
control plane server, `service install node` for the node daemon, and
`service install run` for a local job runner. Add `--system` for
`/etc/systemd/system`, `--no-start` to enable without starting, and see
`service status|uninstall|print`. On non-Linux hosts, supervise the process with
an equivalent init — or hand-edit a unit (set the workspace, executable
path, and URL for your installation; put `UNDERWRIGHT_TOKEN` in the environment
file):

```ini
[Unit]
Description=Underwright fleet runner
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/home/alan/code/uw-fleet-runner
Environment=UNDERWRIGHT_URL=https://control.example/mcp
EnvironmentFile=/home/alan/.config/underwright/runner.env
ExecStart=/usr/bin/node /home/alan/code/uw-fleet-runner/dist/uw-runner.js --host minipc --agent-id codex-2@minipc
Restart=always
RestartSec=5
TimeoutStopSec=15

[Install]
WantedBy=default.target
```

Runners execute commands with the host user's permissions. Use the existing
bearer-token HTTP authentication and TLS setup when connecting across hosts.

### Cross-machine digest & human webhook notifications

Summarize board activity since a timestamp (ISO8601 or relative shorthand like `24h`, `30m`, `7d`) from the CLI or the `digest` MCP tool, and optionally deliver the standup summary into an agent's mailbox:

```bash
underwright digest --since 24h --to lead@laptop --text
```

### Intake digest

The standup digest covers execution. `underwright digest --intake` (or the
`intake_digest` MCP tool) covers intake: work that piles up where dispatch
never looks. It reports three lanes, each with counts and ids:

| Lane | Definition |
|------|------------|
| **unsynced** | An open GitHub issue in `--repo` with no task. A task matches by `gh-<n>` id, by `spec_ref` equal to the issue URL, or by a `uw:<task-id>` marker in the issue body. Only the CLI checks this lane, because it needs `gh`. |
| **untriaged** | `status='open'` with no `estimate` or with `ac_ids='[]'`. These are the tasks the dispatcher's `estimate<>'' AND ac_ids<>'[]'` candidate filter skips. |
| **fossilized** | `status IN ('claimed','in_review','blocked')`, no rows in `evidence`, no claim with an unexpired lease, and `updated_at` older than `--stale-hours` (default 24). |

The command is read-only. Add `--text` for a one-screen summary that a
watch cadence can post.

```bash
underwright digest --intake --repo underwright/underwright --stale-hours 24 --text
```

To push real-time notifications to Slack, Discord, or any generic webhook when tasks are completed or expired claims are reclaimed, configure `human_notify` (or `human-notify` / `notifications`) in `underwright.policy.json`:

```json
{
  "human_notify": {
    "enabled": true,
    "webhook_url": "https://hooks.slack.com/services/T000/B000/X000",
    "events": ["task_completed", "claim_reclaimed"]
  }
}
```

Each POST sends JSON containing `text` (Slack), `content` (Discord), and structured fields (`event`, `task_id`, `title`, `agent_id`, `timestamp`).

### Fleet starvation alerting

The server runs a starvation monitor (default every 10 minutes). If work is waiting (open or blocked tasks) and no job finished `done` within `window_hours`, it raises a critical alert. The alert lists the reasons: `no-eligible` (all demand is blocked), `no-capable-node` (no approved node is polling), `all-failing` (jobs finished but all failed), or `stalled` (none of the other reasons apply). The alert goes out-of-band to `starvation.webhook_url`, or to the `human_notify` webhook if that is unset. It also goes in-band to the `notify_agent` inbox. The monitor sends at most one alert per `cooldown_hours` and posts a `fleet_recovered` notice once jobs complete again. Alert state is stored in the events table, so it survives restarts. The monitor runs on the shared HTTP control plane (`serve --http`), not on per-agent stdio servers.

`heartbeat_url` is a dead-man switch. Every check sends a GET to it, for example a healthchecks.io ping URL. If the control-plane host dies, the pings stop and the external service raises the alarm.

```json
{
  "starvation": {
    "enabled": true,
    "window_hours": 6,
    "cooldown_hours": 6,
    "check_minutes": 10,
    "webhook_url": "https://ntfy.sh/my-fleet-alerts",
    "heartbeat_url": "https://hc-ping.com/<uuid>",
    "notify_agent": "human"
  }
}
```

Remote machine setup and typed execution policy: [node executors](docs/node-executors.md).
