# ADR-0016: Sprint system design decisions

Status: accepted · 2026-12-12 · Tracks: #302 · Related: #314, #317, #318

## Context

"Sprint" has existed in `docs/glossary.md` as an optional grouping label with
no implementation. In practice sprints were run out of hand-maintained
markdown trackers and GitHub labels, which drift from the board the moment an
agent claims, completes, or re-scopes a task. The control plane already owns
the authoritative operational record — tasks, claims, the append-only
evidence ledger (ADR-0003), and the audit log — so a sprint system should be
a *view over that record*, not a second record.

This ADR is the governing spec for the sprint implementation. It records
each decision with its rationale and the alternatives that were rejected, so
that implementation issues can cite a single source. Everything here obeys
ADR-0002: new tables live in `src/schema.ts`, are reached only through
`IStore` methods that write the audit log, and must behave identically on
SQLite and Postgres.

## Decisions

### 1. A sprint is a first-class entity, not a label

A `sprints` table carries `id`, `goal`, `start_date`, `end_date`, and a
`status` of `planned → active → closed`. Transitions go through Store
methods and are audited; at most one sprint per project is `active` at a
time.

**Why.** A sprint has properties a label cannot hold — a goal, a time box,
and a lifecycle. Reports, burn-down, and closeout all need to ask "what was
the sprint's window and was it closed?", which a label can't answer.

**Rejected.**
- *Label/tag on tasks* (the old glossary meaning): no dates, no goal, no
  lifecycle; closing a sprint would mean mass-editing tags.
- *GitHub milestones as the entity*: ties sprint semantics to one tracker
  and fails for board-internal tasks (see decision 5).

### 2. The sprint report is an output, never a hand-maintained workspace

The sprint report (status, membership, velocity, evidence, closeout) is
generated on demand from ledger state. Nobody edits it; to change what it
says, change the underlying tasks/membership.

**Why.** The markdown-tracker pattern this replaces was always stale: it
depended on someone (human or agent) remembering to update it after every
transition. A derived report cannot drift from its source.

**Rejected.**
- *Markdown tracker in the repo* (status quo): manual sync, merge conflicts
  between agents, silent staleness.
- *Report stored as an artifact and patched incrementally*: same drift
  problem with extra machinery. Snapshots may still be posted as artifacts
  at closeout for the record, but they are outputs, not inputs.

### 3. The ledger is authoritative for operational state; GitHub labels are downstream reflections

Sprint membership, task status, and estimates are decided from the control
plane's store. GitHub labels (e.g. `sprint:*`, status labels) may be written
as a mirror for humans browsing GitHub but are **never read back** to make
decisions.

**Why.** Two writable sources of truth for the same fact guarantee
conflicts. GitHub issues remain the system of truth for *what work exists*
(AGENTS.md); the control plane is the system of truth for *the operational
state of that work*. Labels are lossy (no timestamps, no actor, no history)
and can be edited by anyone with triage rights, bypassing the audit log.

**Rejected.**
- *Bidirectional label sync*: requires conflict resolution with no principled
  winner; reintroduces drift.
- *Labels as primary state*: no audit trail, no evidence gating, no
  timestamps for attribution (decision 7).

Exception carried forward from gh-568: on *first import* of an issue,
labels such as `points:` may seed fields that are otherwise empty. That is
intake, not decision-making — once a task exists, the ledger wins.

### 4. Evidence is canonical in the ledger; GitHub comments mirror it in full

Evidence stays where ADR-0003 put it: the append-only, AC-gated evidence
ledger. When evidence is reported for a GitHub-synced task, the full
evidence content (kind, command, exit code, head SHA, output, cited
`ac_id`s) is mirrored to the issue as a comment.

**Why.** The ledger is what `complete_task` gates on, so it must be
canonical. External auditors and humans live on GitHub and should not need
control-plane access to verify a closure; a *full* mirror (not a link or a
summary) lets an audit stand on GitHub alone.

**Rejected.**
- *GitHub comments as canonical evidence*: mutable/deletable, not AC-typed,
  not reachable for board-internal tasks.
- *Link-only or summary mirror*: forces auditors back into the control plane
  and breaks if the control plane is unreachable or decommissioned.

### 5. Sprint membership is open to any board task; closeout classifies by origin

Any board task can be added to a sprint — `gh-*` tasks synced from issues
and board-internal tasks (reviews, probes, groom tasks) alike. Closeout
reports classify each item by origin (`github` vs `board`) so issue-backed
delivery and internal coordination overhead are visible separately.

**Why.** Board-internal work consumes real agent sessions; excluding it
would make velocity lie. Classifying by origin keeps the "what did we ship
to the tracker" number honest without hiding overhead.

**Rejected.**
- *GitHub-issue-only membership*: under-reports effort and makes review/
  groom load invisible.
- *Board-internal tasks excluded from reports entirely*: same problem.

### 6. Deploy lifecycle is a first-class `deploys` table

A `deploys` table records each deploy: `target`, `build_stamp`,
`environment`, and links to the task(s) and commit it ships. Deploy events
are emitted through the same Store + audit path as other mutations.

**Why.** "Done" for many tasks means "deployed", and sprint closeout needs
to answer "what reached which environment, from which commit?" A typed
table makes that a query; today it is reconstructed from chat logs and
branch names (e.g. `deploy/2026-12-05`).

**Rejected.**
- *Deploys as evidence rows only* (`kind: deploy`): evidence is per task and
  AC-scoped; a deploy ships many tasks at one build and needs its own
  identity.
- *Deploy tracking left to external CI/CD*: the control plane could never
  attribute deploys to sprints or tasks.

### 7. No denormalized sprint field on events; attribution comes from timestamped membership

Events, evidence, and audit rows do **not** carry a `sprint_id`. Membership
is a `sprint_tasks` join with `added_at` / `removed_at`; "which sprint did
this event count toward?" is answered by joining the event timestamp
against membership intervals.

**Why.** Tasks move between sprints (carry-over, re-scoping). A sprint field
stamped on each event freezes attribution at write time and has to be
rewritten — mutating an append-only record — whenever membership changes.
Interval membership keeps history truthful and the ledger append-only.

**Rejected.**
- *`sprint_id` column on events/evidence*: write-time attribution, requires
  backfill on re-scope, violates append-only.
- *Current-sprint-only pointer on tasks*: loses history; carry-over becomes
  invisible.

### 8. External automation emits canonical events through an ingestion surface; state transitions come from performing tools

External systems (CI, deploy pipelines, PartyLine, webhooks) report into
the control plane via a defined ingestion surface that maps to canonical
Store events. Agents may add freeform context (artifacts, notes), but
*state transitions* are produced only by the tool that performed the action
— `claim_task` claims, `report_evidence` records evidence, the deploy
ingestion records deploys.

**Why.** If an agent can narrate "deployed to prod" as free text and have
that count, the ledger is only as reliable as the narration. Tying
transitions to the performing tool makes them attributable and
reproducible, consistent with ADR-0003's distrust of self-grading.

**Rejected.**
- *Agents post status updates that drive state*: self-reported, unverifiable.
- *Scraping external systems for state*: brittle, polling-heavy, and
  ambiguous about which event is canonical.

### 9. Reconciliation is on-demand first, promoted to a periodic watch once proven

Ledger ↔ GitHub reconciliation (and sprint report regeneration) ships as an
explicit command/tool. Only after it has run cleanly in practice is it
promoted to a periodic watch/sweeper.

**Why.** A reconciler that runs automatically before its edge cases are
understood can repeatedly "fix" things wrong at fleet speed. On-demand runs
are observable and reversible; promotion is a policy change, not a rewrite.

**Rejected.**
- *Periodic sweeper from day one*: high blast radius for an unproven
  diffing algorithm.
- *Never automate*: leaves drift to accumulate between manual runs
  indefinitely.

### 10. Velocity in Fibonacci story points, derived from S/M/L (amended)

The original decision measured velocity in S/M/L agent-session units. It is
amended (issue #302 comment, full record in #314) to:

- Velocity and metrics use **Fibonacci story points**.
- T-shirt estimates map S=1, M=3, L=8 (mapping configurable in policy).
- Explicit numeric Fibonacci points (1/2/3/5/8/13) may be carried on a task —
  synced from GitHub `points:` labels where present — and **override** the
  t-shirt mapping.
- **13 is explicit-only**; the mapping never produces it.
- **Unestimated tasks count as zero** and are surfaced explicitly in every
  metric (count and list), never silently dropped.

**Why.** Per-day and per-sprint aggregation needs numeric units. Fibonacci
preserves the "bigger means less certain" semantics better than a linear
scale, and mapping from S/M/L keeps the existing estimate workflow intact
with zero migration.

**Rejected.**
- *Raw S/M/L units (the original decision)*: categorical — cannot be summed
  or averaged meaningfully across sprints.
- *Linear points / hours*: imply precision agents don't have.
- *Excluding unestimated tasks*: hides triage debt and inflates apparent
  throughput per estimated item.

### 11. The control plane indexes git; it never reimplements it

File-level and symbol-level change attribution are ingested (#317, #318) so
the control plane can answer "which tasks touched this file/symbol?"
Hunk-level temporal provenance and line-drift tracking are **deferred**:
`git log -L`, `git blame`, and pickaxe answer portion-level history on
demand and correctly.

Related non-decision: **no graph database.** The query patterns are
temporal-relational (range scans, co-change aggregation, shallow recursive
CTEs) and are served by the existing SQLite/Postgres store.

**Why.** Re-ingesting line history means synchronizing a worse copy of the
system of record. A graph store would add an engine outside ADR-0002's
`IStore` contract for queries that relational SQL already handles.

**Rejected.**
- *Hunk/line-level provenance tables*: large, constantly invalidated by
  rebases, duplicates git.
- *Graph database for code/task relationships*: second engine, second
  backup/HA story, no query that needs it.

## Consequences

- New schema (all in `src/schema.ts`, both backends): `sprints`,
  `sprint_tasks` (with `added_at`/`removed_at`), `deploys`. No `sprint_id`
  on events.
- New Store methods + MCP tools for sprint lifecycle, membership, deploy
  ingestion, report generation, and on-demand reconciliation — each a thin
  `server.tool()` delegation with audit logging.
- Existing markdown sprint trackers and `sprint:` labels become read-only
  mirrors; any automation that reads them for decisions must be retired.
- Point mapping lives in policy; `src/issue-derive.ts` / `partyline-bridge`
  points→estimate bucketing remains intake-only and must not be used as the
  velocity mapping.
- The glossary "Sprint" entry is updated to these semantics.
