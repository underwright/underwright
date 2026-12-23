#!/usr/bin/env bash
# Validator for review task-4f241595 (task-31aa1a24 / gh-51 Databricks platform auth).
# Requires: git, node 18+, npm deps installed in the repo root (node_modules), network-free.
# Usage: scripts/review/task-4f241595-validate.sh [ref]   (default: origin/wip/dirty-main-salvage)
# Setup: temp git worktree of <ref>; teardown: worktree removed on exit.
# Expect against the unfixed ref: POSITIVE PASS, NEGATIVE F1/F2 FAIL (exit 1). After fixes: all PASS.
set -u
REF="${1:-origin/wip/dirty-main-salvage}"
ROOT="$(git rev-parse --show-toplevel)"
SRC_NM="$(git -C "$ROOT" worktree list --porcelain | awk '/^worktree /{print $2; exit}')/node_modules"
WT="$(mktemp -d)/wt"
cleanup() { git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1; }
trap cleanup EXIT
git -C "$ROOT" worktree add -q --detach "$WT" "$REF" || { echo "FAIL: cannot check out $REF"; exit 2; }
ln -s "$SRC_NM" "$WT/node_modules"
cp "$ROOT/scripts/review/task-4f241595-platform-auth.test.ts.txt" "$WT/test/zz-review-4f241595.test.ts"
cd "$WT"
OUT="$(npx vitest run test/zz-review-4f241595.test.ts --reporter=verbose 2>&1)"
rc=0
while IFS= read -r line; do
  case "$line" in
    *"✓"*"task-4f241595"*) echo "PASS: ${line##*> }";;
    *"×"*"task-4f241595"*|*"✗"*"task-4f241595"*) echo "FAIL: ${line##*> }"; rc=1;;
  esac
done <<< "$OUT"
grep -q "Tests .*passed" <<< "$OUT" || rc=1
grep -q "failed" <<< "$OUT" && rc=1
[ $rc -eq 0 ] && echo "RESULT: PASS" || echo "RESULT: FAIL"
exit $rc
