#!/usr/bin/env bash
# gh-429: retire the pre-cutover dockerized postgres:16 behind Omnigent once
# the Lakebase burn-in exit criteria hold. Runs ON the docker host
# (alandesktop). Default is a read-only gate check; destruction needs
# `execute --yes`.
#
#   omnigent-retire-docker-postgres.sh check   [--days N] [--dump FILE] [--log-file F] [--now ISO]
#   omnigent-retire-docker-postgres.sh execute --dump FILE --yes [--days N]
#
# Burn-in exit criteria (all must hold, else exit 1):
#   1. Server log coverage spans >= N days (default 7). Container recreation
#      truncates `docker logs`; missing history is treated as "not proven".
#   2. Zero DB error lines (OperationalError / connection failed / SSL error)
#      in the server log within the last N days.
#   3. Live mode only: server /health is 200 and its DATABASE_URL does NOT
#      point at the docker `postgres` service.
#   4. When --dump is given: the archival dump exists, matches FILE.sha256,
#      and pg_restore -l lists table data.
#
# execute: re-runs the gate, gates the `postgres` service behind the
# `legacy-pg` compose profile in the override file (keeps upstream compose
# untouched), verifies `up -d --dry-run` no longer starts postgres, then
# stops/removes the container and its volume.
set -euo pipefail

COMPOSE_DIR=${COMPOSE_DIR:-/home/alan/code/omnigent/deploy/docker}
SERVER=${SERVER:-omnigent-omnigent-1}
PG=${PG:-omnigent-postgres-1}
VOLUME=${VOLUME:-omnigent_postgres-data}
HEALTH_URL=${HEALTH_URL:-http://localhost:8000/health}
ERR_RE='OperationalError|connection failed|SSL error'

cmd=${1:-check}; shift || true
days=7 dump="" log_file="" now="" yes=0
while [ $# -gt 0 ]; do
  case "$1" in
    --days) days=$2; shift 2 ;;
    --dump) dump=$2; shift 2 ;;
    --log-file) log_file=$2; shift 2 ;;
    --now) now=$2; shift 2 ;;
    --yes) yes=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
[ -n "$now" ] || now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
cutoff=$(date -u -d "$now - $days days" +%Y-%m-%dT%H:%M:%S)

fail=0
ok()  { echo "PASS: $*"; }
bad() { echo "FAIL: $*"; fail=1; }

gate() {
  local logs
  if [ -n "$log_file" ]; then logs=$(cat "$log_file")
  else logs=$(docker logs --timestamps "$SERVER" 2>&1); fi

  local first; first=$(head -1 <<<"$logs" | cut -c1-19)
  if [[ -n "$first" && ! "$first" > "$cutoff" ]]; then
    ok "log coverage from $first spans >= ${days}d (cutoff $cutoff)"
  else
    bad "log coverage starts ${first:-<empty>}, after cutoff $cutoff — burn-in not provable"
  fi

  local recent
  recent=$(printf '%s\n' "$logs" | grep -E "$ERR_RE" | awk -v c="$cutoff" 'substr($1,1,19) >= c' || true)
  if [ -z "$recent" ]; then
    ok "no DB errors since $cutoff"
  else
    bad "$(printf '%s\n' "$recent" | wc -l) DB error line(s) since $cutoff; last: $(printf '%s\n' "$recent" | tail -1 | cut -c1-160)"
  fi

  if [ -z "$log_file" ]; then
    local code; code=$(curl -s -o /dev/null -w '%{http_code}' "$HEALTH_URL" || true)
    [ "$code" = 200 ] && ok "server health 200" || bad "server health $code"
    if docker inspect "$SERVER" --format '{{range .Config.Env}}{{println .}}{{end}}' \
        | grep '^DATABASE_URL=' | grep -q '@postgres:'; then
      bad "server DATABASE_URL still points at docker postgres"
    else
      ok "server DATABASE_URL is not the docker postgres"
    fi
  fi

  if [ -n "$dump" ]; then
    if [ -s "$dump" ] && [ -f "$dump.sha256" ] && (cd "$(dirname "$dump")" && sha256sum -c --status "$(basename "$dump").sha256"); then
      ok "archival dump $dump checksum verified"
    else
      bad "archival dump $dump missing or checksum mismatch"
    fi
    if [ -z "$log_file" ]; then
      local n; n=$(docker exec -i "$PG" pg_restore -l < "$dump" 2>/dev/null | grep -c 'TABLE DATA' || true)
      [ "${n:-0}" -gt 0 ] && ok "dump lists $n tables of data" || bad "dump has no TABLE DATA entries"
    fi
  fi
}

gate
if [ "$fail" -ne 0 ]; then echo "GATE: FAIL — do not retire"; exit 1; fi
echo "GATE: PASS"
[ "$cmd" = check ] && exit 0
[ "$cmd" = execute ] || { echo "unknown command: $cmd" >&2; exit 2; }
[ -n "$dump" ] || { echo "execute requires --dump" >&2; exit 2; }
[ "$yes" = 1 ] || { echo "execute is destructive; re-run with --yes" >&2; exit 2; }

cd "$COMPOSE_DIR"
ov=docker-compose.override.yml
if ! grep -q 'legacy-pg' "$ov"; then
  cp "$ov" "$ov.pre-gh429"
  cat >> "$ov" <<'EOF'
    # gh-429: docker postgres retired after Lakebase burn-in.
    depends_on:
      postgres:
        condition: service_healthy
        required: false
  postgres:
    profiles: ["legacy-pg"]
EOF
fi
if docker compose up -d --dry-run 2>&1 | grep -q "$PG"; then
  echo "FAIL: compose would still start $PG"; exit 1
fi
docker compose up -d
docker stop "$PG" && docker rm "$PG"
docker volume rm "$VOLUME"
echo "RETIRED: $PG and $VOLUME removed; archive at $dump"
