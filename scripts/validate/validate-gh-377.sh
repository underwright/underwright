#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1" >&2; exit 1; }

# Negative: the committed machine-specific MCP config must not be tracked.
if git ls-files --error-unmatch .mcp.json >/dev/null 2>&1; then
  fail ".mcp.json is tracked (machine-specific config/endpoint must not be committed)"
else
  pass ".mcp.json is not tracked"
fi

# Positive: .mcp.json is ignored so local configs stay uncommitted.
if grep -qxF '.mcp.json' .gitignore; then
  pass ".gitignore ignores .mcp.json"
else
  fail ".gitignore missing .mcp.json entry"
fi

# Positive: a redacted example exists for onboarding.
[ -f .mcp.json.example ] || fail ".mcp.json.example missing"
pass ".mcp.json.example exists"

# Negative: the example must not contain machine-local token commands or personal endpoint identity.
if grep -nE 'uw-pg-token|ep-cool-cake-ebbchz6t|alan_l_dennis' .mcp.json.example >/dev/null 2>&1; then
  fail ".mcp.json.example contains machine-specific/internal credential or endpoint data"
else
  pass ".mcp.json.example contains no machine-specific/internal endpoint or token command"
fi

# Positive: init scaffold still includes .mcp.json in its ignore entries.
if grep -q '".mcp.json"' src/init.ts; then
  pass "init scaffold ignore entries include .mcp.json"
else
  fail "src/init.ts does not include .mcp.json in scaffold ignore entries"
fi

echo "ALL CHECKS PASSED"
