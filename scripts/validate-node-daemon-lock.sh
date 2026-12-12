#!/usr/bin/env bash
# gh-582 validator. Repro: stale daemon.lock whose pid is recycled by an
# unrelated process must not block `underwright node run`; a lock held by a
# real daemon must. Requires `node` on PATH and a built dist/ (npm run build).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="${DIST:-$ROOT/dist/cli.js}"
DIR="$(mktemp -d)"; FAKE=; A_PID=; SRV=
trap 'kill $FAKE $A_PID $SRV 2>/dev/null; rm -rf "$DIR"' EXIT
fails=0

# A control plane that accepts and never answers keeps a daemon parked in its
# session call (holding the lock) instead of exiting on "connection refused".
node -e 'const s=require("http").createServer(()=>{});s.listen(0,"127.0.0.1",()=>require("fs").writeFileSync(process.argv[1],String(s.address().port)))' "$DIR/port" & SRV=$!
for _ in $(seq 50); do [ -s "$DIR/port" ] && break; sleep 0.1; done
PORT="$(cat "$DIR/port")"

# schema-valid dummy credential (session never completes)
printf '{"version":1,"url":"http://127.0.0.1:'"$PORT"'","node_id":"n","token":"uw_node_%064d","expires_at":"2999-01-01T00:00:00Z","insecure_transport":true}\n' 0 > "$DIR/credential.json"
chmod 600 "$DIR/credential.json"
printf '{"workspaces":{"tmp":"%s"},"scripts":{},"harnesses":{}}\n' "$DIR" > "$DIR/cfg.json"

run_daemon() { timeout 6 node "$DIST" node run --dir "$DIR" --config "$DIR/cfg.json" 2>&1; }

# Case 1 (negative / bug): lock pid held by an unrelated live process
sleep 60 & FAKE=$!
echo "$FAKE" > "$DIR/daemon.lock"
out="$(run_daemon)"
if grep -q "already running" <<<"$out"; then
  echo "FAIL: recycled non-daemon pid treated as live lock"; fails=1
else
  echo "PASS: stale lock with recycled pid was reclaimed"
fi
grep -m1 "stale daemon.lock" <<<"$out" | sed 's/^/  log: /'
kill $FAKE 2>/dev/null; FAKE=
rm -f "$DIR/daemon.lock"

# Case 2 (positive control): a real daemon holding the lock still excludes a peer
node "$DIST" node run --dir "$DIR" --config "$DIR/cfg.json" >/dev/null 2>&1 & A_PID=$!
sleep 2
if run_daemon | grep -q "already running"; then
  echo "PASS: live daemon lock excludes second daemon"
else
  echo "FAIL: second daemon started while live peer held the lock"; fails=1
fi
kill $A_PID 2>/dev/null; A_PID=

exit $fails
