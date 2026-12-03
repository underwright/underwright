# Node process reconciliation (gh-299)

Agent processes can outlive the jobs that created them — daemon restarts,
control-plane stalls, and harness crashes all leak process groups and terminal
sessions. The node daemon owns job→process reconciliation regardless of what
any provider does.

## Design: dry-run first

Reconciliation always classifies, audits, and emits metrics. **Signals are
only sent in enforce mode**, which is opt-in:

| env | default | meaning |
| --- | --- | --- |
| `UNDERWRIGHT_REAP_MODE` | `dry-run` | `dry-run` = report only; `enforce` = actually signal |
| `UNDERWRIGHT_REAP_GRACE_MS` | 900000 (15m) | bounded grace before an orphan is reaped |
| `UNDERWRIGHT_REAP_KILL_GRACE_MS` | 5000 | TERM→KILL escalation delay |
| `UNDERWRIGHT_REAP_HUNG_MS` | 60000 | signaled-but-alive past this = hung |
| `UNDERWRIGHT_RECONCILE_MS` | 60000 | periodic pass interval |

Rollback: unset `UNDERWRIGHT_REAP_MODE` (or set it to `dry-run`) and restart
the daemon — no signals are ever sent, everything else (classification,
telemetry, metrics) keeps running. There is no schema state to roll back; the
journal is a local receipt directory and the read-only status endpoint is
additive.

## What is journaled

Every `launch-agent`/script attempt records durably (`<statedir>/attempts/`):
job id, attempt id, kind, executor (harness/script/installer key), workspace,
cwd, child pid, `/proc` starttime, spawn time, process-group id, posix session
id (the terminal/session handle), and the provider session/conversation id
when one is harvested from the output (`omnigent session: …`, claude
`session_id`).

## Lifecycle

1. **Startup, before accepting new work**: interrupted in-flight attempts
   (phase `started`, daemon died) are identity-validated (pid + starttime) and
   killed immediately — the board replays the lease, and a survivor would
   duplicate side effects. Then a full reconciliation pass classifies every
   remaining journal entry against live `/proc` state and board job state
   (`GET /nodes/v1/jobs/{id}/status`, token-only, read-only, owning node only).
2. **Periodic passes** (default 60s) repeat the classification while the
   daemon runs.

Classifications: `active` (daemon executing or board-live), `orphaned`
(process outlived its job, or board says finished/failed/expired/unknown),
`zombie` (defunct — counted, never signaled), `hung` (signaled but alive past
the hung threshold — escalated, distinct state), `dead`, `reaped`, `unknown`
(board unreachable or inspect failure — **never reaped**).

## Safety rules

- **No blind pid kills.** Identity is re-validated (`/proc` starttime)
  immediately before every signal. A mismatch emits `reap.pid_reuse_avoided`
  and nothing is signaled. Leader-dead process groups (leaked grandchildren,
  the common terminal-session leak) are detected by group membership scan and
  revalidated before signaling; the residual risk window is documented and
  covered by the dry-run audit trail.
- **Bounded grace.** Orphans younger than the grace period are only marked.
- **Board unreachable = no reaping.** Control-plane restart is indistinguishable
  from a network partition, so nothing is reaped until the board answers again.
- **Failures are visible and retried.** Inspect/signal failures increment
  `reap.attempts` and record `reap.last_error` on the journal entry; the entry
  is never silently dropped.
- **Hung escalation.** A process still alive past the hung threshold after
  SIGTERM is classified `hung` with a `reap.hung_escalated` event — operators
  see it rather than processes accumulating silently.

## Metrics

Every pass emits a `process.metrics` telemetry event with counts by
classification, a `by_executor` breakdown, and job ids. The latest snapshot is
also attested in the capabilities inventory as `process_metrics` (counts by
node, harness/executor, job), so the control plane can fleet-watch orphan
accumulation.

## Validation

`node scripts/validate-gh-299.mjs` — positive cases (enforce-mode reap after
grace, dry-run no-signal, leader-dead group leak detection, metrics shape) and
negative cases (board-active untouched, board-unreachable no-reap, pid-reuse
protection) against real spawned process groups.
