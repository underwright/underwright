# Metewright capacity integration boundary

Status: target architecture · 2026-12-03

Metewright is the standalone capacity-intelligence service. Underwright is
the orchestrator. This document is the integration boundary between them: it
exists so Underwright does not grow a second, weaker copy of Metewright's
capacity model, and so Metewright does not grow orchestration behavior.

The current Underwright implementation still contains the pre-Metewright
machinery described in `process-flow.md` and `node-daemon.md`: attested quota
state, passive failure classification, `provider_quota` marks, seat failover,
and static cost tiers. Treat those as compatibility and degraded-mode behavior
until the adapter exists — not as the long-term capacity system of record.

## Ownership matrix

| Concern | Owner | Integration rule |
|---|---|---|
| Task state, claims, dependencies, review gates, retries, escalation | **Underwright** | Metewright never marks work failed, blocked, retryable, or complete. |
| Node/workspace topology and which node may run which harness | **Underwright** | Metewright may receive sanitized topology facts, but node policy remains authoritative in Underwright. |
| Harness execution, transcripts, session lifecycle, local credentials | **Omnigent / node executor** | Neither Underwright nor Metewright becomes a credential store. |
| Capacity identity: provider/account/seat, facts, inference, unknowns | **Metewright** | Underwright consumes snapshots; it does not redefine their semantics. |
| Active quota probes, probe scheduling, collector health, reset inference | **Metewright** | Underwright keeps smoke/readiness probes; quota-specific collection moves out. |
| Capacity prediction, burn-rate, confidence, stale/unknown handling | **Metewright** | Underwright routes using returned confidence; it does not implement its own predictor. |
| Allocation leases and allocation-id consumption records | **Metewright** | Underwright carries the id through dispatch/execution and reports terminal use. |
| Per-task token/cost rollup, retry overhead, quality/value analysis | **Underwright** | Underwright joins its task/job/outcome data to Metewright consumption by allocation id. |
| Failure response: requeue, failover, cooldown, alternate harness | **Underwright** | Failure observations are reported to Metewright; the orchestration decision stays here. |

## Identity and topology discipline

Metewright's logical capacity identity is `(provider, account, seat)`. It is
not a machine name, a harness process, a filesystem path, or a credential
identifier. Underwright must preserve that separation:

- `harness` is an executable/product integration (`claude`, `codex`, `kimi`,
  `devin`, …). It is not automatically a provider account.
- `UW_SEAT` is the logical seat name when present. It is suitable input to a
  Metewright identity mapping after sanitization.
- `CODEX_HOME` and similar paths are local credential/config locations. They
  are never capacity identity and must never be posted to Metewright. A local
  adapter may use the basename only as an operator-approved seat alias.
- A node is topology: where a seat can be observed or consumed. A seat may be
  usable from several nodes; a node may host several seats.
- Topology records should name sanitized `(node, harness, roles)` facts such
  as `observer` and `consumer`, matching Metewright's snapshot topology model.
  They must not carry raw environment variables, credential paths, token
  values, cookie names, account emails, or secret identifiers.

This distinction matters because allocation is a two-sided placement problem:
Metewright ranks capacity, while Underwright knows which nodes can actually
consume that capacity. A pick request must therefore include topology
constraints; otherwise Metewright can choose an excellent seat that no
currently eligible node can use.

## Target dispatch sequence

1. **Topology and readiness input.** Nodes continue to attest installed
   harnesses, auth/readiness state, workspace support, and concurrency to
   Underwright. The Metewright adapter publishes sanitized topology facts to
   Metewright. Quota state inside node inventory becomes input/fallback data,
   not the capacity source of truth.

2. **Pre-flight pick.** Before forming a `launch-agent` job, Underwright asks
   Metewright `POST /v1/pick` with:
   - candidate harness/provider classes and capability requirements,
   - estimated cost/size/duration when known,
   - topology constraints derived from the polling node and workspace policy,
   - whether unknown/stale capacity is admissible under the active policy.

   Metewright returns ranked candidates with provenance, freshness,
   confidence, and optionally a short-lived allocation lease carrying a stable
   `allocation_id`.

3. **Launch with the allocation id.** When Underwright accepts a lease, the
   formed job carries `allocation_id` as coordination metadata. The node-local
   executor uses local configuration to select the actual credential/seat.
   The id may be exposed to the worker as non-secret metadata (for example
   `UW_ALLOCATION_ID`) so Omnigent/session usage and finish metadata can be
   joined without embedding provider credentials in the job.

4. **Usage/consumption report.** The executor usage capture path (gh-404)
   remains Underwright's per-task cost input. The adapter also reports actual
   consumption to Metewright against `allocation_id`: input/output/cache token
   detail where available, cost estimate, model, duration, and zero consumption
   for an allocation that failed before burning capacity. No transcript items,
   prompt bodies, diffs, source, or raw harness envelopes cross into either
   control plane.

5. **Outcome join.** Underwright keeps task outcome, review result, retry
   count, evidence, and quality signals. Metewright keeps consumption by
   allocation id. Value analysis joins the two datasets on `allocation_id`;
   neither system needs to own the other's job.

6. **Lease closeout.** Completed, failed, cancelled, or never-launched
   allocations are released or reported terminal promptly. Lease expiry is the
   backstop for node death; it is not the normal closeout path.

## Observation feedback loop

Passive execution failures are facts Metewright should learn from. The adapter
posts sanitized observations after classification, with idempotency keys derived
from the Underwright job/attempt id. The observation identifies the logical
seat when known and separately identifies the reporting node/harness.

Current Underwright failure buckets are too coarse for direct export. The
adapter must split them using explicit patterns before posting:

| Underwright signal today | Metewright observation class | Notes |
|---|---|---|
| `hit your 5-hour limit`, `usage limit`, `quota exceeded`, `resets …` | `quota_exhaustion` | Subscription/window quota; include parsed reset time when present. |
| HTTP `429`, `too many requests`, provider rate-limit text without subscription-window evidence | `provider_rate_limit` | Do not conflate with quota exhaustion; reset semantics differ. |
| `out of credits`, `insufficient_quota` billing surfaces, payment/billing failures | `billing_credits` | Credits/billing are a separate capacity class. |
| `401`, unauthorized, invalid key, authentication failure | `auth_expiry` | Report state only; never report the credential. |
| missing executable/package, unknown option, bad local args | `misconfiguration` | Usually node topology/readiness rather than capacity. |
| abort/timeout/outcome unknown | `abort_timeout` | Useful reliability fact, but not proof of capacity exhaustion. |
| otherwise unclassified | `unknown` or `provider_error` | Unknown is valid; do not fabricate certainty. |

Reset-passage recovery, conflicting-source precedence, stale expiry, and clock
skew are Metewright derivation rules. Underwright should not duplicate them in
dispatch. Underwright may keep its existing reactive cooldown/failover as a
local safety behavior, but should also post the observation so the next pick
is informed.

## Migration posture for existing Underwright mechanisms

- **Node-attested `quota.state`/`resets_at`:** retained as fallback input and
  operator attestation. When Metewright is enabled, the adapter translates
  fresh Metewright snapshots into the existing dispatch gate rather than
  treating node attestation as authoritative capacity intelligence.
- **`provider_quota` and seat failover:** retained as orchestration safety
  state. Seat-keyed rows are compatibility marks, not a competing inventory.
  Future marks should carry or reference allocation/observation ids where
  available.
- **Smoke/readiness probes:** stay in Underwright because they validate that a
  configured node can execute a harness. They are not a substitute for quota
  collection and should not evolve into active capacity polling.
- **Quota/capacity probes:** belong to Metewright collectors. gh-300's probe
  governance requirements (cache, singleflight, concurrency caps, backoff,
  load shedding, telemetry) apply there. Underwright only consumes collector
  health/freshness.
- **Static cost tiers:** remain a degraded-mode policy. Dynamic capacity,
  confidence, and observed consumption should come from Metewright rather
  than being embedded as increasingly complex tables in Underwright policy.
- **Job heartbeat usage telemetry (gh-120):** remains execution telemetry for
  liveness, stall detection, and partial spend preservation. It can feed the
  adapter, but the board does not become the capacity journal.
- **Quota-as-retryable behavior (gh-248):** remains Underwright policy. The
  adjustment is classification and feedback: detect capacity failure, report
  it to Metewright, then let Underwright decide retry/failover using both
  orchestration state and Metewright's current pick/forecast.

## Degraded mode and cold start

Metewright must not become a single point of failure that freezes the fleet.
If the service is unreachable or returns only unknown/stale data, Underwright
operates in an explicit degraded mode:

1. use existing node readiness/smoke attestation and local policy;
2. use static harness ordering/cost tiers and conservative concurrency;
3. continue passive failure classification, cooldown, and failover;
4. surface adapter health separately from harness health;
5. do not silently present stale capacity as fresh.

Unknown is not the same as available. Policy decides whether unknown capacity
is admissible for low-risk work, but the decision must be recorded as policy
rather than hidden inside the adapter.

## Security boundary

The integration does not weaken ADR-0011:

- vendor credentials and OAuth tokens stay on the node or in the harness-local
  collector environment;
- job specs continue to name capabilities, not executable credential paths;
- allocation ids are opaque join keys, not account identifiers;
- observations and consumption reports contain sanitized metadata only;
- prompts, transcripts, source, diffs, raw env, cookies, tokens, and secret
  values are never valid observation payload fields;
- redaction happens before persistence in Underwright and before export to
  Metewright.

## Implementation seams, deliberately not built here

The live adapter should land only after Metewright's core API and observation
contract exist. The expected Underwright seams are:

1. a configured `capacity` adapter client with service URL, timeout, and
   degraded-mode policy;
2. a sanitizer/mapper from node inventory and seat policy into logical
   provider/account/seat plus topology facts;
3. a pre-dispatch `pick` call inside pull-through matching, bounded so it
   cannot starve the poll loop;
4. allocation-id propagation through job spec, worker env, executor metadata,
   finish metadata, and usage evidence;
5. an observation reporter fed by the existing failure classifier, after the
   classifier is split as shown above;
6. tests using a fake Metewright service, including unavailable, stale,
   unknown, conflicting, lease-expiry, and zero-consumption cases.
