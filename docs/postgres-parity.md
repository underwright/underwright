# Postgres store: CI coverage and known divergences

`PgStore` (`src/pstore.ts`) implements the same `IStore` contract as the SQLite
store. Its suites are gated on `DATABASE_URL` or `UNDERWRIGHT_TEST_DATABASE_URL`
and skip without it.

## CI (gh-28)

The `postgres` job in `.github/workflows/ci.yml` runs on every PR and push to
`main`, as a matrix over Postgres 16 and 17 service containers. It runs:

```sh
npm run test:pg
```

That script (`scripts/test-pg.mjs`) runs only the pg-gated files, serially (`--no-file-parallelism`,
because they share one database), and writes `pg-results.json`. Then
`scripts/check-pg-ran.mjs` fails the job if any test was skipped, any failed,
or any expected file had zero passes. A skipped pg suite is a red build, not a
green one.

CI only ever targets the throwaway service database `underwright_test`. Never
point `test:pg` at a live board: the suites write fixture tasks (see gh-397).

### Validating locally

```sh
# Positive: with a disposable Postgres, every check prints PASS and exits 0.
DATABASE_URL=postgres://u:p@localhost:5432/underwright_test \
UNDERWRIGHT_TEST_DATABASE_URL=postgres://u:p@localhost:5432/underwright_test \
  npm run test:pg

# Negative: without a database the suites skip, check-pg-ran prints FAIL, exit 1.
env -u DATABASE_URL -u UNDERWRIGHT_TEST_DATABASE_URL npm run test:pg; echo "exit=$?"
```

The pg-gated file list is derived, not hardcoded: `scripts/pg-test-files.mjs`
selects every `test/*.test.ts` that reads `DATABASE_URL` /
`UNDERWRIGHT_TEST_DATABASE_URL` from the env and opens a real store
(`PgStore.connect(` or `connectFreshPg(`). A new pg-gated suite is picked up by
`test:pg` and enforced by `check-pg-ran` automatically. Run
`node scripts/pg-test-files.mjs` to print the current list. Prefer
`connectFreshPg` (`test/helpers/pg-fresh.ts`) over hand-written `TRUNCATE`
lists: it clears every table, so it can't name a table that doesn't exist.

## Known sqlite/pg divergences

Each divergence is tracked as a follow-up board task. Add a row (and a task)
when the CI run surfaces a new one.

| Area | Divergence | Follow-up |
|------|------------|-----------|
| Code index | `index_code`, `search_symbols` and `find_references` are SQLite-only. On Postgres, `src/server.ts` throws "code index is only available on the SQLite store". | task-83309c47 |
| `search_context` | Semantics differ: Postgres returns no symbol hits, and has different default kinds, query syntax and snippet shape. | task-de5cabc4 |
| Status mirror cursor | `github_status` is SQLite-only: `scripts/sqlite-to-pg.mjs` skips it, and the PgStore port lives in the unmerged PR #596. | #692 |
| Session registry | `test/sessions.test.ts` (pg contract) is not on main yet. Add it to `test:pg` when it lands. | task-b70ebbd6 |

### Divergences fixed when the derived list first ran (gh-28)

Six suites joined `test:pg` once the list was derived. They surfaced:

- `PgStore.billingCharge`: the upsert `SET invocations=invocations+1` is
  ambiguous on Postgres. Now `billing_usage.invocations+1`.
- Test-side type differences: Postgres `COUNT(*)` is `bigint`, returned as a
  string, and `events.data` is `jsonb`, returned already parsed. The tests now
  `CAST(COUNT(*) AS INTEGER)` and accept both shapes for `data`.
- `test/reset-deferral.test.ts` truncated a `node_sessions` table that doesn't
  exist on Postgres. It now uses `connectFreshPg`.
