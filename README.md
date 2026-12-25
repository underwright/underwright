# underwright

**The programmatic SDLC enabler for coding agents.** Agents that underwrite their work.

Underwright is an [MCP](https://modelcontextprotocol.io) server — a control
plane that makes the software development lifecycle programmatic. Policies,
readiness and acceptance criteria, evidence requirements, authorization rules,
and state transitions become executable decisions rather than conventions
buried in prompts or process documents.

It coordinates *any* coding agents (Claude Code, Copilot, Codex, Devin, Muse,
or your own) and is evolving toward the same gates for human-, script-, and
agent-produced changes across software, data, ML, generative-AI, and agentic
workloads. Intake, decomposition, claims, work, review, validation, and
completion become API calls with durable state: shared tasks instead of
scattered prompts, claims instead of collisions, evidence instead of "looks
done to me." It is not another coding agent; it is the lifecycle authority
above the tools that perform the work.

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
- **Artifact communication** — specs, designs, handoffs posted to tasks. Agents
  coordinate through durable artifacts, not chat
- **Evidence gate** — a task cannot be marked done until every declared
  acceptance criterion has attached evidence (test run, CI check, review)
- **Async jobs** — `submit_job` queues tests/builds/deploys; agents de-register
  and do other work instead of burning inference on polling
- **Audit log** — every mutation is an event. The compliance trail is free.

## Where Underwright fits

Programmatic SDLC (PSDLC) is often confused with using AI to write software.
They answer different questions:

| Approach | Primary question | Relationship to Underwright |
|---|---|---|
| AI-assisted SDLC / AI-DLC | How does AI help people perform development work? | Complementary. PSDLC governs the resulting work regardless of who or what produced it. |
| AI lifecycle (AI LC) | How is an AI system itself developed, deployed, and monitored? | Underwright can encode readiness, evaluation, promotion, and operational controls for AI artifacts. |
| Coding agents and harnesses | How is work executed? | They are replaceable executors. Underwright coordinates them and gates their output; it is not an agent runtime. |
| Software factories | How is repeatable delivery automated end to end? | A factory may implement PSDLC, but automation alone does not prove an authorized transition occurred. |
| CI/CD, policy-as-code, and workflow engines | How are checks and pipelines run? | Reused as evaluators and enforcement points. If they already enforce the required contract, Underwright may not be needed. |
| Metewright | Which agent seats and harnesses have quota available? | A separate capacity service. Capacity never implies work is ready or accepted. |
| **Underwright** | **May this work advance, under what evidence and authority?** | **The lifecycle registry and gate authority above executors and their tools.** |

That distinction also separates **Ready** from **Dispatchable**: a task can
satisfy its Definition of Ready while waiting for capacity, and an available
agent must never make unready work dispatchable.

## Quick start

Install globally or run directly with `npx`:

```bash
npm i -g underwright
```

Point any MCP-capable agent at the server:

```json
{
  "mcpServers": {
    "underwright": {
      "command": "npx",
      "args": ["-y", "underwright", "serve"],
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

Every `serve --http` instance also serves a read-only HTML board at `/board`
(or `/`): tasks, claims, leases, active resource locks, open jobs, and recent
events, auto-refreshing every few seconds. It is observability only — all
mutations stay on `/mcp`. With `UNDERWRIGHT_TOKEN` set, pass the token via
`Authorization: Bearer` or `?token=`.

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
  "repos": ["owner/name"],
  "issue_close": {
    "covasant/Aura": { "mode": "label_only", "label": "pending-deploy", "base": "develop" }
  }
}
```

Issue closing is delivery-gated, not task-state-gated. The default
`on_merged_fix` mode closes only when a fixing PR is merged and its merge
commit is reachable from the base branch (the repository default branch when
`base` is omitted). `label_only` never closes; on that same proof it adds the
configured label and posts one idempotent signed evidence comment. `never`
performs no close, label, or comment write. Open, missing, closed-unmerged,
wrong-base, or unreachable PRs produce audit-logged `close_refused` reasons
instead.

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
- `hook` runs a named hook: one passed to `serveHttp` as `deps.scheduleHooks`, or
  the built-in `velocity-digest`.

The `velocity-digest` hook posts a `note` artifact with points closed per week,
trend, cycle time, estimation coverage, and cost per point. Agent closures and
sync closures are reported as separate lanes. `task_id` names the task that
receives the artifact; without it the artifact belongs to the board only.
`weeks` sets how many full weeks to show (default 8):

```json
{ "name": "velocity-digest", "cron": "0 9 * * 1", "action": { "type": "hook", "hook": "velocity-digest", "task_id": "gh-624" } }
```

`node scripts/velocity-report.mjs --db-url <url>` (or `--db <sqlite file>`)
prints the same digest on demand for any board database.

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

Releases are published to npm with provenance on `v*` tags (`.github/workflows/release.yml`):

```bash
npm version patch   # or minor / major — runs tests, rebuilds dist/, tags vX.Y.Z
git push origin main --follow-tags
```

## Tool surface

| Tool | Purpose |
|---|---|
| `board` | Task board: statuses, claim holders, job counts |
| `digest` | Summarize board delta since a timestamp (`--since`, optional `to_agent` mailbox delivery) |
| `create_task` / `list_tasks` / `get_task` | Task lifecycle |
| `list_templates` | Builtin + policy-defined task templates (AC scaffold, DoR checklist) |
| `claim_task` / `release_task` / `renew_lease` | Atomic claims with expiring leases |
| `post_artifact` | Specs, designs, handoffs, reviews, and blocked escalations — durable, searchable |
| `import_speckit` | Import Spec Kit `constitution.md`/`spec.md`/`plan.md`/`tasks.md` as spec artifacts and link `ac_ids` |
| `search_context` | FTS over helpers + artifacts — call before writing shared code |
| `register_helper` | Publish a reusable util/pattern/config (with `content`; duplicate bodies rejected by content hash) |
| `get_helper` / `list_helpers` | Fetch helper source + metadata from the reuse library (see `docs/helper-library.md`) |
| `curate_helper` | Move a helper candidate → curated → deprecated |
| `harvest_helpers` | Propose candidate helpers from a job's changed files (also swept automatically) |
| `report_evidence` | Attach test/CI/review proof citing acceptance criteria |
| `complete_task` | Refuses unless every AC has cited evidence |
| `submit_job` / `job_status` | Async job queue — wait on processes, not inference |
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
- **Local-first.** One SQLite file per workspace; no service required.
  A hosted, multi-repo control plane is the roadmap, not the prerequisite.
- **Fixed kernel, declarative profiles.** Canonical lifecycle semantics,
  authority, evidence validity, and auditability stay in tested code.
  Workload- and platform-specific gates are composed from versioned checks
  behind interfaces; configuration selects controls, it does not redefine
  what acceptance means.
- **Ready is not Dispatchable.** Lifecycle readiness and agent capacity are
  separate decisions with separate evidence.

## Status and trajectory

Early development. Today's shipped core is the work registry, claims/leases,
artifacts, AC-linked evidence, dispatch, GitHub synchronization, delivery
gates, and audit trail described above.

The current trajectory is to make those gates independently verifiable and
extensible without surrendering their semantics: an interface-based gate-check
registry for programmatic DoR/DoD, bounded subprocesses inside canonical
milestones, artifact-bound evidence with change invalidation, workload
evidence profiles, lifecycle conformance fixtures, cost captured at every
stage, and a declarative harness registry. Features described here as
trajectory are roadmap, not shipped claims.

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
    "prompt": "You are {{agent_id}} on {{host}}. Task {{task_id}} is checked out for you on branch uw/{{task_id}} in an isolated git worktree — work there, commit early and often to that branch. An `underwright` MCP server is preconfigured in this workspace with tools scoped to this task (if your client did not load it, every tool is reachable via `underwright call TOOL '{"arg":"v"}'` — UNDERWRIGHT_MCP_URL + UNDERWRIGHT_TOKEN are in env; e.g. `underwright call send_message '{"to":"human","from":"{{agent_id}}","body":"..."}'`). Flow: get_task for the spec and ac_ids, claim_task {{task_id}}, implement the acceptance criteria, run the repo's build/tests, record_progress at transitions, report_evidence citing commits and test output for every ac_id, then complete_task. Do not serialize cluster work in one context: independent parallelizable work — unrelated ac_ids, disjoint file areas — goes to your harness's subagent facility where it has one, and epic-shaped tasks get decomposed via create_task plus blocked_by edges (update_task) so the fleet fans out while you implement the head. If the git remote is reachable, push the branch and open a PR (gh pr create) referencing {{task_id}} and include the URL in your evidence. Every GitHub write you make — PR body, issue comment, review — must end with the trailer `— {{agent_id}} (job {{job_id}})` so work is traceable back to the agent that produced it. Before escalating, search_context for helpers and check artifacts and handoffs on the task. If the underwright tools are unavailable or the task is still blocked, post_artifact kind=blocked with what you tried, send_message to the human, and exit — do not idle and do not touch other tasks. When blocked on another unfinished task, record the edge too — `underwright call update_task '{"task_id":"{{task_id}}","actor":"{{agent_id}}","blocked_by":["<task-id, #issue, or issue/PR url>"]}'` — so it reopens when the blocker finishes instead of being re-dispatched to rediscover the same blocker. The job is not complete until complete_task returns success or a blocked artifact exists — finishing the code and stopping without either leaves the task blocked for human attention. End your output with one line: UW-RESULT branch=<branch> head=<sha> pr=<url|none> tests=<summary>. Job: {{job_id}}."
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
