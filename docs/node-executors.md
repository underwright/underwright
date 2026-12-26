# Remote node executors

Enroll using `underwright node enroll --url https://control.example --name desktop`.
Approve the code and a minimal operation/workspace/repository policy on the admin
board. Vendor login stays on the machine; enrollment never transfers vendor keys.

Run `underwright node run --config /absolute/path/node-executors.json` with a
user-owned local configuration. It names the only commands the node may execute:

```json
{
  "workspaces": {"project": "/home/user/code/project"},
  "repositories": {"project-origin": "https://example.org/team/project.git"},
  "harnesses": {"codex": {"executable": "codex", "args": ["exec"]}},
  "installers": {"codex": {"executable": "packaged-install-agents"}},
  "scripts": {"check": {"executable": "npm", "args": ["test"]}},
  "concurrency": 4,
  "timeoutMs": 14400000
}
```

`timeoutMs` (gh-332) is the operator **ceiling** on any single job's runtime,
not the per-job budget. Each job's budget is
`min(timeoutMs, node_spec.timeout_seconds * 1000)`; with no `timeout_seconds`
in the spec the job gets `timeoutMs` (or 600s when unset). Pull-through
dispatch sets `timeout_seconds` from the task estimate — S 1800, M 3600,
L 7200, XL 14400 (protocol max 14400) — overridable per tier in policy
`dispatch.timeouts`, e.g. `{"L": 5400}`. A node whose config still says
`600000` caps every launch at 10 minutes; raise it to let L tasks finish.
A killed job finishes `failed` with `result_metadata.outcome_reason` of
`timeout` (plus `timeout_ms`, `elapsed_ms`), `aborted`, `exit_nonzero`
(plus `exit_code`), or `spawn_error`; the server copies it to
`jobs.outcome_reason` so healing watches can tell a timeout from a crash.

## Capacity (gh-92)

The daemon profiles its host at session start and re-checks the same cheap
measurements on every capabilities tick: logical cores, `os.totalmem()`,
`os.freemem()`, one-minute load average, and cgroup v2 `memory.max` /
`memory.current` when present. On WSL2 and containers the cgroup ceiling wins
over the host total; effective free memory is the lower of the OS free memory
and the cgroup's remaining memory.

The initial recommendation is:

```text
min(floor(cores * 1.25), floor(effective_memory_gb / 3), ready_harnesses + 1, 8)
```

It is then degraded for current pressure: at most 2 GiB effective free memory
fails closed to one slot, below 4 GiB sheds one slot, and each full core of
one-minute load above the host's core count sheds one slot. `ready_harnesses`
means harnesses attested `installed: true` plus `auth_status: "ready"`; seats
past that count are dead capacity. The recommendation never exceeds the
protocol maximum of 8. The daemon attests the measurements as `host_profile`
and the resulting numeric `max_concurrency`; older control planes that do not
know `host_profile` still receive the legacy numeric shape.

`concurrency` in `node-executors.json` is the operator pin and wins over the
recommendation. Omit it to use host profiling. Values are clamped to the
protocol maximum of 8 (a warning is logged when clamped). The daemon reports
live `current_slots` each capabilities tick; the server leases up to
`max_concurrency` running jobs per node and prefers nodes with free slots when
routing. Slots exist up to the protocol cap, but only slots below the current
limit poll. When the recommendation or pin drops, parked slots stop polling
after their current jobs finish; when it rises, parked slots resume polling.
Each active slot polls with its own lease and journal — a running job is a
child process, so a crashed job kills only its own slot. A configure-node push
that changes `concurrency` therefore no longer requires a daemon restart.

Validator: `node scripts/validate/node-capacity-profile.mjs` exercises positive
resource/cgroup/operator-pin cases and negative pressure, malformed-input, and
over-cap cases with PASS/FAIL output.

The packaged installer resolves relative to the installed module and runs the
reviewed `scripts/install-agents.sh install --agents ID --yes --no-open` resource.
It never runs an authentication action. The allowlist is
`PACKAGED_INSTALL_HARNESSES` from `src/harness-registry.ts` (muse and genie
included). `bash .../scripts/install-agents.sh list`
lists supported harness IDs without installing anything. Network installers are
only run when the administrator submits an explicitly approved install operation.
To add an id, follow [Adding a harness](adding-a-harness.md) — one registry
entry, not a new array in this module.
Authentication remains a deliberate operator step; on a host without a browser,
use `scripts/install-agents.sh auth --device-auth` as described in
`docs/node-daemon.md` before attesting a harness ready.

Launch payloads use `{workspace_id, harness, prompt, cwd?}`; script payloads use
`{workspace_id, script, args?, cwd?}`; provision uses
`{workspace_id, repository_id, dest}`; install uses `{harness}`.
The outer node spec's workspace must match the launch payload. Launches require
an explicit task and agent plus a fresh installed/auth-ready harness inventory.
Publish inventory with an operator-supplied probe when embedding `runNode`;
the default probe conservatively reports unknown readiness. For the CLI, an
operator can add an `inventory` object to the local config, for example
`{"harnesses":[{"id":"codex","installed":true,"auth_status":"ready","quota":{"state":"unknown"}}]}`.
Only attest readiness after local vendor verification; embedding callers should
use a live probe to observe changes. The daemon does not
infer vendor authentication by reading vendor credential files.

A launch reserves its task/agent while queued or running, even if the caller
changes idempotency keys or targets another node. Scripts and provisioning use
the existing explicit idempotency keys. Retries of uncertain side effects must
be deliberate administrator submissions with `retry_of`.

Children receive a small environment allowlist and, for agent launches only,
`UNDERWRIGHT_TOKEN` (a worker token), `UNDERWRIGHT_MCP_URL` (`/worker/mcp`),
and task/agent/job/attempt IDs. Parent control-plane credentials are excluded
even if listed in `envAllow`. Local vendor auth remains available through HOME
or explicitly allowed vendor environment names.

The launch worktree is preconfigured for the worker MCP surface in the native
shape understood by the fleet harnesses. Configs that support environment
indirection name `UNDERWRIGHT_TOKEN` rather than embedding the worker token:

| harness | generated config | token handling |
|---|---|---|
| Claude / Command Code | `.mcp.json`, `.claude/settings.local.json` | `${UNDERWRIGHT_TOKEN}` |
| Cursor | `.cursor/mcp.json` | `${env:UNDERWRIGHT_TOKEN}` |
| OpenCode | `.uw/mcp/opencode.json`, passed as `OPENCODE_CONFIG` | `{env:UNDERWRIGHT_TOKEN}` |
| Cline | `.uw/mcp/cline_mcp_settings.json`, passed as `CLINE_MCP_SETTINGS_PATH` | `${env:UNDERWRIGHT_TOKEN}` |
| Codex | `.codex/config.toml` | `bearer_token_env_var` |
| Grok | `.grok/config.toml` | `${UNDERWRIGHT_TOKEN}` |
| Kimi | `.kimi-code/mcp.json`, plus `KIMI_CODE_TRUST_WORKSPACE=1` | `bearerTokenEnvVar` |
| Antigravity | `.agents/mcp_config.json` | raw job-scoped token (no env expansion support) |

Generated config paths are added to the common git `info/exclude`; tracked
overrides such as the repository's `.mcp.json` are also marked `skip-worktree`
in the per-job index so `git add -A` cannot stage the job-local override.
Antigravity's raw token file is therefore protected too, but operators should
still treat it as sensitive for the life of the job. Codex loads project MCP
config only for trusted projects; the harness argv or operator trust setup must
account for that until end-to-end validation proves otherwise.

The worker surface supports only task-local board/get_task/artifacts/evidence,
claim/renew/release/complete, and artifact/evidence writes. Other tasks, agents,
admin tools, global search, mail, jobs, and dispatcher assignment are unavailable.
Each invocation checks the durable node session and job attempt lease; completion
and release never assign another task to a worker.

Attempt receipts live under the private node state directory in `attempts/`.
They are fsynced before execution and before finish upload. Duplicate delivery
reuses a saved outcome. Interrupted attempts become uncertain and never replay;
Linux restart reconciliation kills a recorded process group only after checking
its kernel process start identity. Lease rejection, renewal failure, timeout,
and shutdown abort the group with TERM followed by KILL. Server leases mark
unacknowledged work `lease_lost/outcome_unknown`; this is not exactly-once
execution of arbitrary external side effects.

## Execution hooks (`pre_exec` / `post_exec`, gh-327)

The local config can name hooks that run around a job. Hooks exist only in
`node-executors.json`: `node_spec` payloads are strict and cannot add,
select, or parameterize a hook, so workspace-local integrations (sprint
context, cross-fleet locks, customer auth profiles) never cross to the
control plane (ADR-0011).

```json
{
  "hooks": {
    "pre_exec":  [{"id": "partyline", "executable": "/home/user/bin/uw-partyline-hook", "args": ["pre"], "timeout_ms": 10000, "on_error": "fail_open"}],
    "post_exec": [{"id": "partyline", "executable": "/home/user/bin/uw-partyline-hook", "args": ["post"]}]
  }
}
```

| field | default | meaning |
|---|---|---|
| `id` | — | `[A-Za-z0-9_.-]{1,64}`, unique per phase |
| `executable`, `args` | — | literal argv, spawned with `shell: false` |
| `task_types` | `["launch-agent"]` | task types the hook runs for |
| `timeout_ms` | `10000` | clamped to [100, 120000]; the hook's process group is killed on expiry |
| `on_error` | `"fail_open"` | `fail_open` records the failure and continues; `fail_closed` fails the job |

A hook failure is a spawn error, timeout, non-zero exit, or malformed stdout
(stdout that is not a JSON object, or does not match the contract below).
Empty stdout is a no-op allow. `node config validate` checks the shape and
that every hook executable resolves.

**Environment.** Hooks get the same sanitized env as jobs (`PATH`, `HOME`,
`LANG`, `TZ`, `TMPDIR`, plus `envAllow`) and the job's `UNDERWRIGHT_*`
worker vars (`UNDERWRIGHT_TOKEN`, `UNDERWRIGHT_MCP_URL`, task/agent/job/attempt
IDs, `UNDERWRIGHT_SPEC_REF`). The cwd is the job's launch dir.

**`pre_exec`** runs after the launch dir/worktree is prepared and before the
harness spawns, in config order. Stdin:

```json
{"event": "pre_exec", "job_id": "…", "attempt_id": "…", "task_id": "gh-327", "agent_id": "claude@host",
 "task_type": "launch-agent", "workspace_id": "project", "cwd": "/…/.uw/wt/job-…", "branch": "uw/gh-327",
 "harness": "claude", "spec_ref": "https://github.com/org/repo/issues/327"}
```

Stdout (all optional):

```json
{"decision": "allow", "reason": "…", "prompt_append": "…", "env": {"NAME": "value"}, "metadata": {}}
```

- `prompt_append` is appended to the launch prompt (blank-line separated;
  multiple hooks append in order).
- `env` merges extra vars into the harness env. Unsafe names are dropped and
  listed under `hooks.pre_exec[].rejected_env`: `UNDERWRIGHT_*`, `LD_*`,
  `DYLD_*`, `PATH`, `HOME`, `NODE_OPTIONS`, interpreter/git loader knobs.
  Worker vars always win.
- `decision: "block"` fails the job before the harness runs: result
  `blocked by pre_exec hook <id>: <reason>`, `outcome_reason: hook_blocked`.
- `decision: "skip"` declines the job cleanly: `outcome_reason: hook_skipped`.
- A `fail_closed` hook failure fails the job with `outcome_reason: hook_failed`.
- Hook-decided outcomes (`hook_*`) never quarantine the harness, never mark
  provider quota, and never trigger the 15-minute per-harness dispatch
  backoff: the control plane skips failure classification for them, whatever
  text the hook's reason or stderr contains.

**`post_exec`** runs after the harness exits and before the outcome is
uploaded to `finishNodeJob`. Stdin is the pre_exec context plus:

```json
{"event": "post_exec", "status": "done", "outcome_reason": null, "exit_code": 0, "head_sha": "…",
 "result_tail": "…last 4000 chars, redacted…",
 "uw_result": {"branch": "uw/gh-327", "head": "abc123", "pr": "https://…", "tests": "…"}}
```

Stdout `{"metadata": {…}}` is merged into `result_metadata`. A `fail_closed`
post_exec failure turns a `done` job `failed` (`hook_failed`).

**Metadata and redaction.** Every string (keys and values) in hook metadata,
reasons, and error tails goes through `redact()` before leaving the node.
Scalar values under secret-named keys (`*token*`, `*secret*`, `password`,
`api_key`, `auth*`, `credential*`, `cookie`, `session`, …) are replaced with
`[redacted]` outright.

**Config pushes.** Hooks are local-only: the remote `configure-node` push
schema has no `hooks` key (a push naming one is refused), and applying a push
carries the hooks already in the on-disk config forward unchanged.
Executor keys (`outcome_reason`, `exit_code`, `timeout_ms`, …) always win over
hook keys. A `hooks` summary (`{pre_exec: [{id, ok, decision|kind, error?,
elapsed_ms}], post_exec: […]}`) is attached. `result_metadata` is capped at
4096 bytes by the protocol; oversized hook metadata is dropped
(`hook_metadata_dropped: true`) rather than stranding the job.

### Example: PartyLine hook

A single script handles both phases. It (a) pulls Sprint ledger context into
`prompt_append`, (b) checks/acquires the cross-fleet issue lock with
`partyline claim-issue`, and (c) records sprint events on start and finish.
It reads `.partyline/config.json` from the workspace — that file never leaves
the machine.

```js
#!/usr/bin/env node
// /home/user/bin/uw-partyline-hook  (chmod +x)  — args: pre | post
const { execFileSync } = require('node:child_process');
const phase = process.argv[2];
const pl = (...args) => execFileSync('partyline', args, { encoding: 'utf8', timeout: 4000 }).trim();
let raw = '';
process.stdin.on('data', d => (raw += d)).on('end', () => {
  const job = JSON.parse(raw);
  const issue = (job.spec_ref ?? '').match(/issues\/(\d+)/)?.[1];
  const reply = (o) => process.stdout.write(JSON.stringify(o));
  if (!issue) return reply({});                                    // not an issue-backed task
  if (phase === 'pre') {
    try { pl('claim-issue', issue, '--agent', job.agent_id); }
    catch (e) { return reply({ decision: 'block', reason: `issue ${issue} is claimed elsewhere` }); }
    pl('sprint', 'record-event', '--issue', issue, '--event', 'started', '--job', job.job_id);
    const context = pl('sprint', 'context', '--issue', issue);
    return reply({ prompt_append: `Sprint context:\n${context}`, metadata: { partyline_issue: issue } });
  }
  pl('sprint', 'record-event', '--issue', issue, '--event', job.status === 'done' ? 'finished' : 'failed',
     '--job', job.job_id, ...(job.uw_result?.pr ? ['--pr', job.uw_result.pr] : []));
  reply({ metadata: { partyline_event: 'recorded' } });
});
```

Keep the pre_exec hook `fail_open` unless the lock is mandatory; a PartyLine
outage then degrades to "no sprint context" instead of stopping the fleet.

For a Linux user service, `underwright service install node --config
/absolute/path/node-executors.json` writes and enables the unit below (user
manager, lingering enabled). To install by hand instead, create
`~/.config/systemd/user/underwright-node.service`:

```ini
[Unit]
Description=Underwright node
After=network-online.target
[Service]
ExecStart=/absolute/path/to/underwright node run --config /absolute/path/node-executors.json
Restart=on-failure
RestartSec=5
KillMode=control-group
TimeoutStopSec=10
[Install]
WantedBy=default.target
```

Run `systemctl --user daemon-reload` then
`systemctl --user enable --now underwright-node`. Keep the config and node state
private. On other platforms use a supervisor that kills the whole process tree.
The fixture tests exercise harmless local children; they do not claim desktop
or production repository validation.

### Self-update timer (`scripts/uw-node-update.sh`, gh-539)

A node can track a deploy branch with a timer that runs
`scripts/uw-node-update.sh [REPO] [UNIT] [--user|--system]` (install it as
`/usr/local/bin/uw-node-update.sh`). It fast-forwards the checkout and rebuilds,
then restarts the unit **iff the dist the unit actually execs changed**. It finds
that dist from the unit's `ExecStart`, so a global-install unit points at
`lib/node_modules/underwright/dist`. The script restarts when the dist stamp
(`build-info.json` + `cli.js`) differs before vs after the update, or when the
dist is newer than the service's `ActiveEnterTimestamp`. The second check catches
a dist refreshed out-of-band under a running daemon. A no-change run does not
restart. Each run logs one line to the journal (and syslog tag `uw-node-update`):
`restart-decision: updated+restarted | updated+restart-failed | deferred | no-change`.
Validate with `scripts/validate/539.sh` and `scripts/validate-gh-333.mjs`.

**Drain-aware restarts (gh-333).** `KillMode=control-group` SIGTERMs every
in-flight launch-agent child on restart, so before restarting the script asks
`node status` (the dist's `cli.js`) for `active_attempts` — the count of live
'started' records in the node attempt journal (`liveAttempts()` in
`src/node-journal.ts`). While attempts are live the restart is **deferred** and
the decision line reads `deferred … active_attempts=N`; the first deferral is
stamped in `$REPO/.uw-node-update-deferred` and the restart is **forced** once
the deferral exceeds `UW_UPDATE_MAX_DEFER_HOURS` (default 6). If `node status`
fails or lacks the field the update restarts as before (fail-open).
`UW_NODE_STATUS_CMD` / `UW_NODE_STATUS_DIR` override how status is queried.

**Session-reset telemetry (gh-333).** Every path that aborts the server-side
session — heartbeat 401/409, capabilities 401/409, poll 401/409, a job finish
receipt 401/409, and a lease renew 401/403/409 — emits a
`session.reauth {source, status}` event to `telemetry.jsonl` before the loops
are aborted, so deaths that previously looked like an unexplained child kill
are attributable. A session reset that cancels an in-flight backoff sleep is
swallowed as fallout rather than logged as a `loop.exit` fault.

## Remote config push (`configure-node`, gh-151)

A node can be configured from the control plane instead of editing
`node-executors.json` on the box. Because the config controls workspace roots
and the script allowlist — a malicious push is code execution on the node —
the path is gated three ways:

1. **Per-node opt-in.** The node policy must set `allow_remote_config: true`
   (default `false`). Flip it with the admin-only `set_node_policy` MCP tool
   (audited as `policy_updated`).
2. **Admin scope, explicit target.** `submit_node_task` (admin-only) with
   `{"version":1,"kind":"configure-node","payload":{"config":{...}}}` and a
   `target_node_id`. configure-node is never auto-routed and never implied by
   `allowed_task_types`. The config is checked against `executorConfigSchema`
   at submit; failures return 400 with the zod issues.
3. **Daemon support.** Only daemons started with a config file (`node run
   --config FILE`) attest the `configure-node` feature and receive pushes.

On the node the daemon re-validates the schema, then validates against the
host (workspace roots exist, executables resolve). Any error yields a `failed`
receipt with the issues and nothing is written. On success it copies the old
file to `<config>.bak`, writes the new one via tmp + fsync + rename, swaps it in
as the live config and re-attests capabilities immediately — no restart. The
receipt metadata carries `config_hash`, `pushed_hash`, `previous_hash`,
`backup_path`, `restart_required` (only `concurrency` needs a restart) and the
`attestation` result (version, status, supported kinds, harnesses). Every push
is audit-logged on the node: `config_push_submitted` (pushed hash),
`config_push_applied` / `config_push_failed` (applied + previous hash, backup),
and `config_push_denied`.

## Remote self-update (`update`, gh-279)

An enrolled node can be told to update its own daemon from the control plane:
pull the latest release or a targeted version (pin/rollback). OSS ships the
**interface and stub only** — the updater itself is Pro (ADR-0015, #277); see
the split below. Submit with an explicit target:

```json
{"version":1,"kind":"update","payload":{"version":"0.1.3"}}
```

`version` accepts an exact release (semver, optional prerelease) or a dist-tag
(`latest`, `next`, …); omit it to pull latest. The path is gated the same
three ways as `configure-node`:

1. **Per-node opt-in.** The node policy must set `allow_remote_update: true`
   (default `false`, admin-only `set_node_policy`, audited `policy_updated`).
2. **Admin scope, explicit target.** `submit_node_task` with `kind:"update"`
   and `target_node_id`; update is never auto-routed, never implied by
   `allowed_task_types`, and the payload is schema-checked at submit
   (`update_denied` audit on refusal).
3. **Daemon support.** Only a daemon embedding `runNode` with an injected
   `applyUpdate` hook attests the `update` feature token — the OSS
   `node run` CLI never injects one, so OSS daemons never receive update
   jobs. A job that reaches a runner without the hook gets a clean `failed`
   receipt (`denied: this runner cannot apply update`); the node keeps
   running its current dist.

The injected updater receives `{version: string | null}` (`null` = latest) and
returns a `NodeResult`. On failure it returns `status:"failed"` and nothing is
applied — no bricked node. On success it reports
`metadata: {update_applied: true, target_version, previous_version,
target_build_time}`; the daemon uploads the finish receipt first, then exits
(`runNode` resolves `"restart"`) so the supervisor restarts it onto the new
dist. The next heartbeat/capabilities tick attests the new `daemon_version` +
`build_time` — the update is verified closed-loop, not fire-and-forget. Audit:
`update_submitted` (resolved target) and `update_applied` / `update_failed`
(updater-reported versions and build stamp).

### Pinned build (desired state, gh-279)

Instead of pushing an update job per node, an admin can pin one desired build
for the fleet and let every opted-in node converge on its own:

- `set_pinned_build {version, artifact_url?, artifact_sha256?,
  artifact_signature?}` (admin-only) stores the pin (`node_build_pin`,
  scope `all_nodes_v1`) and audits `pin_set` with the previous version.
- Every heartbeat response carries `pinned_build`. A daemon with an injected
  updater whose node policy sets `allow_remote_update` and whose
  `daemon_version` differs from the pin applies it in the background: it
  publishes `pin_status {target, phase, reason?, at}` in its capabilities
  (`verifying` → `applied` / `failed`), and the control plane audits
  `pin_applied` / `pin_failed` on each transition.
- The applier must verify the fetched artifact before swapping —
  `verifyPinnedArtifact(bytes, plan, signingKey)` from `underwright/node`
  fails closed on checksum mismatch, signature mismatch, or a signature the
  node has no key to check. A failed verification leaves the node on its
  current dist, still serving work; only a clean apply ends the daemon for
  the supervised restart.
- Convergence is loop-safe across that restart: the daemon persists
  `pin-state.json` next to its credential, keyed by a fingerprint of the pin
  contents, so the restarted process does not re-apply the pin it just
  installed, failed pins retry at most every 5 minutes, and re-pinning (even
  the same version with a fixed checksum/URL) retries immediately.
- `get_pinned_build` (admin-only) returns the pin plus per-node convergence:
  `pinned` / `off-pin` / `unknown` from the attested `daemon_version`, with
  each node's published `pin_status`.

Validator: `node scripts/validate-pinned-build.mjs` exercises the positive
loop (verified pin converges, one restart, no re-apply) and the negative
loop (checksum mismatch fails closed and the node keeps serving).

**Pro boundary.** The updater itself, fleet-wide rollout orchestration,
targeting, canarying, and rollback policy live in `underwright-pro`, which
injects `applyUpdate` through the public `underwright/node` entrypoint
(`runNode`, `UpdatePlan`, `NodeResult`, `ExecutorConfig`). OSS ships the pin
storage, the heartbeat consume seam, and the verification contract; an OSS
daemon without an injected updater simply never converges and never breaks.
Single-node manual update keeps working exactly as before.
