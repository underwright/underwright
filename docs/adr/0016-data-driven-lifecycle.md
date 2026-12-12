# ADR-0016: Data-driven SDLC lifecycle

Status: proposed · 2026-12-12 · Tracks: #366

## Context

The task lifecycle is half policy and half procedure. Policy already drives
DoR/DoD evidence, grooming, dispatch ordering, model routing, rubrics and
budgets. The core state machine is hand-written in
`SqliteStore`/`PgStore`: statuses `open | claimed | in_review | blocked | done`,
claim/complete gating, dependency unblocking, review independence, lease
expiry, in_review reconciliation and the job-finish side effects. Two
backends copy that logic, and nothing can answer "what stage is this task
in, what may happen next, and why not?" without reading code.
`docs/process-flow.md` described a `src/lifecycle.ts` state machine with
design/verify/reproduction pipelines that did not exist.

We want lifecycle stages, transitions, gates and effects as versioned data.
Task types should get their own pipelines without code changes. The runtime
must expose stage, next transitions, unmet gates and side-effect status as
queryable data. And none of this may weaken evidence-gated done (ADR-0003),
claims and leases (ADR-0004), or SQLite/Postgres parity (ADR-0002).

## Options

| | A. Declarative state machine | B. Rules engine | C. Hybrid interpreter (chosen) |
|---|---|---|---|
| Shape | States + transitions + named guards, all in policy | Condition → action rules (JSON-logic / CEL / Rego) evaluated on every mutation | Fixed stage set + built-in transitions as data; policy adds named, typed gates per task type |
| Expressiveness | High: new stages, arbitrary edges | Highest: anything the expression language allows | Bounded: closed gate/effect vocabulary, flat AND-of-OR conditions |
| Safety | Policy could delete the evidence gate or add an edge into `done` | Policy is effectively code; hard to audit; injection and perf risks | Pipelines are **additive only** and cannot remove the claim, dependency, evidence or DoD invariants |
| Migration | New stages need a `tasks.status` migration, dashboards, sweepers and outbox consumers | Every existing check must be re-expressed as rules on day one | None. Stages unchanged; the built-in lifecycle *is* today's behaviour |
| Parity risk | Two interpreters over a richer model | Expression engine semantics on both backends | One pure evaluator; stores only build a snapshot |
| Testability | Medium | Low (combinatorial) | High: the evaluator verdict is asserted equal to the store's outcome |

A general state machine (A) is the long-term shape. Shipping it first would
mean migrating every status consumer at once, and would let a policy typo
remove the evidence gate. A rules engine (B) turns policy into an unsafe
scripting language, which #366 rules out explicitly. The hybrid (C) gives
per-type pipelines and full observability now, keeps the safety invariants
in code, and leaves a versioned path to A (see *Evolution*).

## Decision

### Modules

- `src/lifecycle-schema.ts` holds the **format**: `LIFECYCLE_SCHEMA_VERSION`,
  stages, the gate and effect vocabulary, `BUILTIN_LIFECYCLE`, and
  `validateLifecyclePolicy`. It has no imports, so `loadPolicy` can validate
  at load time without an import cycle.
- `src/lifecycle.ts` holds the **evaluator**. It is pure: a `LifecycleContext`
  snapshot plus policy goes in, verdicts come out. There is no SQL. Built-in
  gate predicates call the same functions the stores call (`evaluateDoR`,
  `evaluateDoD`, `groomExitGate`, `reviewIndependenceError`,
  `sweeperCompletionGate`), so the data cannot drift from enforcement.
- Both stores build the snapshot with `lifecycleContext()` using portable
  SQL only (`SELECT ... FROM tasks/events`). Parity holds by construction,
  and `test/lifecycle.test.ts` checks it on both backends.

### Built-in lifecycle (today's behaviour as data)

Stages: `open, claimed, in_review, blocked, done`. Transitions, with gates
listed in the order the store checks them, so the first unmet gate is the
error the store returns:

| id | from → to | trigger | gates | effects |
|---|---|---|---|---|
| claim | open/claimed/in_review/blocked → claimed | `claim_task` | not_done, lease_available, deps_satisfied, dor_ready, review_independent (review tasks) | audit, lock_ownership_paths |
| release | * → open | `release_task` | claim_held_by_actor | audit, release_claim, dispatch_next |
| complete | open/claimed/in_review/blocked → done | `complete_task` | not_claimed_by_other, acs_proven, evidence_present, sweeper_close_out (sweeper), groom_exit (groom), dod | audit, release_claim, notify_watchers, unblock_dependents, spawn_rubric_review, dispatch_next, notify_human |
| submit_review | open/claimed/blocked/done → in_review | `set_status(in_review)` | delivered | audit, notify_watchers, unblock_dependents |
| block | open/claimed/in_review/done → blocked | `set_status(blocked)` | (none) | audit, notify_watchers |
| reopen | blocked → open | `reopen_task` | deps_satisfied, stored_blocked | audit, notify_watchers, post_note |
| dep_reopen | blocked → open | unblock_dependents | deps_satisfied, dep_reopen_enabled | audit, notify_watchers, post_note |
| reconcile | in_review → blocked | `reconcile_in_review` | unclaimed, undelivered | audit, notify_watchers |
| lease_expiry | claimed → open | lease sweeper | lease_expired | audit, release_claim, notify_watchers, notify_human |
| force_open / force_done | … → open / done | operator / GitHub sync | (none, by design) | audit, notify_watchers(, unblock_dependents) |

`claim` lists `claimed` as a source on purpose: a holder may re-claim, and
anyone may take over an expired lease. No other transition is a self-loop.

### Policy format (`lifecycle`, schema v1)

```json
"lifecycle": {
  "version": 1,
  "enabled": true,
  "pipelines": {
    "bug": {
      "desc": "bugs need a repro before claim and a passing smoke test before done",
      "groom": true,
      "transitions": {
        "claim":    { "require": [{ "gate": "artifact", "kind": "spec", "desc": "attach a reproduction spec" }] },
        "complete": { "require": [
          { "gate": "evidence_kind", "kind": "smoke_test", "exit_code": 0 },
          { "gate": "independent_evidence", "kind": "review", "when": { "estimates": ["L"] } }
        ] }
      }
    }
  }
}
```

- `pipelines.<type>` resolves by task type (own keys only, so a type named
  `constructor` cannot shadow the lookup), then falls back to
  `pipelines.default`. A type with neither runs the built-in lifecycle only.
- `transitions.<id>.require` lists **extra** gates for a built-in
  transition. The store enforces them after every built-in gate passes, and
  refuses with `lifecycle gate not met (<pipeline> pipeline, <transition>): <reason>`.
  v1 enforces pipeline gates on `claim` and `complete` only
  (`ENFORCED_PIPELINE_TRANSITIONS`). `loadPolicy` rejects a `require` on any
  other transition, so `lifecycle_status` never reports a gate the store
  would ignore.
- Pipeline gate vocabulary: `artifact {kind, min?}`,
  `evidence_kind {kind, exit_code?}`, `independent_evidence {kind?}` (evidence
  from someone other than the implementer: the claim holder, else the author
  of non-review evidence, else the last claimant, else an agent creator, and
  never the caller; it fails closed when no implementer is identifiable, so a
  sweeper or operator closing an unclaimed task cannot launder a self-review), and
  `field_set {field: estimate|description|spec_ref|cluster|severity}`. Every
  gate accepts `desc` (the unmet message) and `when`.
- `when` is a flat condition. All present keys must match, and list keys
  match any member: `types, not_types, estimates, severities, repos,
  has_review_of, actors, not_actors`. There are no expressions, no regex and
  no code.
- `groom` keeps its gh-84 meaning (groom stage on or off per type).
  `lifecycle.groom`, `design_estimates` and other sibling keys pass through
  unchanged.
- `enabled: false` turns off pipeline gates *and* the groom exit gate, which
  matches the existing semantics. Built-in gates never switch off.

### Compatibility and migration rules

1. **No storage migration.** v1 adds no tables or columns. Stages map 1:1 onto
   `tasks.status`. In-flight tasks keep their stored status, and the
   evaluator reads it as the current stage, so no backfill is needed.
2. **Absent `lifecycle.pipelines` means exactly today's behaviour.** The
   built-in lifecycle describes the code; it does not replace it. A board
   without pipelines runs identical code paths, and
   `hasPipelineGates` skips building the snapshot on the hot path.
3. **Fail at load, not at transition.** `loadPolicy` rejects an unknown gate,
   transition or condition key, a wrong param type, or `version` greater than
   the build's `LIFECYCLE_SCHEMA_VERSION`. Every problem is named
   (`LifecycleConfigError`). A typo must never silently drop a gate.
4. **Versioning.** `version` defaults to 1. Additive vocabulary (new gates,
   effects or condition keys) does **not** bump the version, and older
   builds reject the unknown names loudly. Changing the meaning of an
   existing name, or adding configurable stages, bumps it. A build supports
   every version up to its own.
5. **Pipelines are additive only.** There is no syntax for removing,
   reordering or bypassing a built-in gate, so the ADR-0003/0004 invariants
   (evidence-gated done, claim ownership, dependencies, DoR/DoD, review
   independence) hold for every pipeline.
6. **Custom task types.** Any `type` string may have a pipeline. Introducing a
   type means adding `pipelines.<type>` (plus `dod.<type>` / templates if
   wanted). No code changes are needed. An unknown type with no pipeline
   falls back to `pipelines.default`, then to the built-in lifecycle.

### Observability

- `lifecycle_status {task_id, agent_id?}` is available as an MCP tool, a
  worker-scoped tool and through `underwright lifecycle <id> [--as A]`. It
  returns `stage` (stored), `display_status`, `pipeline`, `claim`,
  `next_allowed`, every transition with `allowed`/`applicable`/`unmet[]`
  (gate, reason, `builtin|pipeline`) and effects, `blockers` (unmet gates on
  the agent's forward move: claim, or complete once claimed),
  `required_evidence {unproven_ac_ids, dod_missing}` and `side_effects`.
- Side-effect status is read from the audit log, never guessed. Each effect
  names its audit actions and where they live: the task itself, or
  dependents keyed by `data.blocker_id`. Status is `ran | failed |
  not_observed | untracked`. Effects without a dedicated audit row
  (`dispatch_next` is audited on the *next* task) report `untracked` rather
  than a false "not observed".
- `lifecycle_definition {type?}` and `underwright lifecycle --definition
  [--type T]` return the resolved lifecycle as data.

### Interaction with adjacent work

- **gh-150 validation jobs:** a pipeline requires their result as
  `evidence_kind {kind: "smoke_test" | "contract_test", exit_code: 0}`.
  Submitting the job stays the agent's responsibility. An auto-submit effect
  is future vocabulary.
- **gh-325 waits / gh-326 outbox:** transitions still audit through
  `Store.log`, so the outbox sees the same events. Effect status reads the
  same rows.
- **Review automation / rubrics:** `spawn_rubric_review` and review
  independence stay built-in. `independent_evidence` lets a pipeline demand
  a second agent's `review` evidence without a separate review task.
- **Grooming:** `groom_exit` is the built-in gate. `pipelines.<type>.groom`
  is unchanged.
- **Worker scope:** `lifecycle_status` is read-only and scoped to the
  worker's task. Pipeline gates are enforced inside `claimTask`/`completeTask`,
  so worker, MCP and CLI paths all receive them.

### Evolution (not in v1)

v2 may make stages configurable (for example `design`, `verify` as
sub-stages stored beside `tasks.status`) and add declared effects such as
`submit_validation_job` and `wait_for`. The evaluator and the snapshot
contract stay the same. v1 policies keep working because v2 builds accept
`version: 1`.

## Rollout and rollback

1. **Ship dark.** Merge with no `lifecycle.pipelines` in
   `underwright.policy.json`. Behaviour is identical. The new surface is
   read-only (`lifecycle_status`, `lifecycle_definition`, CLI). Verify with
   `underwright lifecycle <id>` on live tasks and compare `blockers` with the
   errors agents actually receive.
2. **Observe.** Watch for disagreement between `lifecycle_status` and real
   claim/complete refusals in job logs for a few days. Any disagreement is a
   bug in the built-in data, which the parity tests should then cover.
3. **First pipeline.** Add a single low-traffic type (for example
   `bug → complete: evidence_kind smoke_test`). Policy reloads per request,
   so no restart is needed. Confirm refusals name the pipeline.
4. **Widen.** Add pipelines per type as teams ask for them, each its own
   policy PR.

**Rollback**, fastest first:

- Set `lifecycle.enabled: false`. Pipeline gates (and the groom exit gate)
  switch off on the next request, and the built-in behaviour is untouched.
- Delete `lifecycle.pipelines.<type>` to drop one pipeline.
- Revert the code. No schema or data migration exists, so a revert is a
  plain redeploy. Tasks completed or claimed meanwhile are valid under the
  built-in lifecycle, because pipelines only ever added gates.

## Consequences

- One pure evaluator answers "why can't I?" for agents, dashboards and
  humans, and the same predicates the stores enforce back its answers.
- Per-type pipelines are configuration, and validated configuration at that.
- Stages stay fixed in v1. Real SDLC sub-stages wait for v2.
- Built-in gates are described as data but still enforced by the store code
  they describe. The parity suite keeps the two in step: a new hard-coded
  check without a matching built-in gate fails `test/lifecycle.test.ts` once
  a case covers it.
