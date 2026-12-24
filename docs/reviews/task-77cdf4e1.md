# Independent code review: task-77cdf4e1 (gh-70)

**Verdict: APPROVE PR #438. The three issue ACs are met and the build is clean. No blocking issues. See the non-blocking notes below.**

- Reviewer: `claude@alandennis-recovery`. The implementer was Devin via `alandennis1024`, not `claude@alandesktop`.
- Subject: [gh-70](https://github.com/underwright/underwright/issues/70), "Dashboard: pending node enrollments with approve/reject UI".
- Implementation: [PR #438](https://github.com/underwright/underwright/pull/438), branch `uw/gh-70` @ `6c738e745e2d4dae520cb279acafe706e8ade40d` (1 commit).
- Rubric: `underwright.policy.json` → `rubrics["underwright/underwright"].review.checklist`.
- Date: 2026-12-05.

This replaces the earlier review on this branch (`e9a3117`, opencode@alandesktop, 2026-11-20). That review found no implementation, because PR #438 did not exist yet.

## What the PR does

- `src/dashboard.ts`: adds a new `/nodes` page (`renderNodesPage`) with three sections:
  - Pending enrollments: id, name, platform/arch, requested-at, and a server-rendered countdown that a small script ticks every second.
  - Enrollment history.
  - Enrolled nodes.
- `POST /nodes/enrollments/:id/approve`:
  - Reads the compare code and a policy from the form: `kinds` checkboxes (default `launch-agent`), comma-separated workspace and repository ids, and `allow_remote_config`.
  - Validates them with `nodePolicySchema`, then calls `store.approveNodeEnrollment`.
- `POST /nodes/enrollments/:id/reject` calls `store.rejectNodeEnrollment`.
- Both POSTs are refused with 503 unless `opts.admin` is set. The server sets it to `Boolean(UNDERWRIGHT_TOKEN)`.
- Each request already passes `dashboardAuth` (bearer header, `?token=`, or a `SameSite=Strict` session cookie) before it reaches the router.
- `uw_node_`/`uw_worker_` credentials are refused at the edge (`src/server.ts`).
- The node API dispatch prefix is narrowed from `/nodes/` to `/nodes/v1/`. Every node client route (`src/node-client.ts`, `src/node-run.ts`, `src/node-http.ts`) is already under `/nodes/v1/`, so this breaks nothing.
- `node_enrollments.created_at` is added:
  - `src/schema.ts`, the shared DDL.
  - The SQLite migration, `user_version` 14. Main is at 13, so there is no collision.
  - The Postgres side: `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`.
  - Both stores' INSERT and `listNodeEnrollments` SELECT.

## Issue ACs

| AC | Status | Evidence |
|---|---|---|
| Dashboard lists pending enrollments with expiry countdown | PASS | `renderNodesPage` pending section + `enrollmentCountdown` + `EXPIRY_TICK`. Covered by the tests in `test/dashboard.test.ts` |
| Approve + reject form actions under admin-scope auth | PASS | The `nm` route in `handleDashboardRequest`, gated by `opts.admin` and `dashboardAuth`, with scoped credentials refused. Covered by `test/node-http.test.ts` (end-to-end auth and scoped-credential refusal) |
| Compare-code input surfaced for pasting from device output | PASS | A required `code` input on each pending row. Approve tests cover both a wrong code and the right code |

## Rubric

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | AGENTS.md conventions | PASS (caveat) | The issue was closed by the underwright evidence gate on 2026-12-04, so evidence was recorded on the board. My worker scope can't read the gh-70 claim history, so I can't confirm it |
| 2 | Build + typecheck actually run | PASS | `npm run build` exit 0 on `6c738e7`, run by me. The PR's CI check `build-test` succeeded |
| 3 | Store changes on BOTH SQLite and Postgres | PASS (caveat) | Changes are symmetric: shared DDL in `schema.ts`, an idempotent migration on each engine, and the same INSERT/SELECT in `store.ts` and `pstore.ts`. No engine-only SQL in shared code. PG tests skip here because no `UNDERWRIGHT_TEST_DATABASE_URL` is set, so the PG path was not executed |
| 4 | ESM/Node16 hygiene | PASS | The new import is `./node-protocol.js`. No new deps, secrets or host-specific values |
| 5 | Git hygiene | PASS (note) | Branch `uw/gh-70` is based on recent main, merges cleanly with current `main` (`git merge-tree`), and PR #438 is open with `Closes #70`. **Note:** issue #70 is already CLOSED (evidence gate) while PR #438 is **unmerged**. The issue reads as delivered when the code is not on `main` |
| 6 | Mutations through store methods with audit events | PASS | Approve and reject delegate to the existing `approveNodeEnrollment`/`rejectNodeEnrollment` methods, which write `enrollment_approved` / `approval_denied` / `enrollment_rejected` / `rejection_denied` audit entries. The only new SQL is the `created_at` column inside the existing store INSERT |

## Tests (run by reviewer on `6c738e7`)

```
$ npm run build                                  -> exit 0
$ npx vitest run test/dashboard.test.ts test/node-http.test.ts
 Test Files  2 passed (2)
      Tests  27 passed (27)
$ npm test
 Test Files  1 failed | 45 passed | 1 skipped (47)
      Tests  2 failed | 507 passed | 43 skipped (552)
```

The 2 failures are both in `test/packaging.test.ts` (npm pack / installer). They fail the same way on an unmodified `main` (`f2d8b94`) in this environment (`TypeError: object is not iterable`), so the PR did not cause them. PR CI (`build-test`) is green.

## Non-blocking findings

1. **Meta refresh can wipe a half-filled approve form.** `/nodes` reloads every 15 s (`<meta http-equiv="refresh">`). An operator who is pasting the code and picking kinds and ids can lose the input mid-entry. Suggested fix: drop the meta refresh on `/nodes` when there are pending rows, since the JS countdown already ticks. Or pause it while a form has focus.
2. **Issue closed before merge.** Merge PR #438 promptly, or reopen #70 until it lands.
3. **No Postgres execution.** Run the suite once with `UNDERWRIGHT_TEST_DATABASE_URL` before release to exercise the `ALTER ... IF NOT EXISTS` path.

## Validation

To re-check, run `npm run build && npx vitest run test/dashboard.test.ts test/node-http.test.ts` on the PR head. Positive cases: the pending list renders, and approve with the right code persists the policy. Negative cases: a wrong code is rejected, there is a 503 without an admin token, and scoped credentials get a 401.
