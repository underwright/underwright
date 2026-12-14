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
