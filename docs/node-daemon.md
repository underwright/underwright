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
underwright node config set-auth <harness> ready            # per harness
underwright node config set-auth <h> ready --quota exhausted --resets "<ISO>"  # quota-capped seats
underwright node config validate
underwright node run --config ~/.config/underwright/node-executors.json
```

Prefer **tailnet addresses over LAN IPs** for `--url`: tailnet reachability
survives subnet changes, WSL2 NAT quirks, and network moves; a LAN IP that
worked at setup can silently stop routing later. For always-on, install the
user unit once the manual run is healthy (`underwright service install`).

### Control-plane failover (gh-271)

A node may know an **ordered list** of control-plane origins that share one
store (e.g. two `serve` processes on the same Postgres). The node token is
stored centrally, so it works against any of them — failover is endpoint
routing, not re-enrollment.

```
underwright node enroll --url http://cp-a:8741 --url http://cp-b:8741 --allow-insecure   # or --url a,b
underwright node origins                                   # persisted vs effective list
underwright node origins set http://cp-a:8741,http://cp-b:8741   # existing node: no re-enroll
UNDERWRIGHT_NODE_URLS=http://cp-b:8741 underwright node run --config ...   # one-off override
```

Precedence: `node run --url` > `UNDERWRIGHT_NODE_URLS` > credential `urls` >
credential `url`. A credential with only `url` (every pre-gh-271 node) works
unchanged. The list is capped at 8 and every entry must satisfy the node's
transport policy (an HTTPS-enrolled node cannot be pointed at HTTP).

On connection refused/reset/timeout or `502/503/504` the daemon rotates to the
next origin after a short jitter; once every origin has failed it backs off
exponentially with jitter (≤30s) and **keeps running** — it logs
`all N control-plane origin(s) unavailable ... staying up` instead of exiting,
so systemd no longer crash-loops when the leader dies. Sessions, job leases
and attempts live in the shared store, so an in-flight job finishes through
the surviving origin. `401/409` are not failover statuses: a revoked or
invalid token is rejected by every origin.

Boundary (ADR-0015 / #277): OSS carries only this seam — the ordered list and
rotate-on-unreachable/503. Leader lookup, redirects and HA election belong to
underwright-pro.

Post-deploy validation: `npm run build && node scripts/validate-gh-271.mjs`
(set `UW_VALIDATE_ORIGINS=https://a,https://b` to also probe deployed origins).

### Recovery

| Symptom | Cause | Action |
|---|---|---|
| `node daemon already running` | Daemon healthy | Nothing — it is working |
| Offline for a while, comes back | Session expired | Nothing — the daemon re-authenticates in place (gh-110); heartbeats resume |
| `state: revoked` on the board | Credential invalidated | Revocation is terminal — re-enroll from scratch |
| Inactive/dead systemd unit | Restart limit hit or stopped | `systemctl --user reset-failed underwright-node && systemctl --user restart underwright-node` |
| `fetch failed` on enroll | Wrong/unreachable URL | Use the tailnet IP of the board host |
| `all N control-plane origin(s) unavailable ... staying up` | Every origin down | Nothing on the node — restore a control plane; add a second origin with `node origins set` |

### Verify on the board

Node row shows `approved`, a live `session_expires_at`, fresh
`capabilities_observed_at`, `current_slots` vs `max_concurrency`, and the
expected harness list with `auth_status`/`quota` per seat.
