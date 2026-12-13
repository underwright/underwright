#!/usr/bin/env bash
# gh-377 validation: no tracked file exposes the internal Lakebase endpoint,
# the personal Lakebase identity, or a machine-local token-command path, and
# .mcp.json stays untracked + ignored.
# Requirements: bash, git; run from anywhere inside the repo checkout.
# Fixtures: none — the negative case builds a throwaway clone in mktemp and
# removes it on exit. Prints PASS/FAIL per case, exits non-zero on failure.
# Usage: scripts/validate-gh-377.sh [rev]   (rev defaults to HEAD)
set -u
FAIL=0
check() { if [ "$2" -eq 0 ]; then echo "PASS: $1"; else echo "FAIL: $1${3:+ — $3}"; FAIL=1; fi; }

ROOT=$(git rev-parse --show-toplevel) || { echo "FAIL: not inside a git repo"; exit 1; }
cd "$ROOT"
REV=${1:-HEAD}

# Leak patterns. Literals are split so this script never matches itself.
PATTERN="ep-cool""-cake|azuredatabricks\\.net|alan_l""_dennis|/home/[a-z]+/\\.local/bin/uw-pg-token"

# scan <rev-or-empty>: git grep tracked content; prints hits, returns 0 if clean.
scan() {
  if [ -n "${1:-}" ]; then git grep -nIE "$PATTERN" "$1" -- ; else git grep -nIE --cached "$PATTERN" -- ; fi
  [ $? -eq 1 ]
}

# --- positive: .mcp.json is not tracked -------------------------------------
! git ls-files --error-unmatch .mcp.json >/dev/null 2>&1
check ".mcp.json is not tracked" $?

# --- positive: .mcp.json is ignored -----------------------------------------
git check-ignore -q .mcp.json
check ".mcp.json is git-ignored" $?

# --- positive: no tracked file on $REV carries a leak pattern ----------------
HITS=$(scan "$REV")
check "no Lakebase host / identity / local token path in $REV" $? "$HITS"

# --- positive: the example config carries placeholders only -----------------
if git cat-file -e "$REV:.mcp.json.example" 2>/dev/null; then
  ! git show "$REV:.mcp.json.example" | grep -qE "$PATTERN|postgres(ql)?://"
  check ".mcp.json.example has no real host/identity/DATABASE_URL" $?
fi

# --- negative: a force-staged leaky .mcp.json is flagged --------------------
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
git clone -q --no-checkout --shared "$ROOT" "$TMP/clone" 2>/dev/null
(
  cd "$TMP/clone" && git read-tree "$(git -C "$ROOT" rev-parse "$REV")" &&
  cp "$ROOT/.gitignore" .gitignore 2>/dev/null
  LEAK_HOST="ep-cool""-cake-000000.database.azuredatabricks"".net"
  LEAK_CMD="/home/someone/.local/bin/uw-pg""-token"
  LEAK_USER="alan_l""_dennis"
  printf '{"env":{"DATABASE_URL":"postgresql://%s@%s/db","UW_PG_TOKEN_CMD":"%s"}}\n' \
    "$LEAK_USER" "$LEAK_HOST" "$LEAK_CMD" > .mcp.json
  git add -f .mcp.json
  HITS=$(git grep -nIE --cached "$PATTERN" -- .mcp.json)
  [ "$(printf '%s\n' "$HITS" | grep -c .)" -ge 1 ]
)
check "scanner flags a force-staged leaky .mcp.json (check is not vacuous)" $?

# --- negative: a plain 'git add' of .mcp.json is refused by .gitignore -------
(
  cd "$TMP/clone" && git rm -q --cached .mcp.json >/dev/null 2>&1
  ! git add .mcp.json 2>/dev/null
)
check "plain 'git add .mcp.json' is refused (ignored file)" $?

[ $FAIL -eq 0 ] && echo "ALL PASS (gh-377)" || echo "SOME CHECKS FAILED (gh-377)"
exit $FAIL
