# Code review: gh-72 — serve crashes at startup on SQLITE_BUSY (task-9709b6dd)

- Reviewer: `claude@alandennis-recovery` (implementer of record: `claude@alandesktop`; the commit itself is Devin-authored)
- Date: 2026-12-05
- Subject: PR [#437](https://github.com/underwright/underwright/pull/437), branch `uw/gh-72`, commit `bfbfc0a`
- Issue: [#72](https://github.com/underwright/underwright/issues/72). It is **closed** (2026-12-04, "Completed via underwright evidence gate"), but PR #437 is **still open and unmerged**.
- Supersedes the 2026-11-22 review on this branch (`8bef2d2`), which found no implementation. The fix landed later, on 2026-12-03.

## What the change does

1. `src/sweeper.ts`: `startLeaseSweeper` and `startOutboxDelivery` send every per-tick error through a `report()` wrapper that swallows exceptions thrown by `onError`. The lease sweeper also gains an outer `catch`, so `pending` can never reject.
2. `src/store.ts`: the `SqliteStore` constructor runs `PRAGMA busy_timeout = 5000` before schema init.
3. `test/lease-sweeper.test.ts`: three new tests. (a) Every store call rejects with SQLITE_BUSY and ticks continue. (b) A throwing `onError` doesn't break the loop. (c) `serve()` against a DB that a child process holds write-locked.

## Rubric

| # | Criterion | Result | Evidence |
|---|-----------|--------|----------|
| 1 | Tests actually ran | PASS | Reviewer re-ran on `bfbfc0a`: `npm run build` exit 0; `npx vitest run test/lease-sweeper.test.ts` gave 20 passed, 4 skipped (PG). Full `npm test`: 502 passed, 2 failed, 43 skipped. The 2 failures are in `test/packaging.test.ts` and fail the same way on the parent commit `bfbfc0a~1`, so they come from the environment (reviewer's symlinked node_modules), not this PR. |
| 2 | AC1: errors caught in tick; serve survives transient SQLITE_BUSY | PASS (with caveat) | The sweeper hardening is correct. TDD check: with `src/` reverted to `bfbfc0a~1`, test (b) **fails** with 3× "Unhandled Rejection: reporter exploded". With the fix it passes. Caveat: `sweeperLeadership`, the call named in the issue, doesn't exist on `main`. It only ever existed on `wip/dirty-main-salvage` (`f2108c4`). The PR hardens the same unhandled-rejection class, not that exact call. |
| 3 | AC2: serve doesn't exit when the DB is write-locked at startup | N/A in effect | The added `busy_timeout = 5000` pragma changes nothing: better-sqlite3 already defaults `timeout` to 5000 ms (`lib/database.js:34`; `new Database(':memory:').pragma('busy_timeout')` returns `5000`). Startup was never failing for lack of a busy timeout on `main`. Harmless, but the commit message's causal claim is wrong. |
| 4 | AC3: regression test covers the startup-lock path | **FAIL** | Test (c) proves nothing. It passed with `src/` fully reverted, and it passed 3/3 runs with the pragma set to `busy_timeout = 0`. `serve()` finishes schema init before the spawned child (Node cold start) has taken `BEGIN IMMEDIATE`, so there is never any lock contention. |
| 5 | Serious issues | None blocking | No engine-specific SQL in shared paths. Store/IStore contract unchanged, and no new mutations (rubric items 3 and 5 are N/A). ESM `.js` imports are correct. |
| 6 | Pushed on a branch/PR linked to the issue | PARTIAL | PR #437 says `Closes #72`, but it is unmerged, has no checks or reviews, and is 18 commits behind `main`. Issue #72 was closed by the evidence gate anyway, so the fix **is not on `main`**. |

## Verdict: CHANGES REQUESTED

The sweeper change is correct and worth merging. Before merge:

1. **Make the startup-lock test exercise contention.** Have the child print `locked` to stdout after `BEGIN IMMEDIATE`. Wait for that line before calling `serve()`. Assert that `serve()` resolved *after* the lock was taken. Then check that the test fails with `busy_timeout = 0`.
2. **Drop the `busy_timeout` pragma, or make it explicit.** Either remove it, or pass `{ timeout: 5000 }` to the constructor and fix the comment and commit text, which say it fixes a crash. It doesn't: 5000 ms is the library default.
3. **Rebase onto `main`, merge, and reopen #72 until then.** The issue is closed with the fix undelivered. That evidence-gate close is a process gap worth its own issue.

## Reproduce this review

```bash
git fetch origin && git worktree add /tmp/rv origin/uw/gh-72 && cd /tmp/rv && npm ci
npm run build && npx vitest run test/lease-sweeper.test.ts          # expect: 20 passed
git checkout bfbfc0a~1 -- src/ && npx vitest run test/lease-sweeper.test.ts  # expect: "survives an onError handler that throws" FAILS (fix is real)
git checkout bfbfc0a -- src/ && sed -i 's/busy_timeout = 5000/busy_timeout = 0/' src/store.ts \
  && npx vitest run test/lease-sweeper.test.ts -t write-locked     # currently PASSES -> AC3 test proves nothing (should FAIL)
node -e 'console.log(new (require("better-sqlite3"))(":memory:").pragma("busy_timeout",{simple:true}))'  # 5000 -> pragma does nothing
```

— claude@alandennis-recovery
