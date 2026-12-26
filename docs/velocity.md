# Velocity metrics

Velocity is measured from the durable `events` audit log: every task
`status:done` event is one completion. The computation lives in
`src/velocity.ts` and is shared by two readers, so they cannot drift:

- **`/board` velocity panel** (server-rendered, no client JS). The server
  reads inputs through `IStore.velocityInputs` (SQLite and Postgres) and
  renders the result. The browser never touches the database.
- **`scripts/velocity-report.mjs`** — the operator CLI (`--weeks N`,
  `--json` for the raw report). Needs `npm run build` (imports
  `dist/velocity.js`).

## What the panel shows

| Tile / column | Meaning |
|---|---|
| done · last Nw | completions in the window, with total points |
| pts/wk · rolling | mean points over the trailing 4 **active** weeks (weeks with ≥1 completion) |
| agent pts/wk | the same rolling mean, agent-executed lane only |
| sync/system pts | completions closed by `github-sync`, `github-reconcile*`, `uw-watch`, `uw-groom`, `system`, `watch` |
| cycle days p50/p90 | task `created_at` → first `status:done` in the window; nearest-rank percentile; agent-lane split shown underneath |
| unestimated done | completions whose task has no S/M/L estimate, with board-wide estimation coverage |
| Velocity by week | ISO weeks (Monday 00:00 UTC), newest first, with lane split and unestimated count |

Window: `/board?velocity_weeks=N` (1–104, default 12; links for 4/12/26).
The panel heading names the synced repos when more than one is configured.

## Points and unestimated work

Points are S=2, M=5, L=8 — the mapping `velocity-report.mjs` and the
`task.points_closed` telemetry metric already use. An unestimated completion
counts as a **1-point placeholder** in the totals. ADR-0016 §10 says
unestimated work counts as zero and must be surfaced, so the panel (and the
script) also prints the unestimated completion count and the
**estimated-only** point total (placeholders excluded). Neither number is
hidden. Changing the mapping is out of scope here (#754).

## Known differences between the panel and the script

- **Window anchor.** Both compute `since = now − N weeks` in the process. Two
  runs a few seconds apart can disagree on an event that sits exactly on the
  boundary.
- **Partial weeks.** The first bucket (window start) and the current week are
  partial calendar weeks. Both readers treat them the same way.
- **Rounding.** Rolling averages and percentiles are shown to one decimal.
  With no data, the script prints `0.0` (previously `0`).

`scripts/validate-velocity-dashboard.mjs` seeds a temp store and checks that
the panel agrees with hand-computed values and with the pre-#754 script
algorithm.
