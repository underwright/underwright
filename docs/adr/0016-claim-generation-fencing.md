# ADR-0016: Claim generation fencing on renew/complete (gh-80)

Status: accepted · 2026-12-03

## Decision

`complete_task` and `renew_lease` require a **live claim** held by the
caller: a claims row whose `agent_id` matches and whose `lease_expires` is
in the future. An expired lease is never extendable — the holder re-claims
with `claim_task`, which mints a fresh `generation` fencing token per
acquisition (including same-agent refreshes). `complete_task`,
`renew_lease`, and `release_task` accept an optional `claim_generation`;
a presented token that does not equal the live claim's generation is
rejected as stale.

## Why

Before this change `complete_task` checked only that any claim belonged to
the caller's `agent_id`, so an expired holder could complete before the
sweep ran or after it removed the claim, and a stale process sharing an
`agent_id` with a fresh claim was indistinguishable from the live one.
`renew_lease` likewise extended expired claims until the sweep reclaimed
them. ADR-0006's Partition row promises stale `complete_task` calls are
rejected; the ordinary agent surface now enforces it.

## Consequences

- `claim_task` returns `generation`; callers SHOULD pass it back as
  `claim_generation`. The token is optional today so deployed harnesses are
  not hard-broken — a caller that presents none is fenced only by
  `agent_id` + expiry (the post-sweep, same-`agent_id` hole closes only for
  adopting callers). Making the token mandatory is a documented follow-up.
- Documented exception: `completeTask` accepts an internal
  `allowUnclaimed` option used only by the lease sweeper's in_review
  drain (gh-224) — system close-out of delivered work parked with no
  claim. It is not exposed on the agent MCP surface. `set_task_status`
  remains the PR/issue-automation path to `done` and is unaffected.
- Worker-scope calls keep their per-attempt worker credential as the
  fence; `claim_generation` is enforced there when presented.
- Migration stamps existing claims `generation=''` — fail-closed, since no
  presented token can match; those holders must re-claim.
