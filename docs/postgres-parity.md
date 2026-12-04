# Postgres store: CI coverage and known divergences

`PgStore` (`src/pstore.ts`) implements the same `IStore` contract as the SQLite
store. Its suites are gated on `DATABASE_URL` (and `UNDERWRIGHT_TEST_DATABASE_URL`
for `test/node-postgres.test.ts` and `test/outbox.test.ts`) and skip without it.

## CI (gh-28)

The `postgres` job in `.github/workflows/ci.yml` runs on every PR and push to
`main`, as a matrix over Postgres 16 and 17 service containers. It runs:

```sh
npm run test:pg
```

That script runs only the pg-gated files, serially (`--no-file-parallelism`,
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

When you add a pg-gated test file, add it to both the `test:pg` script in
`package.json` and `PG_TEST_FILES` in `scripts/check-pg-ran.mjs`.

## Known sqlite/pg divergences

Each divergence is tracked as a follow-up board task. Add a row (and a task)
when the CI run surfaces a new one.

| Area | Divergence | Follow-up |
|------|------------|-----------|
| Code index | `index_code`, `search_symbols` and `find_references` are SQLite-only. On Postgres, `src/server.ts` throws "code index is only available on the SQLite store". | task-83309c47 |
| `search_context` | Semantics differ: Postgres returns no symbol hits, and has different default kinds, query syntax and snippet shape. | task-de5cabc4 |
| Session registry | `test/sessions.test.ts` (pg contract) is not on main yet. Add it to `test:pg` when it lands. | task-b70ebbd6 |
