# ADR-0017: Sprint closeout deck — snapshot-rendered HTML slides, policy RAG, immutable versions

Status: accepted · 2026-12-03 · gh-315

## Context

[#315](https://github.com/underwright/underwright/issues/315) asks for a
presentation-grade sprint-end deck produced at `close_sprint`, driven
entirely by the metrics engine (ADR-0016), with green/yellow/red health from
configurable rules and a human goal verdict rendered beside the numbers.

## Decision

**Closeout = immutable (snapshot, deck) pair.** `close_sprint` computes the
engine twice (`group_by=actor` for the per-sprint breakdown + summary,
`group_by=actor_day` for the daily series), freezes both plus the goal
verdict and RAG evaluation into a `closeout` JSON snapshot
(`underwright.sprint-closeout/v1`) and renders the `deck` HTML from that
snapshot. Both rows go into `sprint_artifacts` in one transaction at the
same version, with a sha256 each. The `closeout` snapshot is the seam for
the richer closeout report (#308); it already carries every number.

**Immutability is enforced by the database.** `sprint_artifacts` is
insert-only: SQLite `BEFORE UPDATE/DELETE` triggers and a Postgres trigger
function raise `sprint_artifacts are immutable; write a new version`.
Corrections go through `regenerate_sprint_deck`, which writes version N+1;
re-closing a closed sprint is a no-op. Each generation audit-logs
`sprint_closeout_generated` with version, RAG, verdict and hashes.

**Zero aggregation in the template.** Everything the deck shows is computed
by `computeSprintMetrics()` — the engine gained a `summary` block:
committed/added/removed/closed/committed_closed/carried task sets with
counts, `committed_closed_ratio`, `closed_without_validation` (coverage
gaps), `validation_pass_rate`, deploy failures (failed deploy jobs or
non-zero deploy evidence, *resolved* by a later successful deploy of the
same task), long-blocked episodes (entered by `blocked`/`status:blocked`/
reconcile-to-blocked, left by claim/completion/unblock/other status;
threshold `sprint_deck.long_blocked_hours`), `unresolved_incidents`, and a
daily burndown (committed remaining, all remaining, scope, cumulative
additions, linear ideal). The renderer prints values only through
`v(path)`, emitting `<span data-src="by_actor.summary.carried.count">`; the
test suite and `scripts/validate-gh-315.mjs` re-resolve every `data-src`
against the snapshot and fail on any digit in slide text that is not inside
one.

**RAG rules are policy.** `policy.sprint_deck.rag`:
`green_min_closed_ratio` (0.9), `yellow_min_closed_ratio` (0.7, clamped ≤
green), `green_requires_complete_evidence` (true),
`green_requires_no_unresolved_incidents` (true). The ratio is committed
items closed / committed (members at sprint start; removed committed items
stay in the denominator — removal is reported, not hidden). Below yellow →
red; below green, evidence gaps or unresolved incidents → yellow.

**Verdict outranks numbers, never replaced by them.** `close_sprint` takes
`goal_verdict` (`met|partially_met|missed`) + `verdict_note`. `missed`
forces red, `partially_met` caps at yellow; no verdict leaves the numbers in
charge and the deck says "not recorded". A regeneration without a verdict
carries the previous one forward.

**Format: self-contained HTML.** One file, inline CSS and a few lines of
keyboard-nav JS, `<section class="slide">` per slide with print page
breaks, burndown as inline SVG. No reveal.js/Marp dependency or network
fetch — it is diffable text, opens anywhere, prints to PDF. PPTX is a
follow-up only if stakeholders ask.

## Surface

- MCP: `close_sprint` (+`goal_verdict`, `verdict_note`),
  `regenerate_sprint_deck`, `list_sprint_artifacts`, `get_sprint_artifact`.
- CLI: `underwright sprint-deck --sprint ID [--kind deck|closeout] [--version N] [--out FILE]`.
- Validation: `node scripts/validate-gh-315.mjs [--sprint SP_ID]`.

## Consequences

- If the metrics engine changes, old decks don't change. Each one is still
  traceable to the snapshot stored next to it.
- The quality section (#316: defect injection, reopen rates, escapes) slots
  in as engine fields + one slide once #316 lands.
