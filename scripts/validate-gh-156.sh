#!/usr/bin/env bash
# gh-156 post-deploy validation: WSL host-boot autostart + liveness wiring.
# Requirements: run inside the WSL distro that hosts underwright services
# (Windows interop reachable at /mnt/c). Prints PASS/FAIL, exits non-zero
# on any failure.
set -u
FAIL=0
check() { if [ "$2" -eq 0 ]; then echo "PASS: $1"; else echo "FAIL: $1${3:+ — $3}"; FAIL=1; fi; }

REG=/mnt/c/Windows/System32/reg.exe
WSL=/mnt/c/Windows/System32/wsl.exe

# --- positive: Run key exists and names a wsl.exe -d command ---------------
KEY_OUT=$($REG query "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v UnderwrightWSLBoot 2>/dev/null | tr -d '\0')
echo "$KEY_OUT" | grep -q "wsl.exe -d "; check "Run key UnderwrightWSLBoot boots a WSL distro at logon" $? "$KEY_OUT"

# --- positive: the registered command names a real installed distro --------
# NOTE: `wsl.exe -d X -e cmd` nested-exec from inside WSL is flaky (exit 255
# ~1/3 of the time) and does NOT reflect Windows-side behaviour at logon.
# The reliable invariant from here: the distro named in the key exists in
# `wsl -l -q`.
DISTRO=$(echo "$KEY_OUT" | sed -n 's/.*wsl\.exe -d \([^ ]*\).*/\1/p' | tr -d '\r')
DISTROS=$($WSL -l -q 2>/dev/null | tr -d '\0' | tr -d '\r')
echo "$DISTROS" | grep -qx "$DISTRO"; check "registered command targets installed distro '$DISTRO'" $? "$DISTROS"

# --- positive: linger is on so user units start with the distro --------------
loginctl show-user "$USER" 2>/dev/null | grep -q "Linger=yes"
check "Linger=yes for $USER (units auto-start at distro boot)" $?

# --- positive: the underwright units exist and are enabled -------------------
MISSING=""
for u in underwright-control-plane.service underwright-node.service underwright-recovery-node.service underwright-node-aura.service; do
  systemctl --user is-enabled "$u" >/dev/null 2>&1 || MISSING="$MISSING $u"
done
[ -z "$MISSING" ]; check "underwright units enabled: control-plane, node, recovery-node, node-aura" $? "${MISSING:-none missing}"

# --- positive: node-health + groom-cadence schedule entries in policy ------
for f in underwright.policy.json .uw/control-plane/state/recovery.policy.json; do
  [ -f "$f" ] || { echo "SKIP: $f not present"; continue; }
  NAMES=$(python3 -c "import json;print(' '.join(e['name'] for e in json.load(open('$f')).get('schedule',[])))" 2>/dev/null)
  echo "$NAMES" | grep -q "node-health" && echo "$NAMES" | grep -q "groom-cadence"
  check "schedule entries present in $f (groom-cadence + node-health)" $? "${NAMES:-<none>}"
done

# --- negative: a bogus distro name is not in the installed list --------------
echo "$DISTROS" | grep -qx "underwright-nonexistent-distro"
[ $? -ne 0 ]; check "negative: bogus distro name is rejected by the listing check" $?

# --- negative: schtasks is not the silent fallback (documented mechanism) ---
/mnt/c/Windows/System32/schtasks.exe /query /tn "UnderwrightWSLBoot" >/dev/null 2>&1
[ $? -ne 0 ]; check "negative: no stale schtasks entry shadows the Run key" $?

echo
if [ $FAIL -eq 0 ]; then echo "all checks passed"; else echo "FAILURES present"; exit 1; fi
