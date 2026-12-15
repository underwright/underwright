# Metewright capacity adapter

Underwright can consume Metewright fleet-capacity evidence as an advisory input
to dispatch. The integration is deliberately asymmetric:

- **Metewright owns capacity facts**: provider/account/seat identity, observed
  state, reset time, provenance, freshness, and failure observations.
- **Underwright owns orchestration**: tasks, workspace policy, node topology,
  dispatch order, retry, failover, leases, and completion evidence.

Metewright is never a hard dependency of dispatch. If it is absent, disabled,
unreachable, stale, or has only unknown evidence for a seat, Underwright keeps
its existing readiness and local provider-quota behavior. That is the explicit
degraded mode; there is no separate fail-closed path.

## Capacity provider seam (gh-556)

Dispatch, the quota gate, and seat inventory read capacity through a single
`CapacityProvider` interface (`src/capacity.ts`):

- `seatAvailability(provider, account, seat)` — usable / constrained / unknown,
  with provenance and confidence;
- `quotaWindows(seat)` — observed windows with remaining units and reset times;
- `allocationLease(task, seat)` — the gh-412 allocation-id join contract
  (`uw-alloc:<task-id>`), plus the logical seat identity;
- `quotaOverlay` / `applyToCapabilities` — the coarse per-harness gate the
  dispatch quota check consumes.

Every fact carries `provenance` (implementation id + concrete source channel)
and `freshness`/`confidence`. Store-specific SQL stays in the store: providers
receive a `CapacitySnapshot` of already-queried rows, so the SQLite and
Postgres backends share one capacity code path.

Selection is by policy:

```json
{ "capacity": { "provider": "metewright" } }
```

- `metewright` (default when `capacity.metewright.enabled = true`) implements
  the interface with the polled fleet status plus pushed `seat_states` /
  `seat_quota_windows` evidence described below.
- `local` reads only Underwright's own job-result evidence: `provider_quota`
  marks, the spent-seat-roster rule, and `dispatcher.billing_daily_caps`.
- An unregistered value fails closed at config load (`loadPolicy`) and at
  provider resolution — dispatch never silently continues on an unvalidated
  capacity plane.

Metewright-specific mapping (failure taxonomy, headless probes, reset-window
derivation) stays inside the Metewright provider; callers only see the
interface.


## Configuration

The adapter is configured on the shared control plane only:

```json
{
  "capacity": {
    "metewright": {
      "enabled": true,
      "url": "http://127.0.0.1:8377",
      "stale_after_minutes": 30,
      "read_token_env": "METEWRIGHT_READ_TOKEN",
      "write_token_env": "METEWRIGHT_WRITE_TOKEN",
      "refresh_seconds": 30,
      "timeout_ms": 750,
      "cache_max_age_ms": 90000,
      "seats": {
        "codex": [
          { "provider": "codex", "account": "work", "seat": "primary" }
        ],
        "claude": [
          { "provider": "claude", "account": null, "seat": "main" }
        ]
      }
    }
  }
}
```

`read_token_env` and `write_token_env` name environment variables; token values
must not be written to policy. The control plane polls `GET /v1/status` at the
configured cadence and keeps only the bounded current fleet rows in memory.
Synchronous SQLite dispatch therefore never performs network I/O in its hot
path.

`url` is optional (gh-516). Without it, no polling or remote failure posts
happen, but `enabled: true` still activates the push channel: `seat_state`
observations ingested via `POST /v1/observations` (for example from
`metewright ship`) land in `seat_states`, and the freshest row per seat folds
into the same quota gate through `seatGate()` in `src/metewright-adapter.ts`.
`stale_after_minutes` (default 30) is the freshness budget for that pushed
evidence — older rows never gate, which is the same explicit degraded mode as
an unreachable poll target. Every accepted observation is also journaled to
`observation_journal` (deduped on `observation_id`/`idempotency_key`), and a
classified job failure is journaled through the same path as a schema-valid
`failure_observation` (`uw-failure:{jobId}:{class}` key) — a durable local
copy whether or not a remote endpoint exists.

`seats` is the logical-identity mapping. The key is the Underwright harness id;
each entry names the Metewright `(provider, account, seat)` triple. When no
entry exists for a harness, rows whose Metewright provider equals the harness
id are used. Node names, hostnames, credential paths, and harness installation
state are topology and remain outside Metewright identity.

## Dispatch translation

Fresh Metewright rows translate into the existing harness capability quota
contract before `quotaAllows()` runs:

- any fresh `available` or `constrained` seat makes the mapped harness
  consumable;
- otherwise every fresh row for the harness must be `exhausted`, `expired`,
  or `disabled` before the gate closes as `quota.state = "exhausted"` with
  the nearest future `resets_at` when one is known; mixed blocking+unknown
  evidence is unknown and does not hard-stop dispatch;
- fresh positive evidence can clear an older exhausted compatibility mark;
  a newer local failure is not erased before it has had a chance to reach
  Metewright;
- `unknown` rows produce no overlay;
- rows past `freshness.stale_after` produce no overlay;
- an unreachable Metewright or expired adapter cache produces no overlay.

Because translation reuses `quotaAllows()`, reset passage naturally reopens
the gate. Positive evidence is never invented merely because a reset elapsed.

### Return-to-rotation ETAs (gh-566)

A `seat_state` observation may carry `facts.returns_at` (+ optional
`facts.confidence`) — Metewright's estimate of when a down seat rejoins
rotation. Estimates persist in `seat_return_estimates` beside `seat_states`:

- a down seat with a future ETA emits `seat.returning`; a live report clears
  the estimate and emits `seat.returned`;
- while the ETA is future it joins the seat gate's reset pool;
- a task that can't match any harness parks in `dispatch_deferrals` (reason
  `seat_return:<harness> …`) until the earliest ETA for the harness it would
  have taken — deferred, not failed or re-polled;
- an early live report releases the deferral immediately; a revised estimate
  rewrites `defer_until`; ETA passage alone retires the dead-seat evidence
  (Metewright's own reset-passage rule) so dispatch probes the seat once;
- `board().seats` exposes `state`, `returns_at`, and `confidence` per seat.

## Failure feedback

When an execution failure has a provider/capacity-relevant classification,
Underwright posts a sanitized `metewright.observation.v1` observation to
`POST /v1/observations` in the background. Ordinary unclassified task or
executor failures (`other` with no provider-error signature) are not exported
as capacity evidence. The observation:

- uses `provenance.kind = "observed-failure"` and
  `source = "underwright-adapter"`;
- uses `signal.type = "failure_observation"` with `unit` and `window` null;
- carries a stable idempotency key derived from job and attempt identity:
  `underwright/failure/<job-id>/<attempt-id>`;
- uses the job finish time as `observed_at` when available, so retry payloads
  remain deterministic;
- includes only a fixed allowlist of canonical provider-error signatures in
  `redacted_excerpt` — never arbitrary result text, prompts, transcripts,
  source, diffs, raw environment, credentials, credential paths, account
  email addresses, or bearer tokens.

The taxonomy is refined before export. A provider HTTP 429/rate ceiling is
`rate_limited`; subscription/window exhaustion language such as a hit usage
limit is `quota_exhausted`. Billing, auth, configuration, abort/timeout,
provider-error, and unknown classes map onto the corresponding Metewright
failure classes.

Posting is best-effort by design. Failure export must not change completion
semantics, block a transaction, or turn a Metewright outage into orchestrator
downtime; failures are logged on the control plane.

## Boundary for other consumers

Metewright remains orchestrator-neutral. A second consumer can integrate with
the same pattern without importing Underwright concepts:

1. poll `/v1/status` or query `/v1/availability` for the logical seat triples it
   understands;
2. honor `state`, `reset_at`, `provenance`, and `freshness` exactly as data;
3. treat unreachable service, stale rows, and `unknown` as “no advisory
   evidence”, never as proof that capacity is either available or exhausted;
4. report factual execution failures as schema-valid `failure_observation`
   observations with emitter-stable idempotency keys;
5. keep local task/resource policy and credential topology inside the consumer.

Underwright's adapter is one implementation of that pattern. It does not make
Metewright aware of Underwright tasks, leases, workspaces, or node execution.
