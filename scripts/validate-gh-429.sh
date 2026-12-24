#!/usr/bin/env bash
# gh-429 validator: burn-in gate of omnigent-retire-docker-postgres.sh.
# Requires: bash, GNU date, sha256sum. No docker needed — uses fixture logs
# (--log-file mode skips live health/env/pg_restore checks). Fixtures are
# created in a temp dir and removed on exit.
#
# Optional live mode: LIVE=1 (run on the docker host) also checks the real
# gate and the archive; expected to FAIL while burn-in is unmet.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
S="$here/omnigent-retire-docker-postgres.sh"
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
rc=0
expect() { # name expected_exit args...
  local name=$1 want=$2; shift 2
  local out; out=$(bash "$S" "$@" 2>&1); local got=$?
  if [ "$got" = "$want" ]; then echo "PASS: $name"; else echo "FAIL: $name (exit $got, want $want)"; echo "$out" | sed 's/^/    /'; rc=1; fi
}
NOW=2026-12-20T00:00:00Z

cat > "$t/clean.log" <<'EOF'
2026-12-10T00:00:00.000Z INFO: started
2026-12-10T17:33:19.036Z sqlalchemy.exc.OperationalError: connection failed: SSL error: unexpected eof
2026-12-19T12:00:00.000Z INFO: GET /health 200
EOF
cat > "$t/recent-error.log" <<'EOF'
2026-12-01T00:00:00.000Z INFO: started
2026-12-18T09:00:00.000Z psycopg.OperationalError: connection failed: SSL error: unexpected eof
EOF
cat > "$t/short.log" <<'EOF'
2026-12-17T00:00:00.000Z INFO: started
EOF
printf 'dumpbytes' > "$t/a.dump"; (cd "$t" && sha256sum a.dump > a.dump.sha256)
printf 'dumpbytes' > "$t/b.dump"; echo "0000000000000000000000000000000000000000000000000000000000000000  b.dump" > "$t/b.dump.sha256"

# Positive: 7+ days coverage, last error older than the window, good dump.
expect "clean burn-in passes gate"            0 check --log-file "$t/clean.log" --now "$NOW"
expect "clean burn-in + verified dump passes" 0 check --log-file "$t/clean.log" --now "$NOW" --dump "$t/a.dump"
# Negative: error inside window, insufficient coverage, bad dump, unsafe execute.
expect "DB error within window refuses"       1 check --log-file "$t/recent-error.log" --now "$NOW"
expect "short log coverage refuses"           1 check --log-file "$t/short.log" --now "$NOW"
expect "checksum mismatch refuses"            1 check --log-file "$t/clean.log" --now "$NOW" --dump "$t/b.dump"
expect "execute without --yes refuses"        2 execute --log-file "$t/clean.log" --now "$NOW" --dump "$t/a.dump"
expect "execute after failed gate refuses"    1 execute --log-file "$t/recent-error.log" --now "$NOW" --dump "$t/a.dump" --yes
# Real-incident shape: 2026-12-10 Lakebase errors block retirement on 2026-12-11.
expect "gate blocks on 2026-12-11 (real errors 12-10)" 1 check --log-file "$t/clean.log" --now 2026-12-11T08:00:00Z

if [ "${LIVE:-0}" = 1 ]; then
  bash "$S" check --dump "${DUMP:?set DUMP=path to archival dump}"; echo "live gate exit $? (0 = ready to retire)"
fi
[ $rc = 0 ] && echo "ALL PASS" || echo "SOME FAILED"
exit $rc
