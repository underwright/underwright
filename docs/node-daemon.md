# Node enrollment

Configure `UNDERWRIGHT_TOKEN` on the control plane and expose it through HTTPS.
Keep that administrator credential off enrolled machines.

On the machine to enroll:

```
underwright node enroll --url https://control.example --name desktop
```

Compare the displayed enrollment ID and code on that machine. An authenticated
administrator calls `list_node_enrollments` and `approve_node_enrollment` with
`enrollment_id`, `code`, and an explicit policy, for example:

```json
{"allowed_task_types":["run-script"],"workspace_ids":["demo"],"repository_ids":[]}
```

The code expires after ten minutes and can be approved once. Only the device
holding the locally generated proof can exchange it. The returned node credential
is stored outside the repository in `~/.local/state/underwright/node/credential.json`
(directory mode 0700, file mode 0600, atomic replacement). The daemon never uses
the administrator token. `underwright node status` shows identity and expiry
without printing credentials. Credentials expire after thirty days.

Use `reject_node_enrollment` to reject a pending request and `revoke_node` with
its `node_id` to invalidate all its credentials and sessions. A lost successful
exchange response cannot be recovered: revoke the approved node and enroll again.
Revoke and reenroll also provides explicit credential rotation.

HTTP development on a local or trusted tailnet endpoint requires the explicit
`--allow-insecure` flag; that choice is recorded in enrollment metadata. Do not
use it across an untrusted network. The client refuses credential-bearing URLs,
URL query strings and redirects.

Node credentials authorize only the dedicated `/nodes/v1` surface. They are
rejected on the global MCP and dashboard surfaces, including the dashboard query
parameter. Enrollment and all node administration fail closed when administrator
authentication is unconfigured. Enrollment/exchange rate limits are durable and
shared across server instances.

Tests always exercise SQLite. To run the concurrent Postgres enrollment contract,
set `UNDERWRIGHT_TEST_DATABASE_URL` to a dedicated test database before `npm test`.

After deploying a server build, `scripts/validate-node-capacity.mjs` checks the
gh-251 lease-capacity guarantee against the live deployment: it enrolls a
throwaway node, fires max_concurrency+1 concurrent polls (exactly
max_concurrency leases; the poll at capacity returns 204), then revokes the
node. Run it with `UW_BASE_URL` and `UNDERWRIGHT_TOKEN` set.

## Fleet onboarding with enrollment tokens (gh-657)

The board's **Fleet** pane (`/fleet`, linked from `/board`) is the guided path
from install to approved workers, without any worker or browser holding
`UNDERWRIGHT_TOKEN`:

1. **Add a worker** — the admin names the worker and its allowed job kinds and
   gets a single-node enrollment token (`uw_enroll_…`, shown once; only its
   hash is stored). MCP equivalent: `mint_node_enroll_token`.
2. **Install** — the pane renders one command per install style:
   - shell: `underwright node enroll <origin> <token>` then `underwright node up`
   - container: `docker run -e UW_ENROLL='<origin>#<token>' -v uw-x:/state ghcr.io/underwright/underwright-worker`
     (`docker build --target worker .`; ENTRYPOINT is `node up`)
   - systemd: an `EnvironmentFile` with `UW_ENROLL` + a unit running `underwright node up`
3. **Pending → approve** — the worker shows up `pending` against its token.
   Approve grants the policy chosen at mint (no device code to compare: the
   token is the binding). The node exchanges for its scoped `uw_node_…`
   credential and the row moves to `polling`.
4. **Revoke** — revoking the token rejects a pending enrollment or revokes the
   approved node (all credentials + session); its daemon is refused and exits.

`underwright node up` enrolls from `UW_ENROLL` on first boot (waiting up to
24h for approval), reuses the saved credential afterwards, and writes a
minimal workspace config when none exists. Plain `http://` origins are only
accepted for loopback unless `--allow-insecure` / `UW_ALLOW_INSECURE=1`.
Tokens are single-node: once approved they are spent; a still-pending token
may re-enroll (a restarted container that lost its device secret).

Credential model: humans use forwarded identity or a browser session whose
cookie is an HMAC derived from the admin token (never the token itself);
workers hold the enrollment token, then a per-node scoped bearer; agents on a
worker get per-job `uw_worker_…` tokens. Validate end-to-end with
`node scripts/validate-enrollment.mjs` (`--docker IMAGE` to exercise the
container).

## Fleet status, pause and drain (gh-755)

Take a node out of rotation from the control plane instead of stopping its
systemd units:

```
underwright admin fleet-status --text
underwright admin pause-node dell --reason "build freeze" --by alan
underwright admin drain-node dell --reason "kernel update" --by alan
underwright admin resume-node dell --by alan
```

The CLI calls the board at `UNDERWRIGHT_MCP_URL` with the administrator
`UNDERWRIGHT_TOKEN`. Without a URL it opens the local store. The same operations
are the admin-only MCP tools `fleet_status`, `pause_node`, `drain_node` and
`resume_node`, and buttons on the board's `/fleet` page. A node is named by id,
or by name when only one enrolled node has that name.

| State | New work | Running jobs | Use it for |
|---|---|---|---|
| `running` | Leased as usual | Continue | Normal rotation |
| `paused` | None | Finish normally | Holding a node back for a while |
| `draining` | None | Finish normally | Emptying a node before maintenance |

Pause and drain apply the same gate; the state records what you intend. Neither
kills a process. When nothing is left running, `fleet_status` shows
`drained: true` and the host is safe to stop.

While a node is paused or draining:

- The daemon stays enrolled, keeps its credential and heartbeats, and shows its
  state next to its liveness, so paused never looks like offline.
- Jobs already queued for the node wait and are leased after `resume_node`.
- `submit_node_task` skips the node, and refuses it with 409 when it is the
  explicit target. That includes `configure-node` and `update`; the pinned build
  still converges because it travels on the heartbeat.
- Mailbox dispatch gives no next task to agents named `<harness>@<node>`.

Each transition writes one audit event on the node (`paused`, `drain_started` or
`resumed`) with the actor, reason, previous state and running job ids. Pause and
drain require a reason. The actor is self-reported because administrators share
one token.

`fleet_status` also lists, for each node and workspace, whether the node is
eligible and what blocks it:

| Blocker | Fix |
|---|---|
| `missing_workspace` | Configure the workspace on the host, approve it with `set_node_policy`, or both; the detail says which |
| `missing_harness` | Install the harness on the host |
| `missing_harness_auth` | Log the harness in and mark it ready |
| `quota_exhausted` | Wait for `resets_at`, or add another harness |
| `harness_unhealthy` | Smoke job failed, quarantined, or a launch failed in the last 15 minutes |
| `paused`, `draining` | `resume_node` |
| `offline`, `stale_capabilities` | Check the daemon |
| `task_type_not_allowed` | Allow `launch-agent` in the node policy |
| `dispatch_disabled` | Enable `dispatch` in the control-plane policy |

The report is stricter than dispatch in one case: a workspace approved in the
node policy but not configured on the host is reported as `missing_workspace`,
while dispatch checks only the policy and would still lease the job. Fix the
host or the policy when you see it.

Validate with `npm run build && node scripts/validate-fleet-admin.mjs`.

## Poll-loop error resilience (gh-379)

The poll loop treats HTTP error responses (`status >= 400`, other than the
re-auth pair 401/409) as errors, not empty polls: it logs
`node.poll outcome=error status=<n>` to the daemon telemetry file and backs off
exponentially with jitter (1 s doubling, `retry-after` honoured) before
re-polling. A healthy response — job or held-empty 204 — resets the backoff,
and a 204 re-polls immediately with no added delay. Before this, a store-stall
500 or load-shedding 429 (whose body is empty) was misclassified as an empty
poll and the loop hot-spun at ~10 polls/s/slot — 442k polls/day storms hitting
the control plane hardest exactly when it was already failing.

Validate a deployed daemon with:

```
node scripts/validate-gh-379.mjs
```

## Operator runbook

### Before enrolling: check what already exists

`underwright node status` prints the stored credential's node_id and expiry.
If it shows a live credential, do **not** re-enroll — `underwright node run`
is all that is needed. Re-enrolling with an existing credential creates a
duplicate node row on the board; if a stray enrollment is created anyway,
reject it (`reject_node_enrollment`) or let its code expire rather than
approving it.

### Bring a node up

```
underwright node enroll --url http://<tailnet-ip>:8741 --name <name> --allow-insecure
# compare code printed → administrator approves within 10 minutes
underwright node config init --force --workspace=home=$HOME --workspace=underwright=$HOME/code/underwright
underwright node config set concurrency <N>
underwright node config attest --smoke                      # prove each harness end-to-end
underwright node config set-auth <h> ready --quota exhausted --resets "<ISO>"  # quota-capped seats
underwright node config validate
underwright node run --config ~/.config/underwright/node-executors.json
```

### Browserless harness authentication (gh-723)

Ubuntu Server and other headless nodes have no local browser. After installing
harnesses, authenticate the selected seats with the packaged installer's
browserless mode from an interactive SSH session:

```bash
bash /path/to/underwright/scripts/install-agents.sh auth --device-auth --agents codex,claude,copilot
```

`--headless-auth` is an alias. Omitting the flag preserves the legacy
browser-first behavior; `--browser-auth` selects that behavior explicitly. The
script never reads, prints, persists, or copies a token or API key. It launches
only the vendor's own authentication command and reports whether that command
returned successfully.

`--device-auth` means "no browser is required on this host", not that every
vendor implements RFC 8628. The current per-vendor paths are:

| Harness | Browserless path |
|---|---|
| Codex | `codex login --device-auth` (enable device-code sign-in in ChatGPT security settings if prompted) |
| Claude | paste-code flow: the CLI prints a URL, open it on a trusted device, and paste the code back on the node |
| Antigravity | `agy login --no-browser` |
| Kimi | `kimi login` (native device-code flow) |
| Grok | `grok login --device-auth` |
| Cursor | `NO_OPEN_BROWSER=1 agent login` |
| Kilo account | `kilo account login --device` |
| Copilot | `copilot login --device-code` |
| OpenCode | provider-dependent; choose a device/headless or API-key method, for example `opencode auth login openai --method chatgpt-headless` |
| Cline | provider-dependent; choose a BYOK/API-key option in `cline auth` — there is no universal device-code login |
| Command Code | `COMMAND_CODE_API_KEY` only in browserless mode; the installer fails clearly when it is unset rather than launching a browser flow |
| Perplexity pplx / perplexity-agent | `PERPLEXITY_API_KEY` or the vendor CLI's own key prompt; no device-code flow |

Antigravity has one current credential-storage caveat: `agy` selects its
file-based token store when it detects `SSH_CONNECTION`, while a `systemd`
service normally does not have that variable. The result can be confusing —
the same user is authenticated over SSH, but a daemon-spawned `agy` falls back
to the desktop keyring path and reports `authentication required`. Until the
vendor exposes an explicit headless credential mode, keep the remote-session
marker scoped to `agy` with a small wrapper and point the node harness's
`executable` at that wrapper:

```sh
#!/bin/sh
export SSH_CONNECTION="127.0.0.1 0 127.0.0.1 22"
exec "$HOME/.local/bin/agy" "$@"
```

Do not export the marker into every node job; it is only a workaround for
`agy`'s storage-backend selection. Keep `~/.gemini` private (the vendor already
writes its token files user-only), then prove the configured harness end to end
with `node config attest --smoke`.

For vendors that store credentials after the one-time login, the node service
uses those credentials normally. For environment-variable-only authentication,
the long-running daemon must receive the variable itself: add the variable
*name* to `envAllow` in `node-executors.json` (for example
`"envAllow": ["COMMAND_CODE_API_KEY", "PERPLEXITY_API_KEY"]`) and provide the
secret through the service environment, such as a user-owned `EnvironmentFile`
outside the repository with mode `0600` for a `systemd --user` service. Do not
commit the value or paste it into a job prompt. Restart the node service after
changing its environment, then prove the configured harness end to end:

```bash
underwright node config attest --smoke --harness <id>
```

### Readiness means proven (gh-288)

`node config attest --smoke` runs one lightweight unattended job per installed
harness through its *configured* argv and env (`envAllow`), in a scratch dir:
the prompt asks the agent to write `uw-smoke.txt`. Only a harness that actually
wrote the file is attested `ready`. A failure is recorded on the inventory entry
as `smoke: {ok:false, kind, detail, at}` and demotes it: `auth` → `missing`,
`billing`/`rate_limit` → quota `exhausted` (with a parsed reset when the error
names one), anything else (`config`, `other`, `aborted`) → `unknown`. Narrow
with `--harness ID` (repeatable); `--timeout SECS` bounds each job (default 180).

The control plane never routes `launch-agent` to a harness whose last smoke
failed for a non-quota reason, and the board's Providers row shows the failure
as an issue (`smoke failed on <node>: …`) alongside `proven`/`smoke_failed`
counts — config breakage appears before any real job burns on it.

`set-auth <h> ready` refuses to promote a harness without a passing smoke;
`--unproven` overrides (quota-only updates on an already-ready harness pass).

**Unattended args.** `config init` writes args that let each native CLI use
tools with nobody at the terminal; `config validate` (and `node run`) warn when
a hand-edited entry lacks them:

| Harness | Args | Why |
|---|---|---|
| claude | `-p --dangerously-skip-permissions` | `-p` alone refuses every tool call (`--permission-mode bypassPermissions` also accepted) |
| copilot | `-p --allow-all-tools` | tool calls otherwise need interactive approval |
| grok | `--permission-mode bypassPermissions --single` | current Grok CLI otherwise blocks tool writes pending approval |
| command-code (`cmdc`) | `-t --yolo --print` | print mode alone withholds tool use |
| cursor (`agent`) | `-p --force --trust` | `--force` alone still prompts to trust the job worktree |
| devin | `--permission-mode dangerous --respect-workspace-trust false --print` | non-interactive worktrees must bypass the trust prompt and permission gate |
| cline | `--yolo` | unsupervised runs; `--auto-approve true` is also accepted |
| muse | `exec --yolo` | headless `exec` still asks for approval without `--yolo` |
| genie | `exec --dangerously-bypass-approvals-and-sandbox` | headless `exec` keeps the sandbox and approval prompts without this flag |
| omni-routed (codex, kimi, agy, opencode, pi …) | `run --harness <name> -p` | omnigent applies its own unattended policy |

Native Devin launches insert `--` before the prompt (the config may override
with `promptSep`). Smoke attestation uses the same separator, so a config that
merely starts Devin but cannot operate in an untrusted scratch directory is
demoted instead of reported ready.

To fix a node whose jobs fail with tool-permission refusals: correct the
harness args (`node config remove harnesses claude && node config add harness
claude --exec claude -p --dangerously-skip-permissions`), then
`node config attest --smoke --harness claude`. The daemon re-sends capabilities
on its next refresh. Against a control plane that predates the `smoke` field
the daemon re-sends capabilities without it (the demotion is already folded
into `auth_status`/`quota`).

Prefer **tailnet addresses over LAN IPs** for `--url`: tailnet reachability
survives subnet changes, WSL2 NAT quirks, and network moves; a LAN IP that
worked at setup can silently stop routing later. For always-on, install the
user unit once the manual run is healthy (`underwright service install`).

### Recovery

| Symptom | Cause | Action |
|---|---|---|
| `node daemon already running` | Daemon healthy | Nothing — it is working |
| Offline for a while, comes back | Session expired | Nothing — the daemon re-authenticates in place (gh-110); heartbeats resume |
| `state: revoked` on the board | Credential invalidated | Revocation is terminal — re-enroll from scratch |
| Inactive/dead systemd unit | Restart limit hit or stopped | `systemctl --user reset-failed underwright-node && systemctl --user restart underwright-node` |
| `fetch failed` on enroll | Wrong/unreachable URL | Use the tailnet IP of the board host |

### Verify on the board

Node row shows `approved`, a live `session_expires_at`, fresh
`capabilities_observed_at`, `current_slots` vs `max_concurrency`, and the
expected harness list with `auth_status`/`quota` per seat.
