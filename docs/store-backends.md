# Store backends

The control plane's persistence is pluggable behind one interface. This document
is the contract a backend must satisfy; adding a backend is an additive
implementation of `IStore`, not a change to callers.

## The seam

- `src/istore.ts` — `IStore`, the only surface callers may use. Every method
  returns `Awaitable<T>`: implementations may be synchronous (SQLite) or
  asynchronous (Postgres); call sites always `await`.
- `src/store.ts` — `SqliteStore`, the embedded default (better-sqlite3).
- `src/pstore.ts` — `PgStore`, the managed-Postgres/Lakebase backend (postgres.js).
- `openStore(dbPath)` (in `src/store.ts`) selects the backend:
  `DATABASE_URL` set → `PgStore.connect(DATABASE_URL)`, otherwise SQLite at
  `dbPath` (`UNDERWRIGHT_DB`, default `./underwright.db`).

Rules for callers:

1. **Never touch driver handles.** No `store.db.prepare(...)`, no
   `store.sql\`...\`` outside the backend's own file. If a query the interface
   doesn't cover is genuinely needed (ops tooling, one-off sweeps), use the
   dialect-aware escape hatch `store.query(sql, params)` — `?` placeholders,
   translated to `$n` on Postgres. Anything beyond ANSI SQL + `?` params belongs
   in a named interface method instead.
2. **Never branch on backend type.** If behavior differs between backends, that
   is a contract bug — fix the backend, don't add `instanceof` checks.
3. **Mutations flow through `IStore` methods** so they land in the audit log
   (`events` table via `log`). Raw `query()` writes bypass audit — acceptable
   only for ops repair work.

## What a new backend must satisfy

### Surface

- Implement every `IStore` member, including the watch/analytics methods
  (`watchCandidates`, `isWatchSkipListed`, `blockedTaskSnapshots`,
  `modelEscalationCandidates`, `latestAgentSpec`, `watchBudgetStats`,
  `watchRateStats`) — the healing watches and budget gate depend on them.
- Return shapes must match across backends: counts as numbers (Postgres
  `COUNT` returns `bigint` strings — cast `::int` or convert), timestamps as
  ISO-8601 strings or `Date`, absence as `null` (not `undefined` rows).
- Failures that callers handle (claim conflicts, lease loss, gate refusals)
  return `{ error: string }` objects; they do not throw. Throws are reserved
  for connection/programming errors.

### Schema and migrations

- SQLite DDL lives in `src/schema.ts` (single source, no .sql files); the
  Postgres DDL and additive migrations live in `src/pstore.ts`
  (`DDL`, `PG_JOBS_MIGRATION`, `NODES_SCHEMA`, …). A new backend owns its DDL
  and applies it idempotently at connect time (`CREATE TABLE IF NOT EXISTS`,
  `ADD COLUMN IF NOT EXISTS` style) — there is no external migration runner.
- Migrations must be additive and safe to re-run on a live store.

### Time and ID semantics

- All timestamps are UTC. SQLite stores them as text
  (`datetime('now')` / ISO strings); Postgres uses `TIMESTAMPTZ`. Comparisons
  and day bucketing must be UTC-exact on both (Postgres:
  `(created_at AT TIME ZONE 'UTC')::date`, not session-timezone casts).
- Entity IDs are opaque TEXT (`task-xxxx`, `job-xxxx`, …) generated in JS.
  Monotonic tiebreaks use the events/artifacts integer key where one exists
  (`rowid` on SQLite, `IDENTITY`/`id` on Postgres) — never wall-clock alone.

### Dialect differences to encapsulate

- Placeholders: `?` (SQLite) vs `$n` (Postgres) — hidden behind `query()`.
- JSON: `events.data` is TEXT + `json_extract` on SQLite, `JSONB` +
  `->>'key'` on Postgres.
- Intervals: `datetime('now', '-N minutes')` vs `now() - make_interval(mins => N)`.

### Transactions and concurrency

- Multi-step mutations must be atomic: SQLite uses
  `db.transaction(...).immediate()`; Postgres uses `sql.begin(...)`.
- Graph edits (task dependencies) must serialize against concurrent
  claim/completion checks from other server instances — Postgres takes
  `LOCK TABLE task_dependencies IN SHARE ROW EXCLUSIVE MODE`; an embedded
  backend gets this from the single-writer transaction.
- Leases (claims, jobs, node jobs) are compare-and-swap on expiry timestamps;
  two backends sharing one database must not double-grant.

### Verification

- `test/store.test.ts` is the contract suite: the same expectations run against
  every backend. It always runs against SQLite; it runs against Postgres when
  `UNDERWRIGHT_TEST_DATABASE_URL` points at a dedicated test database (never a
  production store — the suite truncates tables between tests).
- `test/node-postgres.test.ts` covers the node-enrollment/lease concurrency
  contract on Postgres under the same env var.
- A new backend lands with the contract suite passing against it, wired into
  CI the same way.
