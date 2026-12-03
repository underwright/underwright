# ADR-0016: Sprint metrics engine — derived time series, interval attribution, configurable weights

Status: accepted · 2026-12-03 · gh-314

## Context

[#314](https://github.com/underwright/underwright/issues/314) asks for a
per-actor per-day time series over the audit log plus per-sprint totals, as
the foundation for burndown (#307), closeout artifacts (#308), dashboard
(#312) and slide decks (#315). Three open decisions landed here:

1. **Estimate units.** S/M/L sizes are ordinal; per-day aggregation needs
   numeric weights.
2. **Human/agent identity.** One person may appear as a GitHub assignee and
   several `agent_id`s (`devin@alandesktop`, `kimi@alandesktop`, …).
3. **Sprint attribution.** Tasks move between sprints; work must be credited
   to the sprint whose membership interval contained it.

## Decision

**Fully derived, zero stored metric tables.** `computeSprintMetrics()`
(`src/sprint-metrics.ts`) is a pure function: the store fetches rows with
portable SELECTs (sprints, sprint_tasks, member tasks/evidence/jobs, and the
member tasks' full `task` event history) and the engine filters, buckets and
aggregates identically on SQLite and Postgres. The query surface is scoped
to member entities (`events` uses the `entity_type,entity_id` index), so a
100k-event ledger costs only the member tasks' rows.

**Interval attribution (#303).** A sprint_tasks row is an interval
`[added_at, removed_at)`; the *effective* interval intersects it with the
sprint window `[starts_at, ends_at ?? as_of]`. An event counts only if its
timestamp lands inside *its own task's* effective interval — mid-sprint adds
and removals are never misattributed. `issues_carried` is a cutoff snapshot:
member tasks with no `completed`/`status:done` event at day-end (per-day
buckets) or window-end (actor buckets/totals), attributed to the latest
claimer before the cutoff, falling back to `created_by`.

**Estimate weights are policy, not constants.** `policy.metrics
.estimate_weights` maps t-shirt → units with defaults **S=1, M=3, L=8**
(agent-session units, per the issue's recommendation). A *numeric* estimate
string — e.g. `"3"`, synced from a GitHub `points:N` label — always wins
over the table (exact beats ordinal). Empty/unknown estimates are explicit:
the item counts toward `issues_closed`, contributes zero units, increments
`unestimated_closed`, and its id lands in `totals.unestimated_task_ids`.
`labelsToTaskFields` maps `points:N` / `points-N` labels to a numeric
estimate at sync time, beating the t-shirt mapping when both are present.

**Identity mapping is explicit config, never inference.** `policy.metrics
.identities` maps `agent_id → github_username`. Every row carries `person`
(resolved name or the raw `agent_id` when unmapped) and `totals.people`
rolls closed issues + units up per person. We deliberately do not parse
`harness@host` into identities — a wrong guess is worse than no rollup, and
the map is testable configuration.

## Metric semantics (what each number means)

- `issues_opened/closed`: `task` events `created` / first `completed` or
  `status:done` inside the task's interval (a re-done task counts once).
- `prs_opened/merged`: same events on PR tasks (`pr-*` ids or a `/pull/`
  spec_ref); `automerge` events also count as merges. Limitation: the GitHub
  sync marks PR tasks done on merge *or* close — merge-vs-closed-unmerged is
  not distinguishable in v1.
- `validations_*`: evidence rows on member tasks with kinds
  test_run/ci_check/contract_test/smoke_test/security_scan/mutation/coverage;
  `passed` iff `exit_code === 0` (null counts as failed). `review` evidence
  is a judgment gate, not a validation; `deploy` evidence has its own
  dimension.
- `deploys`: deploy-kind evidence **plus** finished jobs with
  `type='deploy'` — a deployment reported through both paths counts twice
  (documented, not deduplicated).
- `claims_*`: `claimed` / `released` / `lease_expired`; the expired count
  attributes to `data.agent_id` (the holder), not the `lease-sweeper` actor.
- `time_in_status_seconds` (totals only): distributions
  {count, avg, median, p90} of open→claimed, claimed→done, open→done for
  member tasks whose ending transition lands inside the window.

## Consequences

- The sprint schema (`sprints`, `sprint_tasks`) and its store mutations were
  implemented here per #303's design so the engine has intervals to read;
  #303's remaining scope is `events.idempotency_key`.
- Consumers (#307, #308, #312, #315) should call `sprintMetrics` rather than
  re-aggregating — every dashboard number must trace to this engine.
- No result caching in v1: correctness first; the perf gate is measured in
  tests against a 100k-event ledger. A cache keyed to
  `(sprint_id, max(events.id))` remains an option if profiling demands it.
