# Board-level autonomy (gh-761)

Board-level autonomy makes merge/lifecycle progression policy-driven, auditable, and operator-controllable. The control plane evaluates a durable per-repo policy before any autonomous merge or acceptance-stage transition.

## Policy (versioned config)

Declare autonomy in `underwright.policy.json`:

```json
{
  "autonomy": {
    "version": 1,
    "mode": "assist",
    "merge": {
      "enabled": true,
      "method": "merge",
      "delete_branch": false,
      "require_green_checks": true,
      "require_independent_review": true,
      "require_validation_evidence": true
    },
    "risk_exceptions": {
      "task_types": ["deploy", "security"],
      "paths": ["src/schema.ts", "src/store.ts", "src/pstore.ts"],
      "require_human": true
    },
    "repos": {
      "owner/name": { "mode": "full" }
    }
  }
}
```

The effective resolved policy and its digest are visible via:

- CLI: `underwright autonomy status --repo owner/name`
- MCP: `autonomy_status` (pass `repo`)
- Web UI: Fleet page shows pause/freeze state; task artifacts show per-decision policy digest.

Backward compatibility: if no `autonomy` block exists, legacy `automerge` config maps to `guarded` (enabled) or `assist` (disabled). When an autonomy block is present, its top-level mode is the default for every synced repo; keep that default `assist` or `off` unless fleet-wide autonomous merge is an intentional operator decision, and opt individual repos into `guarded`/`full` under `autonomy.repos`.

## Modes

- `off` — no autonomous merge/staging. Manual only.
- `assist` — eligible work is staged for explicit human acceptance (`underwright github accept ...`); no autonomous merge.
- `guarded` — auto-merge when all gates pass and no risk exception requires human.
- `full` — same gate evaluation as guarded; intended for repos that opt into full autonomous progression.

## Merge gates

An autonomous merge requires (configurable):

1. Green required checks (`require_green_checks`).
2. Current head-SHA-bound independent review (`require_independent_review`) — reuses the existing review gate (independent, tier floor, exact head SHA, passing verdict).
3. Validation evidence (`require_validation_evidence`) — at least one passing `test_run`/`smoke_test`/`coverage`/`contract_test`/`mutation` evidence row.
4. No risk exception requiring human (`risk_exceptions` task types / path prefixes, or repo `require_human`).
5. Fleet/repo autonomy not paused.

Ineligible PRs produce a single explicit machine-readable gate reason (e.g. `stale_review_head_sha`, `missing_validation`, `risk_exception_requires_human`, `fleet_paused`, `repo_paused`, `checks_not_green`, `autonomy_off`, `autonomy_assist_only`).

## Operator controls

Pause/resume (audit-logged, reflected promptly in merge and dispatch behavior):

- CLI: `underwright autonomy pause --repo owner/name --as human --reason "maintenance"`
- CLI: `underwright autonomy resume --repo owner/name --as human`
- CLI: `underwright autonomy pause --as human --reason "fleet freeze"` (fleet-wide)
- MCP: `set_autonomy_pause` with `scope` = `fleet` or `owner/name`

Manual acceptance (`underwright github accept`) re-verifies green checks, validation evidence, and an independent review bound to the exact current head SHA; it also respects pause/freeze and records an audit/artifact decision. Risk exceptions do not block this manual path because explicit human acceptance is the required approval, but the risk match is recorded in the acceptance metadata.

## Audit / artifacts

Every autonomous merge and refusal is audit-logged and posted as a task artifact (`kind=note`) containing:

- decision (`merge` / `refuse`)
- reason
- repo, PR, task, head SHA
- policy version + digest
- mode and merge gate config
- checks/review/validation summaries
- result / merge state

Events: `autonomy_merged`, `autonomy_refused` (and existing `automerge`/`accepted` events retain policy digest/mode).

## Safety invariants

- No bypass of GitHub branch protection or required checks.
- No merge on stale review head SHA; unresolved head SHA fails closed.
- Risk exceptions (deploy/security/core-store/schema paths) can require human approval.
- Pause/freeze blocks autonomous merge, manual acceptance, and new dispatch for matching work until resumed. Fleet pause gates all repos; repo pause gates tasks whose own or reviewed-subject `spec_ref` belongs to that repo.
- Validation is self-contained: `node scripts/validate-board-autonomy.mjs` uses fixture store/runner and never merges a real PR.
