# Lakebase migration runbook (gh-274)

Moves a board from a SQLite file to Lakebase (managed Postgres) and pins the
choice in declared config so it cannot drift back (the gh-272 split-brain).

Boards in scope: main (:8741), aura, kraftina, partyline, omnigent, lakehouse.
Run the steps below **once per board**, one board at a time.

## Declared store selection

`UNDERWRIGHT_STORE` is the single source of truth for a board's backend:

| Value | Requires | Behaviour |
|---|---|---|
| `postgres` (alias `pg`, `lakebase`) | `DATABASE_URL` | Opens Postgres. Missing URL → refuses to start; SQLite is never opened. |
| `sqlite` | `DATABASE_URL` **unset** | Opens `UNDERWRIGHT_DB`. Both set → refuses to start. |
| unset | — | Legacy inference (`DATABASE_URL` → Postgres, else SQLite), reported as `declared:false`. |

`GET /health` reports `store: {backend, declared, location}` with credentials
stripped, so "what store is this board on" never needs SSH.

## Per-board procedure

```bash
export UNDERWRIGHT_DB=/path/to/board/underwright.db
export DATABASE_URL=postgres://<user>@<lakebase-host>:5432/<board_db>?sslmode=require
export UW_PG_TOKEN_CMD="uw-pg-token <project> <profile>"   # Lakebase OAuth (optional)

# 1. Schema: start the board once against Postgres (or any CLI command) so
#    PgStore creates its DDL, then stop it.
# 2. Bulk copy while the board is still live on SQLite (idempotent):
node scripts/sqlite-to-pg.mjs
# 3. Counts-before evidence:
npm run build && node scripts/verify-sqlite-pg.mjs --json before.json
# 4. Stop the SQLite board, final catch-up so mutable rows converge:
node scripts/sqlite-to-pg.mjs --upsert
# 5. Counts-after evidence — must print "PASS: migration verified":
node scripts/verify-sqlite-pg.mjs --json after.json
# 6. Cut over: set UNDERWRIGHT_STORE=postgres + DATABASE_URL in the board's
#    service env (underwright service install), restart, then:
UW_VALIDATE_URL=http://<host>:<port> node scripts/validate-gh-274.mjs
# 7. Node auth drill: an enrolled node must reach /nodes/v1/session with its
#    existing token (node_tokens migrated) — `UW_VALIDATE_URL=... node scripts/validate-gh-272.mjs`
#    plus one real node heartbeat in `underwright inventory`.
# 8. Decommission: move the .db file to an archive path (do not delete until
#    the board has run a week on Lakebase).
```

`verify-sqlite-pg.mjs` fails a table when Postgres is behind SQLite, when any
SQLite primary key is absent in Postgres, or when a SQLite table has no
Postgres counterpart (data would be stranded). Postgres being *ahead* passes —
that is post-cutover writes.
