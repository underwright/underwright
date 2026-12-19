#!/usr/bin/env bash
# gh-46 validator: Kimi Code MCP recipe in docs/multi-harness.md + optional live probe.
# Requires: bash, grep. Optional: Kimi Code CLI (kimi / ~/.kimi-code/bin/kimi) for the
# live checks; UNDERWRIGHT_TOKEN and a job worktree with .kimi-code/mcp.json for --live.
# No fixtures/teardown: read-only except the --live probe, which spends Kimi quota.
# Usage: scripts/validate-gh-46-kimi.sh [--live]
set -u
cd "$(dirname "$0")/.."
DOC=docs/multi-harness.md; fail=0
pass() { echo "PASS: $*"; }; bad() { echo "FAIL: $*"; fail=1; }
section=$(awk '/^### Kimi Code/{f=1;print;next} /^### /{f=0} f' "$DOC")

# positive: doc names the real user-level path, trust var, and headless flags
grep -q '~/.kimi-code/mcp.json' <<<"$section" && pass "doc names ~/.kimi-code/mcp.json" || bad "doc missing ~/.kimi-code/mcp.json"
grep -q 'KIMI_CODE_TRUST_WORKSPACE=1' <<<"$section" && pass "doc names trust var" || bad "doc missing KIMI_CODE_TRUST_WORKSPACE=1"
grep -q -- '--auto -p' <<<"$section" && pass "doc gives headless --auto -p" || bad "doc missing headless flags"
# negative: the stale recipe (legacy dir as config path, nonexistent subcommand) is gone
grep -q 'stores servers in `~/.kimi/mcp.json`' <<<"$section" && bad "doc still points at legacy ~/.kimi/mcp.json" || pass "legacy ~/.kimi path not recommended"
grep -q '^kimi mcp add' <<<"$section" && bad "doc still shows runnable 'kimi mcp add'" || pass "no runnable 'kimi mcp add' block"

KIMI=$(command -v kimi || { [ -x ~/.kimi-code/bin/kimi ] && echo ~/.kimi-code/bin/kimi; })
if [ -n "$KIMI" ]; then
  # negative (live binary): the subcommand the old doc recommended really doesn't exist
  "$KIMI" --help 2>&1 | grep -qE '^\s+mcp\b' && bad "kimi --help lists an mcp subcommand; doc claim is wrong" || pass "kimi $("$KIMI" --version 2>/dev/null) has no 'mcp' subcommand (matches doc)"
  if [ "${1:-}" = "--live" ]; then
    out=$(KIMI_CODE_TRUST_WORKSPACE=1 timeout 300 "$KIMI" --auto -p "Print only the names of your MCP tools from the server 'underwright', one per line. Call no tools." 2>&1); rc=$?
    n=$(grep -cE '(^|__)(board|claim_task|get_task|report_evidence|complete_task)\b' <<<"$out")
    if [ $rc -eq 0 ] && [ "$n" -ge 3 ]; then pass "live kimi session lists underwright tools ($n core matched)"
    else
      log=$(ls -t ~/.kimi-code/sessions/*/*/logs/kimi-code.log 2>/dev/null | head -1)
      if [ -n "$log" ] && grep -q quota_exhausted "$log"; then bad "live probe: kimi quota_exhausted (429) — harness unavailable"
      else bad "live probe: rc=$rc, underwright tools not listed"; fi
    fi
  fi
else
  echo "SKIP: kimi not installed — binary checks not run"
fi
[ $fail -eq 0 ] && echo "RESULT: PASS" || echo "RESULT: FAIL"; exit $fail
