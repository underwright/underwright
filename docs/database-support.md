# Database support matrix

Underwright's control-plane state lives behind `IStore` (`src/istore.ts`).
`openStore()` picks the backend: `DATABASE_URL` set → `PgStore`
(`src/pstore.ts`, [`postgres`](https://github.com/porsager/postgres) driver),
otherwise `SqliteStore` (`src/store.ts`) at `UNDERWRIGHT_DB` (default
`./underwright.db`, better-sqlite3). Both backends implement the same
contract; every mutation flows through store methods that write the audit
log.

`scripts/sqlite-to-pg.mjs` is an idempotent one-shot SQLite → Postgres
migration (`--dry-run`, `--upsert`, `--events-since <iso>`); merged in
[#216](https://github.com/underwright/underwright/pull/216).

## What the labels mean

| Label | Meaning |
|---|---|
| **supported** | Covered by `npm test` / `npm run test:contract` in CI today |
| **production** | Running a real board in the field; automated coverage exists but requires an opt-in test database (see below) |
| **expected** | Should work through the pg-wire `PgStore` path; not verified |
| **planned** | Needs a dialect module behind the ADR-0014 `Dialect` seam — **in progress, not shipped** (gh-200 / gh-206) |
| **by demand** | No work scheduled |

## Matrix

| Engine | Backend | Status | Tracking | Known divergences / notes |
|---|---|---|---|---|
| SQLite (better-sqlite3) | `SqliteStore` | **supported** — default self-hosted store | — | Single-writer, single-host; cannot provide control-plane failover (gh-197) |
| PostgreSQL 14+ (community) | `PgStore` | **production** | gh-28 (CI matrix), gh-83 (conformance suite) | Reference dialect: all constructs in the dialect surface below are native |
| Databricks Lakebase | `PgStore` | **production** | gh-274 | Managed Postgres. OAuth credentials mint per connection via the `UW_PG_TOKEN_CMD` bridge: a shell command whose stdout becomes the password, cached 45 minutes (merged in [#259](https://github.com/underwright/underwright/pull/259)) |
| Neon / RDS / Aurora PostgreSQL | `PgStore` | **expected** | gh-207 | Treated as community PG; transaction-mode poolers (PgBouncer) may break session-scoped settings |
| CockroachDB | `PgStore` | **expected**, unverified | gh-207 | `FOR UPDATE SKIP LOCKED` supported (v23.1+); `::interval` / `make_interval` coverage differs; serializable-only isolation → retries on contention (40001) |
| YugabyteDB (YSQL) | `PgStore` | **expected**, unverified | gh-207 | `SKIP LOCKED` support partial and version-dependent; some `ON CONFLICT` restrictions; DDL-in-transaction limited |
| MySQL 8.0+ / MariaDB 10.6+ | dialect on ADR-0014 seam | **planned** | gh-206 → gh-208 | No `RETURNING` (MariaDB 10.5+ has it for `INSERT`/`DELETE` only); `ON DUPLICATE KEY UPDATE` / `INSERT IGNORE` instead of `ON CONFLICT`; `CAST()` instead of `::`; `NOW() - INTERVAL n MINUTE`; `TINYINT(1)` booleans; `DATETIME` instead of `TIMESTAMPTZ` |
| SQL Server | dialect | **by demand** | — | `OUTPUT INSERTED.*` instead of `RETURNING`; `MERGE` upserts; `UPDLOCK, READPAST` hints instead of `SKIP LOCKED`; `TOP` / `OFFSET FETCH`; `BIT`, `DATETIME2` |

## ADR-0014 status: in progress, not shipped

Multi-database portability — shared SQL plus dialect shims behind a
`Dialect` interface — is an accepted direction (ADR-0014, referenced by
[ADR-0015](adr/0015-pro-oss-build-split.md)) but the ADR document and the
seam are still on the `uw/gh-200` branch behind open PRs
([#205](https://github.com/underwright/underwright/pull/205),
[#215](https://github.com/underwright/underwright/pull/215)); the interface
extraction is gh-206. On `main` today the only dialect-aware code is
localized (e.g. `undeliveredSql` in `src/delivery.ts`). Nothing in this
section is a support claim until the seam merges.

## PgStore dialect surface

Counted in `src/pstore.ts`. Each row is a seam the ADR-0014 `Dialect`
interface will own:

| Construct | Occurrences | Dialect hook |
|---|---|---|
| `RETURNING` | 16 | `insertReturning()` |
| `ON CONFLICT … DO UPDATE/NOTHING` | 10 | `upsert()` |
| `FOR UPDATE` (lease/dequeue paths; 4 with `SKIP LOCKED`) | 6 | `lockRows()` |
| `::` casts (`::int` ×10, `::timestamptz` ×5, `::interval`, `::text`) | 17 | `cast()` / `interval()` |
| `TIMESTAMPTZ DEFAULT now()`, `BOOLEAN` DDL | schema | `ddl()` |
| Boolean literals in predicates | few | `boolLit()` |

Already portable: app-side `randomUUID()` keys, JSON stored as TEXT/JSONB
and parsed in JS, `?` placeholders translated by the driver, no advisory
locks, no `jsonb` operators, no `ILIKE`.

## Running the store tests against Postgres

Every `npm test` run exercises SQLite. The concurrent Postgres contract
tests (`test/node-postgres.test.ts` and the `pg backend` paths) run only
when `UNDERWRIGHT_TEST_DATABASE_URL` points at a **dedicated test
database** — never a production store:

```sh
UNDERWRIGHT_TEST_DATABASE_URL=postgres://user:pass@host:5432/uw_test npm test
```

A standing CI matrix for Postgres is tracked in gh-28; a single IStore
conformance suite that runs against every backend is gh-83. Until those
land, "supported" above means CI-covered and "production" means
field-proven with opt-in automated coverage.
