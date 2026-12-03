#!/usr/bin/env bash
# Post-deploy check for gh-284: the node daemon is managed from exactly one
# systemd scope, the self-update timer restarts that scope, and
# `service install` refuses to add a unit in the other scope.
#
# Run it on the node host as the user that owns the daemon (root on yoga):
#   scripts/check-node-unit-scope.sh
#   UW="node /root/code/underwright/dist/cli.js" scripts/check-node-unit-scope.sh
#
# Env:
#   UW                 underwright CLI command (default: underwright, else node dist/cli.js)
#   UNIT               unit name (default: underwright-node)
#   UPDATER            updater unit stem (default: underwright-node-update)
#   UPDATER_OPTIONAL=1 SKIP (not FAIL) the updater check when no updater unit exists
#
# Each case prints PASS/FAIL/SKIP. Exit status is non-zero if any case FAILs.
# Read-only: the negative case uses `service install --check`, which runs only
# the scope preflight and writes nothing.
set -u

UNIT="${UNIT:-underwright-node}"
UPDATER="${UPDATER:-underwright-node-update}"
if [ -z "${UW:-}" ]; then
  if command -v underwright >/dev/null 2>&1; then UW="underwright"
  else UW="node $(cd "$(dirname "$0")/.." && pwd)/dist/cli.js"; fi
fi

# Timers/ssh sessions often lack the user-bus env; systemctl --user needs it.
if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then export XDG_RUNTIME_DIR="/run/user/$(id -u)"; fi

fails=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; fails=$((fails + 1)); }
skip() { echo "SKIP  $1"; }

json_get() { # json_get <json> <python expr on d>
  python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print(eval(sys.argv[1]))' "$2" <<<"$1"
}

# --- Case 1 (positive): exactly one scope owns the node unit -------------------
status_json="$($UW service status node --name "$UNIT" 2>/dev/null)"
status_rc=$?
if [ -z "$status_json" ]; then
  fail "single-scope: '$UW service status node' produced no output (rc=$status_rc)"
  owner="none"
else
  owner="$(json_get "$status_json" 'd["owner"]')"
  duplicate="$(json_get "$status_json" 'd["duplicate"]')"
  sys_line="$(json_get "$status_json" '"present=%s enabled=%s active=%s" % (d["scopes"]["system"]["present"], d["scopes"]["system"]["enabled"], d["scopes"]["system"]["active"])')"
  usr_line="$(json_get "$status_json" '"present=%s enabled=%s active=%s" % (d["scopes"]["user"]["present"], d["scopes"]["user"]["enabled"], d["scopes"]["user"]["active"])')"
  echo "      system: $sys_line"
  echo "      user:   $usr_line"
  if [ "$duplicate" = "False" ] && { [ "$owner" = "system" ] || [ "$owner" = "user" ]; } && [ "$status_rc" -eq 0 ]; then
    owner_enabled="$(json_get "$status_json" "d['scopes']['$owner']['enabled']")"
    if [ "$owner_enabled" = "enabled" ]; then
      pass "single-scope: $UNIT.service enabled+active only in $owner scope"
    else
      fail "single-scope: $owner unit is active but is-enabled=$owner_enabled (will not survive reboot)"
    fi
  else
    fail "single-scope: owner=$owner duplicate=$duplicate status_rc=$status_rc (want one active scope, no duplicate)"
  fi
fi

# --- Case 2 (positive): the updater restarts the owning scope ------------------
updater_exec=""
for scope in "" "--user"; do
  for kind in service timer; do
    out="$(systemctl $scope cat "$UPDATER.$kind" 2>/dev/null)" || continue
    line="$(grep -E '^ExecStart=' <<<"$out" | tail -1)"
    [ -n "$line" ] && updater_exec="$line" && break 2
  done
done
if [ -z "$updater_exec" ]; then
  if [ "${UPDATER_OPTIONAL:-0}" = "1" ]; then skip "updater-scope: no $UPDATER unit on this host"
  else fail "updater-scope: no $UPDATER.service found in either scope (set UPDATER_OPTIONAL=1 if this host has none)"; fi
else
  echo "      $updater_exec"
  if ! grep -q -- "$UNIT" <<<"$updater_exec"; then
    fail "updater-scope: updater does not reference $UNIT"
  elif [ "$owner" = "user" ] && grep -q -- '--system' <<<"$updater_exec"; then
    fail "updater-scope: daemon is owned by the user unit but updater restarts --system"
  elif [ "$owner" = "system" ] && ! grep -q -- '--system' <<<"$updater_exec"; then
    fail "updater-scope: daemon is owned by the system unit but updater does not pass --system"
  elif [ "$owner" != "system" ] && [ "$owner" != "user" ]; then
    fail "updater-scope: cannot match updater scope, no single owning scope (owner=$owner)"
  else
    pass "updater-scope: updater restarts the $owner unit"
  fi
fi

# --- Case 3 (negative): install in the other scope is refused ------------------
if [ "$owner" = "system" ] || [ "$owner" = "user" ]; then
  if [ "$owner" = "user" ]; then other_flag="--system"; other="system"; else other_flag=""; other="user"; fi
  out="$($UW service install node --name "$UNIT" $other_flag --check 2>&1)"
  rc=$?
  if [ "$rc" -ne 0 ] && grep -q "refusing to install $UNIT.service in $other scope" <<<"$out"; then
    pass "cross-scope-refused: install in $other scope rejected (rc=$rc)"
  else
    fail "cross-scope-refused: install in $other scope was not refused (rc=$rc): $out"
  fi
  # Control: the same-scope preflight still succeeds.
  if [ "$owner" = "system" ]; then own_flag="--system"; else own_flag=""; fi
  out="$($UW service install node --name "$UNIT" $own_flag --check 2>&1)"
  rc=$?
  if [ "$rc" -eq 0 ] && grep -q "preflight ok" <<<"$out"; then
    pass "same-scope-allowed: reinstall preflight in $owner scope accepted"
  else
    fail "same-scope-allowed: reinstall preflight in $owner scope failed (rc=$rc): $out"
  fi
else
  fail "cross-scope-refused: no single owning scope to test against (owner=$owner)"
fi

echo
if [ "$fails" -gt 0 ]; then echo "RESULT: FAIL ($fails case(s) failed)"; exit 1; fi
echo "RESULT: PASS"
