#!/usr/bin/env bash
# Post-deploy validation for gh-409: Omnigent backend store on Lakebase Postgres.
#
# Run on alandesktop (needs docker + psql). Secrets come from the environment,
# never from this file:
#   LAKEBASE_DSN   postgresql://omnigent_svc:<pw>@ep-misty-pine-ebzegdfu.database.southcentralus.azuredatabricks.net/omnigent?sslmode=require
#   OMNIGENT_URL   default http://localhost:8000
#   DOCKER_PG      docker postgres container name, default omnigent-postgres-1
#   DOCKER_PG_DB / DOCKER_PG_USER   default omnigent / omnigent
#
# Cases (each prints PASS/FAIL; exit non-zero on any FAIL):
#   cutover-verified  [+] /health 200
#                     [+] pg_stat_activity on Lakebase shows >=1 omnigent_svc connection
#                     [-] docker postgres has no client connections from the server
#   row-parity        [+] exact row counts match for every table in public schema (docker vs Lakebase)
#                     [-] a deliberately bogus table name is reported missing (comparison is not vacuous)
#   rollback-path     [+] docker postgres container is running (rollback target retained)
#                     [-] the override file exists (otherwise we are NOT on Lakebase)
set -u
: "${LAKEBASE_DSN:?set LAKEBASE_DSN (do not commit it)}"
OMNIGENT_URL="${OMNIGENT_URL:-http://localhost:8000}"
DOCKER_PG="${DOCKER_PG:-omnigent-postgres-1}"
DOCKER_PG_DB="${DOCKER_PG_DB:-omnigent}"
DOCKER_PG_USER="${DOCKER_PG_USER:-omnigent}"
OVERRIDE="${OVERRIDE:-deploy/docker/docker-compose.override.yml}"
fail=0
pass() { echo "PASS $*"; }
bad()  { echo "FAIL $*"; fail=1; }
lb()   { psql "$LAKEBASE_DSN" -XAtq -c "$1"; }
dk()   { docker exec "$DOCKER_PG" psql -U "$DOCKER_PG_USER" -d "$DOCKER_PG_DB" -XAtq -c "$1"; }

# --- cutover-verified
code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 "$OMNIGENT_URL/health")
[ "$code" = 200 ] && pass "cutover-verified health=200" || bad "cutover-verified health=$code"

n=$(lb "select count(*) from pg_stat_activity where datname='omnigent' and usename='omnigent_svc' and pid<>pg_backend_pid()" 2>&1)
[[ "$n" =~ ^[0-9]+$ && "$n" -ge 1 ]] && pass "cutover-verified lakebase omnigent_svc connections=$n" \
  || bad "cutover-verified lakebase omnigent_svc connections=$n"

d=$(dk "select count(*) from pg_stat_activity where datname='$DOCKER_PG_DB' and pid<>pg_backend_pid() and backend_type='client backend'" 2>&1)
[ "$d" = 0 ] && pass "cutover-verified (negative) docker postgres client connections=0" \
  || bad "cutover-verified (negative) docker postgres client connections=$d (server still bound to old db?)"

# --- row-parity
tables=$(dk "select tablename from pg_tables where schemaname='public' order by 1")
count=0
for t in $tables; do
  a=$(dk "select count(*) from public.\"$t\"" 2>&1); b=$(lb "select count(*) from public.\"$t\"" 2>&1)
  count=$((count+1))
  # Lakebase keeps accepting writes after cutover, so Lakebase >= source is expected
  # for live tables; EXACT parity is checked against the cutover snapshot via PARITY_EXACT=1.
  if [ "${PARITY_EXACT:-0}" = 1 ]; then ok=$([ "$a" = "$b" ] && echo 1 || echo 0)
  else ok=$([[ "$a" =~ ^[0-9]+$ && "$b" =~ ^[0-9]+$ && "$b" -ge "$a" ]] && echo 1 || echo 0); fi
  [ "$ok" = 1 ] && pass "row-parity $t docker=$a lakebase=$b" || bad "row-parity $t docker=$a lakebase=$b"
done
[ "$count" -ge 20 ] && pass "row-parity compared $count tables" || bad "row-parity only $count tables found (expected 20)"
x=$(lb "select count(*) from public.\"__gh409_no_such_table__\"" 2>&1)
[[ "$x" == *"does not exist"* ]] && pass "row-parity (negative) missing table is detected" \
  || bad "row-parity (negative) missing table not detected: $x"

# --- rollback-path
st=$(docker inspect -f '{{.State.Running}}' "$DOCKER_PG" 2>&1)
[ "$st" = true ] && pass "rollback-path docker postgres retained and running" || bad "rollback-path docker postgres running=$st"
[ -f "$OVERRIDE" ] && pass "rollback-path (negative) override present, so rollback = rm override && docker compose up -d" \
  || bad "rollback-path (negative) $OVERRIDE missing; server is not pointed at Lakebase"

[ "$fail" = 0 ] && echo "ALL PASS" || echo "SOME FAILED"
exit "$fail"
