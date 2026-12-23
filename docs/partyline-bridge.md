# Partyline queue bridge (gh-526)

Partyline ranks work (`queue list`, claim-aware). The board dispatches it. The
bridge feeds ranked selections onto the board. It never creates duplicates,
it respects dependencies, and it reports each fed task's lifecycle back to the
Partyline sprint ledger.

## Policy

```json
"partyline_bridge": {
  "enabled": true,
  "repos": ["covasant/Aura"],
  "max_feed_per_tick": 3,
  "identity": "uw-fleet",
  "max_in_flight": 10,
  "dep_depth": 2,
  "dep_keywords": ["blocked by", "depends on", "child of"],
  "skip_labels": ["privileged"],
  "events": { "fed": "claimed", "claimed": "branch_created", "done": "validation_passed", "blocked": "validation_failed" },
  "writeback_window_hours": 72,
  "commands": {
    "list":  ["queue", "list", "--queue", "{repo}", "--json"],
    "claim": ["claim-issue", "{number}", "--agent", "{identity}"],
    "event": ["sprint", "record-event", "--issue", "{number}", "--type", "{event}"]
  }
}
```

The bridge is off unless `enabled` is true and `repos` is non-empty. The
values shown under `commands` and `events` are the defaults. Set an `events`
entry to `false` to stop emitting that event. `max_in_flight: 0` (the default)
means no cap.

## Running

- Manual run: `underwright partyline feed [--dry-run] [--repo O/N] [--max N] [--force]`.
  `--dry-run` surveys the queue and prints the plan. It claims nothing, creates
  nothing, and emits nothing.
- Cadence: add a schedule entry to the policy and `serve` fires it:
  `{ "name": "partyline-feed", "interval": "10m", "action": { "type": "hook", "hook": "partyline_feed" } }`.

Set `UNDERWRIGHT_PARTYLINE_BIN` to point at a partyline binary that is not on
`PATH`. The bridge reads issues with `gh issue view`.

## One tick

1. **Survey.** Runs `queue list` for each repo and walks the items in rank order.
2. **Filter.** Skips an item when:
   - it is claimed in Partyline by anyone other than `identity`;
   - the issue is closed;
   - the issue carries a `skip_labels` label;
   - it is already on the board, matched by task id (`gh-…`, gh-321
     namespacing) or by `spec_ref`.
3. **Dependencies.** Follows refs (`#N`, `owner/name#N`, issue URLs) on lines
   that contain a `dep_keywords` phrase. Prose-only lines are ignored.
   - A prerequisite that is closed, or already done on the board, counts as
     satisfied.
   - A prerequisite that is on the board but not done becomes a `blocked_by`
     edge.
   - A prerequisite that is open and not on the board is fed first, up to
     `dep_depth`, and becomes an edge.
   - If a prerequisite cannot be fed, the dependent is skipped. A dependent
     never lands on the board ahead of its prerequisites.
4. **Create.** Builds each task from the issue:
   - estimate: from points (≤2 S, ≤5 M, else L), else from `github_labels`;
   - priority: from the queue, else from labels;
   - `ac_ids`: from the issue's AC checklist;
   - `type` and `cluster`;
   - `blocked_by`: the dependency edges.

   The bridge claims the issue in Partyline under `identity` *before* it
   creates the task. If that claim fails, someone else holds the issue and
   nothing is created.
5. **Write back.** For bridge-fed tasks, sends one sprint event per board
   transition: `fed`, `claimed`/`in_review`, `done`, `blocked`.

## Identity and pool starvation

Fed issues are claimed under one fleet identity, so the Partyline queue shows
them as held by the fleet, not by whichever host ran the bridge. The bridge
never takes items held by others. Three limits stop it from draining the
queue that humans and other agents work from:

- `max_feed_per_tick` limits how many items one tick feeds.
- `max_in_flight` limits how many fed tasks can be undone at once.
- `skip_labels` keeps privileged or destructive classes out of the bridge
  entirely.

## Idempotency and audit

Receipts are `schedule_firings` rows named `partyline:<task-id>`, one slot per
transition, created through `claimScheduleSlot`. Both backends support them
and no schema change is needed.

- The `fed` slot marks a task as fed by the bridge.
- Every other slot guards one sprint event, so each event is sent at most
  once. A failed emission is recorded and is not retried. Audit drift with
  `partyline sprint reconcile`.

Audit actions:

- `partyline_feed`: one per fed task.
- `partyline_event`: one per sprint event sent.
- `partyline_feed_failed` and `partyline_event_failed`: failures.

## Validation

`node scripts/validate-partyline-bridge.mjs` runs after `npm run build`. It
uses the recorded fixture `test/fixtures/partyline-bridge.json`.
