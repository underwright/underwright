# Multi-harness MCP setup

One board, many harnesses. Underwright's store is a single SQLite file
opened by one server process. Claude Code, Cursor, Cline, OpenCode, Codex,
Kimi Code, Grok, Command Code (`cmdc`), Perplexity (`perplexity-agent`), and agy all talk to that process.
They do not each open the database.

The shared server for this workspace is already running:

| | |
|---|---|
| MCP URL | `http://100.120.201.70:8741/mcp` |
| Health | `http://100.120.201.70:8741/health` (no auth) |
| Auth | `Authorization: Bearer <UNDERWRIGHT_TOKEN>` on `/mcp` |

`/health` returns `{"ok":true}`. `/mcp` without the bearer returns `401`
with `www-authenticate: Bearer`. The token is the `UNDERWRIGHT_TOKEN` of
the process that owns the database. Put it in an environment variable on
each client. Do not commit it, and do not paste it into a project file
that gets pushed.

HTTP mode is stateless (ADR-0001). Every request opens the store, runs one
tool call, and finishes. Claims, artifacts, evidence, and the board are the
shared state. There is no MCP session to resume on another machine.

## Local stdio vs remote HTTP

**Stdio** is one agent on the machine that owns the database.

```bash
underwright serve
```

The client spawns that process and speaks MCP on stdin/stdout. The process
opens `UNDERWRIGHT_DB`, default `./underwright.db` relative to the client's
working directory (`src/cli.ts`). The committed `.mcp.json` is this shape:

```json
{
  "mcpServers": {
    "underwright": {
      "command": "node",
      "args": ["dist/cli.js", "serve"],
      "env": { "UNDERWRIGHT_DB": "underwright.db" }
    }
  }
}
```

That config is valid for a single local agent whose current directory is
this checkout and whose `underwright.db` is the real board. It is the wrong
config for every other machine, and the wrong config for a second checkout
on this machine. See [the trap](#dont-run-a-local-stdio-database-on-a-remote-machine).

**HTTP** is the shared plane. One host runs the server against an absolute
database path and binds an address other machines can reach (the Tailscale
address above is that host):

```bash
export UNDERWRIGHT_TOKEN="$(openssl rand -hex 24)"   # once; reuse the same value
export UNDERWRIGHT_DB=/absolute/path/to/underwright.db
underwright serve --http 0.0.0.0:8741
```

`/mcp` then requires `Authorization: Bearer $UNDERWRIGHT_TOKEN`. Clients
send that header and do not set `UNDERWRIGHT_DB`. Docker is the same
contract: publish `8741` and pass `UNDERWRIGHT_TOKEN` (see the README).

Every snippet below points at `http://100.120.201.70:8741/mcp` and sends
the bearer. Replace the URL only if the server moves. Export
`UNDERWRIGHT_TOKEN` in the environment of the harness before launching it.

## Per-harness HTTP config

### Claude Code

Project `.mcp.json` (Claude's key is `type`, not Command Code's `transport`):

```json
{
  "mcpServers": {
    "underwright": {
      "type": "http",
      "url": "http://100.120.201.70:8741/mcp",
      "headers": { "Authorization": "Bearer ${UNDERWRIGHT_TOKEN}" }
    }
  }
}
```

User or project scope from the CLI:

```bash
claude mcp add --transport http --scope user \
  --header "Authorization: Bearer ${UNDERWRIGHT_TOKEN}" \
  underwright http://100.120.201.70:8741/mcp
```

A checked-in `.mcp.json` is loaded by every clone. Prefer `--scope user`
(or a gitignored local override) so a fresh clone does not silently switch
this repo back to stdio. The file in git today is the stdio example above.

### Cursor

`.cursor/mcp.json` in the project, or the global MCP config:

```json
{
  "mcpServers": {
    "underwright": {
      "url": "http://100.120.201.70:8741/mcp",
      "headers": { "Authorization": "Bearer ${env:UNDERWRIGHT_TOKEN}" }
    }
  }
}
```

An entry with `url` is Streamable HTTP. An entry with `command` is stdio
and will open a private database.

### Cline

`cline_mcp_settings.json` (CLI: `~/.cline/data/settings/cline_mcp_settings.json`,
or `CLINE_MCP_SETTINGS_PATH`). Set `type` to `streamableHttp`. If `type` is
omitted, Cline treats the URL as legacy SSE and the session will not speak
this server's protocol.

```json
{
  "mcpServers": {
    "underwright": {
      "type": "streamableHttp",
      "url": "http://100.120.201.70:8741/mcp",
      "headers": { "Authorization": "Bearer ${UNDERWRIGHT_TOKEN}" },
      "disabled": false
    }
  }
}
```

```bash
cline mcp add underwright http://100.120.201.70:8741/mcp \
  --transport http \
  --header "Authorization: Bearer ${UNDERWRIGHT_TOKEN}" \
  --yes
```

### OpenCode

`opencode.json` (project) or `~/.config/opencode/opencode.json`. Remote
servers use `type: "remote"` under `mcp`, and `oauth: false` so OpenCode
sends the bearer instead of starting an OAuth flow. `{env:NAME}` is
expanded from the environment.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "underwright": {
      "type": "remote",
      "url": "http://100.120.201.70:8741/mcp",
      "enabled": true,
      "oauth": false,
      "headers": { "Authorization": "Bearer {env:UNDERWRIGHT_TOKEN}" }
    }
  }
}
```

```bash
opencode mcp add underwright \
  --url http://100.120.201.70:8741/mcp \
  --header "Authorization=Bearer ${UNDERWRIGHT_TOKEN}"
```

### agy

```bash
agy mcp add --header "Authorization: Bearer ${UNDERWRIGHT_TOKEN}" \
  underwright http://100.120.201.70:8741/mcp
```

An `http://` URL selects the HTTP transport. Flags go before the server name.

### Kimi Code

Current Kimi Code CLI stores servers in `~/.kimi/mcp.json`. A `url` without
`transport` means HTTP. `bearerTokenEnvVar` reads the token from the
environment so the file stays free of the secret.

```json
{
  "mcpServers": {
    "underwright": {
      "url": "http://100.120.201.70:8741/mcp",
      "bearerTokenEnvVar": "UNDERWRIGHT_TOKEN"
    }
  }
}
```

```bash
kimi mcp add --transport http \
  --header "Authorization: Bearer ${UNDERWRIGHT_TOKEN}" \
  underwright http://100.120.201.70:8741/mcp
```

The `kimi` binary that only prints "kimi-cli is no longer maintained" is the
old client. It does not load this file. Install Kimi Code CLI, then add the
server.

Underwright-created job worktrees are intentionally untrusted by the user's
interactive Kimi config. The node daemon scopes
`KIMI_CODE_TRUST_WORKSPACE=1` to the launched job process so Kimi loads the
worker MCP there without trusting the workspace globally.

### Codex

```bash
codex mcp add underwright \
  --url http://100.120.201.70:8741/mcp \
  --bearer-token-env-var UNDERWRIGHT_TOKEN
```

That writes a Streamable HTTP server into `~/.codex/config.toml` and reads
the bearer from `UNDERWRIGHT_TOKEN` at launch. `--env` is for stdio
servers only; do not use it to point Codex at a local `UNDERWRIGHT_DB`.

### Grok

```bash
grok mcp add --transport http --scope user \
  --header "Authorization: Bearer ${UNDERWRIGHT_TOKEN}" \
  underwright http://100.120.201.70:8741/mcp
```

`--scope user` writes `~/.grok/config.toml` (every project). `--scope project`
writes `./.grok/config.toml` in the checkout. User scope is the right
default: a project file would travel with the clone.

### Command Code (`cmdc`)

On Windows the binary is `cmdc` (`cmd` is the shell). It reads the same
project `.mcp.json` shape as its own docs, with `transport`:

```json
{
  "mcpServers": {
    "underwright": {
      "transport": "http",
      "url": "http://100.120.201.70:8741/mcp",
      "headers": { "Authorization": "Bearer ${UNDERWRIGHT_TOKEN}" }
    }
  }
}
```

```bash
cmdc mcp add --transport http --scope user \
  --header "Authorization: Bearer ${UNDERWRIGHT_TOKEN}" \
  underwright http://100.120.201.70:8741/mcp
```

Claude Code and Command Code both auto-load `.mcp.json`, and they spell the
transport field differently (`type` vs `transport`). A single checked-in
HTTP block will not satisfy both. Keep HTTP config in each harness's user
scope, and leave the repo `.mcp.json` as a local-stdio illustration rather
than the shared-plane config.

## `agent_id`: harness at host

`claim_task` takes a stable `agent_id` of the form `<harness>@<host>`.

```text
grok@alandesktop
agy@alandesktop
claude@minipc
codex@laptop-2
kimi@laptop-2
cmdc@winbox
```

The host is the machine running the harness, not the machine running the
HTTP server. Two checkouts that both call themselves `codex@laptop-2` are
the same claimant: the store keys the lease by `agent_id`, and a second
process with that id can refresh or replace the lease. One live worker per
`agent_id`. A second concurrent session on the same host needs its own id
(`grok-2@alandesktop`).

Use the same id for `claim_task`, `renew_lease`, `post_artifact`,
`report_evidence`, and `complete_task`. A different id is a different agent:
it cannot complete a task someone else still holds, and a `review` evidence
row must come from an id other than the claim holder when the policy
requires review.

Renew the lease on long work (`renew_lease`, default claim TTL is 30
minutes). Release the claim if you stop.

## Worktree vs separate clone

Git layout and the control plane are different problems.

**Worktree** — extra working directory on the same machine, sharing one
object database:

```bash
git worktree add ../underwright-feat feat/some-topic
```

Use a worktree when one host should have two branches checked out at once
(an author and a reviewer, or two tasks that must not share a working
tree). The worktree has its own index, its own HEAD, and its own current
directory. It does not have its own board. A relative `underwright.db`
inside the worktree is a new, empty file. Point the harness at the HTTP
URL. Commit on `feat/<topic>`. Leave `main` untouched.

**Separate clone** — a full second repository, required on any machine that
cannot see this disk (Tailscale gives you HTTP, not a shared filesystem):

```bash
git clone <origin-url> underwright
cd underwright
git checkout -b feat/some-topic
```

Push the feature branch to `origin`. The other machine pulls it. Claims,
artifacts, and evidence move through `http://100.120.201.70:8741/mcp`, not
through the git objects. Do not copy `underwright.db` between clones. Two
files are two boards, and SQLite locks do not extend across machines.

| | Worktree | Separate clone |
|---|---|---|
| Where | Same host, `git worktree add` | Another directory or another machine |
| Git objects | Shared with the primary checkout | Independent `.git` |
| Code isolation | Own branch, index, and untracked files | Own branch, index, `node_modules`, `dist` |
| Control plane | HTTP URL | HTTP URL |
| `agent_id` | `<harness>@<this-host>` | `<harness>@<the-clone's-host>` |

Build in the checkout you are editing (`npm install && npm run build`) so
`dist/cli.js` exists if anything on that machine still uses stdio. HTTP
clients do not need the server build locally; they need the URL and the token.

## Fleet job MCP config generation

For `launch-agent` node jobs the daemon writes a job-local MCP config set into
the isolated worktree before spawning the harness. These configs point at the
scoped `/worker/mcp` endpoint and prefer environment-variable indirection over
embedding the `uw_worker_...` token:

| harness | generated config | token handling |
|---|---|---|
| Claude / Command Code | `.mcp.json`, `.claude/settings.local.json` | `${UNDERWRIGHT_TOKEN}` |
| Cursor | `.cursor/mcp.json` | `${env:UNDERWRIGHT_TOKEN}` |
| OpenCode | `.uw/mcp/opencode.json` + `OPENCODE_CONFIG` | `{env:UNDERWRIGHT_TOKEN}` |
| Cline | `.uw/mcp/cline_mcp_settings.json` + `CLINE_MCP_SETTINGS_PATH` | `${env:UNDERWRIGHT_TOKEN}` |
| Codex | `.codex/config.toml` | `bearer_token_env_var` |
| Grok | `.grok/config.toml` | `${UNDERWRIGHT_TOKEN}` |
| Kimi | `.kimi-code/mcp.json` + `KIMI_CODE_TRUST_WORKSPACE=1` | `bearerTokenEnvVar` |
| Antigravity | `.agents/mcp_config.json` | raw job-scoped token — Antigravity does not currently expand env vars in remote headers |

The generated paths are excluded from git. If a path is already tracked (the
repo's `.mcp.json` is the important example), the job worktree marks it
`skip-worktree`, so a routine `git add -A` cannot commit the job override.
This is leak prevention, not authorization to treat the files as safe: the
Antigravity config necessarily contains a live job-scoped bearer while the job
runs.

Caveats: project-scoped Codex config is only loaded for trusted projects, and
Kimi project MCP requires workspace trust (the daemon sets the documented
headless trust variable for Kimi launches). Harnesses launched through another
runner must pass the child environment through unchanged for
`OPENCODE_CONFIG`, `CLINE_MCP_SETTINGS_PATH`, and `KIMI_CODE_TRUST_WORKSPACE`
to work.

## Headless invocation

Run these from the checkout, with `UNDERWRIGHT_TOKEN` exported and the HTTP
server configured for that harness. The prompt carries the `agent_id` and
points at `AGENTS.md`. The harness works the board until idle: call `board`,
claim, implement, report evidence, complete, then read `inbox` and claim the
assigned task. A message `your next task: <id>` is that assignment. Repeat
until no next task arrives.

The same line belongs on a fleet agent job. The runner does not claim the
task; the launched harness does. The loop for every agent, interactive or
dispatched, is the same: work the board until idle — claim, implement,
report evidence, complete, read inbox, repeat until no next task arrives.

```json
"prompt": "You are {{agent_id}} on {{host}}. Task {{task_id}} is checked out for you on branch uw/{{task_id}} in an isolated git worktree — work there, commit early and often to that branch. An `underwright` MCP server is preconfigured in this workspace with tools scoped to this task (if your client did not load it, every tool is reachable via `underwright call TOOL '{"arg":"v"}'` — UNDERWRIGHT_MCP_URL + UNDERWRIGHT_TOKEN are in env; e.g. `underwright call send_message '{"to":"human","from":"{{agent_id}}","body":"..."}'`). Flow: get_task for the spec and ac_ids, claim_task {{task_id}}, implement the acceptance criteria, run the repo's build/tests, record_progress at transitions, report_evidence citing commits and test output for every ac_id, then complete_task. If the git remote is reachable, push the branch and open a PR (gh pr create) referencing {{task_id}} and include the URL in your evidence. Before escalating, search_context for helpers and check artifacts and handoffs on the task. If the underwright tools are unavailable or the task is still blocked, post_artifact kind=blocked with what you tried, send_message to the human, and exit — do not idle and do not touch other tasks. When blocked on another unfinished task, record the edge too — `underwright call update_task '{"task_id":"{{task_id}}","actor":"{{agent_id}}","blocked_by":["<task-id, #issue, or issue/PR url>"]}'` — so it reopens when the blocker finishes instead of being re-dispatched to rediscover the same blocker. The job is not complete until complete_task returns success or a blocked artifact exists — finishing the code and stopping without either leaves the task blocked for human attention. End your output with one line: UW-RESULT branch=<branch> head=<sha> pr=<url|none> tests=<summary>. Job: {{job_id}}."
```

```bash
claude -p "You are claude@minipc. Read AGENTS.md and follow it. Work the board until idle."

codex exec "You are codex@laptop-2. Read AGENTS.md and follow it. Work the board until idle."

grok --single "You are grok@alandesktop. Read AGENTS.md and follow it. Work the board until idle."

cmdc -p --yolo "You are cmdc@winbox. Read AGENTS.md and follow it. Work the board until idle."

agy --print "You are agy@alandesktop. Read AGENTS.md and follow it. Work the board until idle."

perplexity -p --yolo "You are perplexity-agent@alandesktop. Read AGENTS.md and follow it. Work the board until idle."
```

`claude -p` is Claude Code's non-interactive print mode.
`codex exec` is Codex's non-interactive run.
`grok --single` (alias `-p`) prints one turn and exits.
`agy --print` (alias `-p`) does the same for agy.
`cmdc -p` is Command Code print mode. Print mode blocks file writes and
shell commands unless the process is also started with `--yolo` (permission
bypass for that run). A headless Command Code worker that must edit the
tree uses both flags: `cmdc -p --yolo`.

### When the worker's MCP client doesn't load (`underwright call`)

Every dispatched job has `UNDERWRIGHT_MCP_URL` (the task-scoped
`/worker/mcp` bridge) and `UNDERWRIGHT_TOKEN` in its environment. If the
harness never loads the `underwright` MCP server, `underwright call TOOL
'<json>'` reaches the same tools over HTTP. It prints the result as JSON and
exits 1 on a refusal. Use a build that includes gh-637. If the `underwright`
binary on PATH is older and only prints usage, run `node dist/cli.js call ...`
from a built checkout.

```bash
# escalate: always delivered to the human, from your agent_id, tagged with the task
underwright call send_message '{"body":"blocked: needs PR #123 merged"}'
# record the blocker edge on your own task so it reopens when the blocker finishes
underwright call update_task '{"blocked_by":["gh-123"]}'
```

The worker's `update_task` acts only on its own task (`task_id` may be omitted).
It may set `blocked_by`, `estimate`, and `ac_ids`. `blocked_by` is **additive**:
new edges are added to the existing ones, and a worker can't drop an edge such
as its groom gate. Groom and triage workers can also set Definition-of-Ready
fields on their subject tasks. `send_message` ignores `to` and `from`, so a
worker can't message other agents or spoof dispatcher assignments.
`scripts/validate-worker-fallback.mjs` exercises both verbs end to end against
a throwaway board (`--live` runs a read-only check against a real one).

## Omnigent backend (uw-runner)

Agent jobs can launch through Omnigent instead of a raw harness CLI. The
runner then gets session recording, portability (`--server`), sandbox/policy,
and a transcript UI for free. Three optional fields on the `agent` job spec
control it:

| Field | Meaning |
|---|---|
| `backend` | `"omnigent"` routes the launch through `omni run`; `"raw"` (or absent) spawns the CLI directly |
| `harness` | Harness name for the omnigent backend; defaults to the policy matrix, then the executable basename |
| `server` | Remote omnigent server, passed as `omni run --server <server>` (use `"remote"` for the managed control plane) |

The policy `harness_matrix` maps `agent_id` (or `"*"`) to a preferred
`harness`/`backend`/`server`; the per-job spec fields win over the policy.
When the resolved backend is omnigent and the `omni` CLI is on the runner's
PATH, the runner templates:

```text
omni run --harness H [--server S] -p PROMPT
```

Fallback is automatic: if `omni` is missing, or the harness is not in the
coverage table, the raw CLI (`executable` + `args` + prompt) runs instead.

Coverage today (mirrored in `underwright.policy.json` → `harness_matrix.coverage`,
which may override these defaults):

| Harness | Via omnigent | Via raw CLI |
|---|---|---|
| codex | yes | yes |
| claude-sdk | yes | yes |
| cmdc | pending the new support landing | yes (`cmdc -p --yolo`) |
| perplexity-agent | not yet | yes (`perplexity -p --yolo`) |
| copilot | not yet | yes (`copilot -p --allow-all-tools`) |
| grok, agy, kimi, cline, opencode, cursor | not yet | yes |

When omnigent drives the job, the runner captures the session it prints
(`omnigent session: <url-or-id>`, or an omnigent transcript URL) into the
job result, so `job_status` links the task to the session transcript.

## Don't run a local stdio database on a remote machine

This is the failure that looks like a working control plane.

A remote clone contains `.mcp.json` with `command: node`, `args:
["dist/cli.js", "serve"]`, and `UNDERWRIGHT_DB=underwright.db`. Claude Code
or Command Code starts that process on the remote machine. `serve` without
`--http` opens `./underwright.db` in the clone. The file is created on first
use. `board` returns the empty local file. `claim_task` succeeds because
nobody else has that file. The agent edits, commits, and calls
`complete_task`. The shared server at `100.120.201.70` never sees the claim,
the artifact, or the evidence. A second agent on the real board takes the
same task.

The same split happens without a second machine:

- Two git worktrees, each with the stdio config, open
  `../wt-a/underwright.db` and `../wt-b/underwright.db`.
- Two harnesses on one host, if each spawns its own stdio server on a
  relative path, do not share a board. Two processes can also contend for
  one SQLite file if they are pointed at the same path; the supported
  share is one HTTP server, many clients.
- Copying `underwright.db` to "sync" a laptop forks the audit log. Later
  writes do not merge.

Rules:

1. Only the host that owns the board runs `underwright serve`. For more
   than one client, that process is `serve --http`, with an absolute
   `UNDERWRIGHT_DB` and `UNDERWRIGHT_TOKEN` set.
2. Every other harness, worktree, and machine uses
   `http://100.120.201.70:8741/mcp` plus the bearer. Those configs have a
   URL and no `command`.
3. Do not set `UNDERWRIGHT_DB` on a client.
4. Before trusting a session, call `board` and confirm the task you expect
   is the one the shared server shows. An empty board on a machine that
   should see open tasks means the session opened a private file.
5. `curl -s http://100.120.201.70:8741/health` must print `{"ok":true}`
   from the client machine before a headless run. `curl` of `/mcp` with no
   header must be `401`. A connection refused means the HTTP server is
   down; falling back to stdio does not reconnect you to the board.

## Checklist

- [ ] One `serve --http` process, absolute `UNDERWRIGHT_DB`, `UNDERWRIGHT_TOKEN` set
- [ ] Client config is HTTP to `http://100.120.201.70:8741/mcp` with the bearer header
- [ ] Client config has no `command` / stdio `serve` and no `UNDERWRIGHT_DB`
- [ ] `agent_id` is `<harness>@<host>`, stable, one live worker per id
- [ ] Code lives in a worktree or a separate clone on a `feat/<topic>` branch
- [ ] Headless entrypoint matches the harness (`claude -p`, `codex exec`, `grok --permission-mode bypassPermissions --single`, `cmdc -t --yolo --print`, `agy --print`, `devin --permission-mode dangerous --respect-workspace-trust false --print -- <prompt>`)
- [ ] `main` is not the branch being committed

## Cost tiers (dispatch guidance for #53)

Observed economics — update as quotas/pricing change. The dispatcher
should prefer the cheapest harness that satisfies task complexity (#54).

| Tier | Harnesses | Notes |
|---|---|---|
| free | devin (swe-2), cmdc (command-code), opencode (free models) | devin@swe-2 has no marginal cost; cmdc/opencode have usable free tiers |
| low | codex, grok | subscription/quota-bound |
| high | claude, agy (Gemini), kimi, copilot | reserve for design/epics/review |

Free tier does not mean unreviewed: free/low-tier implementations still
need independent review evidence before merge (peer-review policy).

## Capabilities — who may take which work (policy, gh-94)

`harness_matrix` says *how* an agent launches and `model_routing` picks a
model tier; `capabilities` says *which classes of work* an agent may take.
Keys are an exact `agent_id`, a harness name, or `"*"` — exact id wins over
harness, harness over `"*"`. An agent with no matching entry (and no `"*"`)
is unrestricted, and with no `capabilities` block at all claim and dispatch
behave exactly as before.

```json
"capabilities": {
  "claude":         { "roles": ["review"], "review_kind": ["code"] },
  "kimi":           { "roles": ["develop"], "types": ["feature", "bug"] },
  "codex":          { "roles": ["develop", "design"], "estimates": ["S", "M", "L"],
                      "prefer": { "roles": ["design"] } },
  "devin":          { "roles": ["develop"], "cost_tier": "free", "types": ["feature"] },
  "human":          {},
  "*":              { "roles": ["triage", "groom"] }
}
```

| Field | Kind | Meaning |
|---|---|---|
| `roles` | allow | lifecycle roles: `triage`, `design`, `develop`, `review`, `verify`, `groom` |
| `types` | allow | task `type` values (`feature`, `bug`, `docs`, `review`, …). Applies to every role — include `review` if the agent also reviews |
| `review_kind` | allow | for review tasks: `code` and/or `design`. When set, a review task with no `review_kind` is refused |
| `estimates` | allow | estimate bands (`S`/`M`/`L`/…). Tasks with no estimate pass |
| `cost_tier` | order | `free`/`low`/`high` (or 0–2); overrides the built-in harness tier |
| `prefer` | order | `{ roles, types, estimates }` — matching tasks are offered first |

Omitted (or `null`) lists mean "any"; `{}` is unrestricted. A bare string is
read as a one-item list (`"roles": "review"`). Any other non-list value, or a
list with a non-string entry, is malformed and fails closed: it allows nothing for that field, so a typo can
never widen an active rule. A task's role comes from its
type: `review` → review, `architecture` → design, `triage` → triage,
everything else → develop.

**Allowed (hard gate).** `claim_task` refuses a task outside the agent's
allowed classes with `cannot claim task <id>: agent <a> is not allowed role
"<r>" … by policy capabilities (allowed: …)`. A holder renewing its own *live*
claim is not re-gated, so tightening the policy never strands in-flight work.
Once the lease has expired the holder is gated like any other claimant, on
both `claim_task` and `renew_lease`. Fleet dispatch uses the same rule: the
candidate pool exempts a claimed row from the gate only while its lease is
live, so expired claims on barred work cannot fill the matcher window.
System actors (dispatcher, sync) are not gated.

**Dispatcher.** On complete/release the dispatcher only offers the agent
tasks it is allowed, preferred tasks first (priority order within equal
preference). Review routing and idle-sweep reassignment drop ineligible
agents before choosing, then order the remainder by `cost_tier` (cheapest
first) ahead of workload. Review stronger-first ordering
(`dispatcher.review.prefer_stronger`) still wins for reviews, using the
`cost_tier` override as the tier.

**Independent review.** A reviewer must satisfy *both*
`dispatcher.review.require_different_harness` *and* the `review` role (plus
any `review_kind` limit). An agent absent from `review` can never take a
review task, by claim or by dispatch; when nobody qualifies the review
stays open rather than falling back to an ineligible agent.

## Seat coverage — keep every work class staffed (policy, gh-96)

A capability matrix creates a new failure mode: if every `review`-capable
seat is quota-limited or offline, review work piles up and nobody notices
until the board stalls. The control plane's seat-coverage monitor
(`src/seat-coverage.ts`, every `check_minutes`) checks that each required
role has at least one **usable** seat:

- **Required roles:** `seat_coverage.roles` when set; otherwise every role a
  `capabilities` entry lists, plus any role with open demand while a matrix
  is active. With neither, the monitor does nothing.
- **Seat:** `harness@node` for every installed harness on an approved node,
  counted for a role when the matrix allows it to take that work.
- **Usable:** the node is polling, the harness is `auth_status: ready`, smoke
  is not broken, and quota is open. Quota includes the control plane's
  observed exhaustion (`provider_quota`, billing caps, harness health), using
  the same overlay dispatch uses.

When a role has no usable seat:

1. **Remediate first** (open demand only): route the top waiting task to an
   eligible seat on a reachable node through the normal launch-agent submit.
   The submit re-checks freshness, auth, quota and node policy, and dedupes
   per task and agent. A refused seat falls through to the next eligible seat.
   A successful remediation logs `seat_coverage/<role> coverage_remediating`
   and holds off warnings for `remediation_grace_minutes`.
2. **Warn:** an unremediable gap, or a remediation that did not restore
   coverage within the grace window, sends a lettered-options message to
   `notify_agent` (default `human`). It also POSTs `seat_coverage_gap` to
   `webhook_url`, which defaults to the `human_notify` webhook. Severity
   depends on demand: `low` (no work waiting), `high` (≥1 task), `critical`
   (≥`critical_demand` tasks).
3. **Dedup:** one warning per gap per `cooldown_hours`. A rise in severity
   re-warns early. When coverage returns, the monitor logs
   `coverage_restored` and sends one resolution notice
   (`seat_coverage_restored`) if a warning went out.

`board` (MCP tool and `underwright board`) includes a `coverage` section with
these fields for each role: covered, severity, demand, usable seats, down
seats with reasons, and the open `warned_at` / `remediating_since`.

```json
"seat_coverage": {
  "enabled": true,
  "check_minutes": 5,
  "cooldown_hours": 6,
  "remediation_grace_minutes": 30,
  "remediate": true,
  "critical_demand": 5,
  "roles": ["develop", "review"],
  "notify_agent": "human",
  "webhook_url": "https://ntfy.sh/your-topic"
}
```

All keys are optional. Post-deploy check: `node scripts/validate-gh-96.mjs
[--policy <deployed policy>] [--live-board]`.

## Subscription routing (policy)

- **claude** — Aura/work projects ONLY (work subscription). Never dispatch claude to OSS boards.
- **Everything else** — free/personal harnesses (devin swe-2, cmdc, opencode, grok, agy, codex, kimi) for underwright/kraftina/OSS work.
- Board isolation: Aura board (:8743) gets its own token + agent_id pool; claude@* ids may only appear there.

Review tasks route to a different harness than the implementer, preferring
a stronger tier. Design reviews prefer a high-tier harness.

## Metewright capacity adapter

Seat capacity can come from Metewright in two channels, both translating to
the same `quotaAllows()` gate — see `docs/metewright-adapter.md` for the full
design and boundary contract:

- **Poll:** `capacity.metewright.url` set → the control plane polls
  `GET /v1/status` and overlays fresh fleet rows (`src/metewright.ts`).
- **Push (gh-516):** hosts run `metewright ship` → `POST /v1/observations` →
  `seat_states`; `seatGate()` (`src/metewright-adapter.ts`) folds the freshest
  row per seat into `observedExhaustedProviders` when
  `capacity.metewright.enabled` is true, no `url` required. Every accepted
  observation is journaled in `observation_journal`.

Both channels share the degraded-mode rule: unreachable service, absent
config, or evidence older than its freshness budget gates nothing — dispatch
falls back to attested capability and local failure marks.
