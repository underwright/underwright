# Code review: gh-64 scheduled activities (task-1aa0864d)

- Subject: issue #64, PR #349 (`uw/gh-64`, head bfafc14, merge dad16c4 into main 2026-12-02). Issue closed by the merge.
- Reviewer: claude@alandennis-recovery. The implementer was claude@alandesktop.
- Rubric: `underwright.policy.json` → `rubrics` → underwright/underwright checklist (6 criteria).

## Verdict: PASS (with follow-ups)

| # | Criterion | Result | Evidence |
|---|-----------|--------|----------|
| 1 | AGENTS.md conventions | PASS | The PR body says "Closes #64 (board task gh-64)". The design artifact was posted by codex@alandesktop and the work landed via the board's `uw/gh-64` branch. |
| 2 | Build and typecheck actually run | PASS | I ran `npm run build` on main at f2d8b94 (contains dad16c4): exit 0. PR CI `build-test` passed. `vitest run test/scheduler.test.ts test/groom.test.ts` gave 31 passed and 2 skipped (the skips are PG-gated). |
| 3 | Store changes on both SQLite and Postgres | PASS (gap) | `claimScheduleSlot`, `finishScheduleSlot` and `lastScheduleFiring` were added to IStore, SqliteStore and PgStore. The DDL is portable and lives in `src/schema.ts` only. The engine-specific upsert (`INSERT OR IGNORE` / `ON CONFLICT DO NOTHING`) stays inside each backend file. Gap: no test runs the schedule methods against PgStore (scheduler.test.ts is SQLite only). |
| 4 | ESM/Node16 hygiene | PASS | All new relative imports use the `.js` suffix. There are no new dependencies and no secrets or host-specific values. |
| 5 | Git hygiene | PASS | Work was on the `uw/gh-64` branch off main with a linked PR, merged with one commit. |
| 6 | Mutations through store methods with audit | PASS | The slot claim and the `schedule/<name>/fired` event are written in one transaction on both backends. Outcomes are logged as `completed` or `failed`. The groom producer writes through createTask, updateTask and log. |

## Findings (non-blocking, recommend follow-up issues)

1. **PgStore.finishScheduleSlot is not atomic** (`src/pstore.ts`). It runs the UPDATE and then `this.log` as separate statements. SqliteStore wraps both in one transaction. If the second statement fails, the receipt can show `done` with no `completed` audit event. Fix: wrap both in `sql.begin`.
2. **A bad `schedule` block takes down all policy loading** (`src/policy.ts` loadPolicy). `parseSchedule` throws `ScheduleConfigError` inside `loadPolicy`, and about 49 call sites in `src/` call `loadPolicy()`. These include DoD/DoR evaluation, dispatch and rubrics. So a typo in one cron entry makes every policy-dependent store operation fail, not only the scheduler. This is intentional ("fail at load"), but the blast radius is larger than the feature. Consider validating at serve start and/or at policy-write time, and degrading to "schedule disabled" in other callers.
3. **No Postgres coverage for schedule receipts.** Add `claimScheduleSlot` first-writer-wins and restart tests to the PG-gated suite, as `groom.test.ts` already does with `DATABASE_URL`.
4. **A crashed slot stays `running` forever.** If serve dies between claim and finish, the receipt stays `running` and nothing surfaces it. The no-retry behaviour is documented. A sweep that marks stale `running` receipts as `failed` would make crashes visible in the audit log.
5. **No post-deploy validation script.** None ships with the PR. A short script could cover both cases: the positive case configures a 60s interval digest and asserts one `schedule/*/fired` event plus a digest message; the negative case starts a second serve on the same DB and asserts no second firing for the same slot.

## Test run notes

The full `npm test` run in this worktree gave 540 passed, 4 failed and 46 skipped. All 4 failures are environmental and unrelated to gh-64:

- `test/arch.test.ts` (2): `node_modules/dependency-cruiser` is missing from this worktree's install.
- `test/packaging.test.ts` (2): npm pack introspection failed.

PR CI for #349 was green.
