# ADR-0017: Human decisions are persisted in GitHub and in Underwright

Status: accepted · 2026-12-24 · Decider: Alan Dennis · Recorded by: alandennis_underwright_0

## Context

Underwright's evidence chain is durable everywhere except at its human
gates. Tasks, claims, artifacts, evidence, and audit events all persist
(ADR-0003, ADR-0004), but the decisions that authorize work — merge
approvals, scope calls, build-vs-adopt rulings, permission grants — happen
in chat and survive only as agent paraphrase in issue comments or commit
messages.

On 2026-12-23 alone, four such decisions were made conversationally:
merge order for three queued PRs, "remote-triggered auto-update is a Pro
feature" (the gh-279 boundary), a build-vs-adopt direction call between
two worker PRs (gh-208), and a fleet-account permission grant for an
external repo. Two structured question prompts timed out with no durable
trace of the options considered. Each decision reached the record only
because an agent re-typed it — with no decider identity, no rejected
options, and no way to list "decisions awaiting a human" across boards.

A software factory will keep hitting human judgment calls. If they are not
first-class records, the factory's audit story has a hole exactly where
accountability matters most.

## Decision

**Every captured human decision is persisted twice: in the associated
GitHub issue/PR, and as a structured decision record in Underwright, where
it carries additional context that GitHub comments cannot hold.**

1. **GitHub is the public record.** The decision (question, chosen option,
   decider, date) is posted as a signed comment on the associated issue or
   PR, so anyone reading the work sees why it went the way it did.
2. **Underwright is the operational record.** The board stores a decision
   record linked to its task, including what GitHub cannot structure:
   all options considered, the agent's recommendation, the chosen option,
   decider identity, evidence links, expiry or default-if-unanswered,
   and supersession (a later decision replaces an earlier one by
   reference, never by editing history).
3. **Raised programmatically, answered identifiably.** Agents raise
   decisions through MCP tools (`ask_decision` / `record_decision`) tied
   to a board task; humans answer through the dashboard decision queue or
   the tools, under their own identity. An agent recording a decision on
   a human's behalf must mark it `recorded_by_agent` with the source
   (e.g. "chat, 2026-12-24") — paraphrase is labeled as paraphrase.
4. **Decisions are gates.** A decision record is a GateCheck kind
   (gh-735): lifecycle transitions and policy rules may require a
   recorded decision (e.g. merges to deploy, ADR boundary changes,
   scope expansions) exactly as they require evidence (ADR-0003). An
   unanswered decision blocks like missing evidence does; expiry yields
   the recorded default or a decline, never a silent proceed.
5. **Pending decisions are listable.** `list_pending_decisions` and the
   dashboard queue answer "what is waiting on a human?" across every
   board — the human counterpart to an agent's inbox (ADR-0013).

## Consequences

- New schema: a `decisions` record on the board (question, options,
  recommendation, decision, decider, timestamps, links, supersedes),
  written through Store methods with audit events, per repo convention.
- New MCP surface: `ask_decision`, `list_pending_decisions`,
  `record_decision`; GitHub sync mirrors decided records to the linked
  issue/PR as signed comments and imports human answers given there.
- Dashboard gains a decisions queue; Partyline notifications (ADR-0013)
  already provide the reach-the-human path.
- Migration is backfill-friendly: decisions already made in chat can be
  seeded as `recorded_by_agent` records citing their GitHub comments
  (this ADR's four exemplars are the seed set).
- Cost: one more entity in the schema and care to keep the GitHub mirror
  and board record from diverging (board record is authoritative;
  the GitHub comment carries the decision id).
