#!/usr/bin/env bash
# gh-60 post-deploy validator for the non-MCP agent API (docs/agent-api.md).
# Requires: bash, curl, node; the underwright CLI (UW_CLI, default: dist/cli.js
# in this checkout, else `underwright` on PATH). Read-only: calls tools/list,
# board and a 401 probe — no fixtures, no setup/teardown needed.
# Usage: UNDERWRIGHT_URL=http://host:8741 UNDERWRIGHT_TOKEN=... scripts/validate-agent-api.sh
set -u
BASE="${UNDERWRIGHT_URL:?set UNDERWRIGHT_URL to the board base URL}"
BASE="${BASE%/}"; BASE="${BASE%/mcp}"
MCP="$BASE/mcp"
TOKEN="${UNDERWRIGHT_TOKEN:?set UNDERWRIGHT_TOKEN to the board admin token}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
if [ -n "${UW_CLI:-}" ]; then CLI=($UW_CLI)
elif [ -f "$HERE/dist/cli.js" ]; then CLI=(node "$HERE/dist/cli.js")
else CLI=(underwright); fi
fails=0
check() { if [ "$2" = "0" ]; then echo "PASS $1"; else echo "FAIL $1 ${3:-}"; fails=$((fails+1)); fi; }
post() { curl -sS -o /tmp/uw-api-$$.out -w '%{http_code}' "$MCP" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' "$@"; }
LIST='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
BOARD='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"board","arguments":{}}}'

# Positive: raw JSON-RPC tools/list and tools/call with the bearer.
code=$(post -H "Authorization: Bearer $TOKEN" -d "$LIST")
grep -q '"claim_task"' /tmp/uw-api-$$.out; check "raw tools/list lists claim_task (http $code)" $? "$(head -c 300 /tmp/uw-api-$$.out)"
code=$(post -H "Authorization: Bearer $TOKEN" -d "$BOARD")
grep -q '"result"' /tmp/uw-api-$$.out && ! grep -q '"isError":true' /tmp/uw-api-$$.out; check "raw tools/call board returns result (http $code)" $? "$(head -c 300 /tmp/uw-api-$$.out)"

# Negative: no bearer / wrong bearer -> 401.
code=$(post -d "$BOARD"); [ "$code" = "401" ]; check "missing bearer -> 401 (got $code)" $?
code=$(post -H "Authorization: Bearer wrong-$$" -d "$BOARD"); [ "$code" = "401" ]; check "wrong bearer -> 401 (got $code)" $?
rm -f /tmp/uw-api-$$.out

# Positive: CLI wrapper.
out=$(UNDERWRIGHT_URL="$BASE" UNDERWRIGHT_TOKEN="$TOKEN" "${CLI[@]}" api --list 2>&1); rc=$?
[ $rc = 0 ] && grep -q '^board' <<<"$out"; check "underwright api --list (exit $rc)" $? "$(head -c 300 <<<"$out")"
out=$(UNDERWRIGHT_URL="$BASE" UNDERWRIGHT_TOKEN="$TOKEN" "${CLI[@]}" api board 2>&1); rc=$?
[ $rc = 0 ]; check "underwright api board (exit $rc)" $? "$(head -c 300 <<<"$out")"
# Negative: CLI with a wrong token exits 2 and names the 401.
out=$(UNDERWRIGHT_URL="$BASE" UNDERWRIGHT_TOKEN="wrong-$$" "${CLI[@]}" api board 2>&1); rc=$?
[ $rc = 2 ] && grep -q 401 <<<"$out"; check "underwright api with wrong token exits 2 (exit $rc)" $?

echo "$([ $fails = 0 ] && echo ALL PASS || echo "$fails FAILED")"
exit $((fails > 0))
