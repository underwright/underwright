#!/usr/bin/env bash
# gh-539 validation: uw-node-update.sh restarts the managed daemon iff the dist
# the unit actually execs changed, and logs the decision.
#   1 positive: checkout update + rebuild changes the exec'd dist → restart;
#               new start time >= dist mtime; log "updated+restarted".
#   2 negative: rerun with no remote delta → PID unchanged; log "no-change".
#   3 positive: global-install unit (ExecStart → separate global dist). Checkout
#               update that does NOT touch the global dist → no restart.
#   4 positive: touch the global dist marker out-of-band under a running daemon
#               (the alandesktop stale-daemon case) → restart.
#   5 negative: rerun after 4 → PID unchanged.
#   6 negative: build failure → no restart.
#   7 log: restart command failing → "updated+restart-failed", exit 1.
# Uses a fake systemctl (state in a temp dir) so it runs without a user bus.
# Prints PASS/FAIL per case and exits non-zero on any failure.
set -uo pipefail
export TZ=UTC UW_NO_LOGGER=1

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
UPDATE="$ROOT/scripts/uw-node-update.sh"
TMP="$(mktemp -d /tmp/uw-validate-539-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0
check() { # name ok detail
  if [[ "$2" == 0 ]]; then PASS=$((PASS+1)); echo "PASS $1"
  else FAIL=$((FAIL+1)); echo "FAIL $1 — $3"; fi
}

# --- fake systemctl ---------------------------------------------------------
STATE="$TMP/svc"; mkdir -p "$STATE"
cat > "$TMP/systemctl" <<'EOF'
#!/usr/bin/env bash
S="$FAKE_SVC_STATE"
args=("$@"); prop=""
for ((i=0;i<${#args[@]};i++)); do [[ "${args[$i]}" == -p ]] && prop="${args[$((i+1))]}"; done
case " $* " in
  *" restart "*)
    [[ -f "$S/fail" ]] && exit 1
    echo $(( $(cat "$S/pid") + 1 )) > "$S/pid"; date +%s > "$S/start"; exit 0 ;;
  *" show "*)
    case "$prop" in
      ExecStart) echo "{ path=/usr/bin/node ; argv[]=/usr/bin/node $(cat "$S/cli") node run --config /x/node.json ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }" ;;
      ActiveEnterTimestamp) date -d "@$(cat "$S/start")" '+%a %Y-%m-%d %H:%M:%S %Z' ;;
    esac; exit 0 ;;
esac
exit 0
EOF
chmod +x "$TMP/systemctl"
export SYSTEMCTL="$TMP/systemctl" FAKE_SVC_STATE="$STATE"
svc_started_ago() { echo 1000 > "$STATE/pid"; echo $(( $(date +%s) - $1 )) > "$STATE/start"; }
pid() { cat "$STATE/pid"; }

# --- git fixture: bare origin + checkout tracking uw-test -------------------
export UW_DEPLOY_BRANCH=uw-test GIT_AUTHOR_NAME=v GIT_AUTHOR_EMAIL=v@v GIT_COMMITTER_NAME=v GIT_COMMITTER_EMAIL=v@v
git init -q --bare "$TMP/origin.git"
git clone -q "$TMP/origin.git" "$TMP/seed" 2>/dev/null
( cd "$TMP/seed" && git checkout -q -b uw-test && echo dist/ > .gitignore && echo 0 > v && git add . && git commit -qm init && git push -q origin uw-test )
git clone -q -b uw-test "$TMP/origin.git" "$TMP/repo"
REPO="$TMP/repo"
push_commit() { ( cd "$TMP/seed" && echo "$RANDOM$RANDOM" > v && git commit -qam bump && git push -q origin uw-test ); }
# Build = write a fresh dist with a new build stamp (like npm run build + stamp-build.mjs).
export UW_BUILD_CMD='mkdir -p dist && echo "console.log(1)" > dist/cli.js && node -e "console.log(JSON.stringify({build_time:new Date().toISOString(),n:Math.random()}))" > dist/build-info.json'
( cd "$REPO" && sh -c "$UW_BUILD_CMD" )
touch -d '-1 hour' "$REPO/dist/cli.js" "$REPO/dist/build-info.json"
run() { "$UPDATE" "$REPO" underwright-node.service --user > "$TMP/out" 2>&1; echo $? > "$TMP/rc"; }

# 1 positive: checkout-exec'd dist changes → restart
echo "$REPO/dist/cli.js" > "$STATE/cli"; svc_started_ago 600
push_commit; run
M=$(stat -c %Y "$REPO/dist/build-info.json"); S=$(cat "$STATE/start")
[[ "$(pid)" == 1001 && "$S" -ge "$M" ]] && grep -q 'restart-decision: updated+restarted' "$TMP/out"
check "1 dist changed → restarted, start($S) >= dist mtime($M)" $? "pid=$(pid) out=$(cat "$TMP/out")"

# 2 negative: no delta → no restart
run
[[ "$(pid)" == 1001 ]] && grep -q 'restart-decision: no-change' "$TMP/out" && ! grep -q restarted "$TMP/out"
check "2 no-change update → pid unchanged" $? "pid=$(pid) out=$(cat "$TMP/out")"

# 3 global-install unit: checkout moves, global dist does not → no restart
G="$TMP/global/lib/node_modules/underwright/dist"; mkdir -p "$G"
echo '{"build_time":"old"}' > "$G/build-info.json"; echo x > "$G/cli.js"
touch -d '-1 hour' "$G/build-info.json" "$G/cli.js"
echo "$G/cli.js" > "$STATE/cli"; svc_started_ago 600
push_commit; run
[[ "$(pid)" == 1000 ]] && grep -q 'updated ' "$TMP/out" && grep -q "restart-decision: no-change ($G)" "$TMP/out"
check "3 checkout updated, exec'd global dist unchanged → no restart" $? "pid=$(pid) out=$(cat "$TMP/out")"

# 4 out-of-band global dist refresh under a running daemon → restart
echo '{"build_time":"new"}' > "$G/build-info.json"
run
[[ "$(pid)" == 1001 && "$(cat "$STATE/start")" -ge "$(stat -c %Y "$G/build-info.json")" ]] \
  && grep -q 'restart-decision: updated+restarted.*dist newer than running service' "$TMP/out"
check "4 touched dist marker → restarted, start post-dates dist" $? "pid=$(pid) out=$(cat "$TMP/out")"

# 5 negative: rerun → no restart
run
[[ "$(pid)" == 1001 ]] && grep -q 'restart-decision: no-change' "$TMP/out"
check "5 rerun after restart → pid unchanged" $? "pid=$(pid) out=$(cat "$TMP/out")"

# 6 negative: build failure → no restart
echo "$REPO/dist/cli.js" > "$STATE/cli"; svc_started_ago 0
push_commit; UW_BUILD_CMD='echo partial > dist/cli.js; exit 1' run
[[ "$(pid)" == 1000 && "$(cat "$TMP/rc")" != 0 ]] && grep -q 'build failed' "$TMP/out" && ! grep -q restarted "$TMP/out"
check "6 build failure → no restart, nonzero exit" $? "pid=$(pid) rc=$(cat "$TMP/rc") out=$(cat "$TMP/out")"

# 7 restart failure is logged
( cd "$REPO" && git checkout -q -- . 2>/dev/null )
svc_started_ago 600; touch "$STATE/fail"; push_commit; run; rm -f "$STATE/fail"
[[ "$(cat "$TMP/rc")" == 1 ]] && grep -q 'restart-decision: updated+restart-failed' "$TMP/out"
check "7 restart failure → logged updated+restart-failed, exit 1" $? "rc=$(cat "$TMP/rc") out=$(cat "$TMP/out")"

echo "gh-539: $PASS passed, $FAIL failed"
[[ $FAIL == 0 ]]
