#!/usr/bin/env bash
# Validator for gh-87 (branch/worktree hygiene sweep tooling).
# Requires: bash, git, node 18+. Self-contained: builds a throwaway repo under
# mktemp, deletes it on exit. Touches no real repo state.
#
# Positive: the inventory classifies a merged branch as merged; a sweep record
#           of merged / .mcp.json-only branches verifies clean (exit 0).
# Negative: a deleted branch carrying real unique work, or whose commit object
#           is gone, makes the verifier FAIL (exit non-zero); --apply never
#           deletes a branch with unique work.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
INV="$HERE/branch-hygiene.mjs"; VER="$HERE/branch-hygiene-verify.mjs"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; fails=$((fails+1)); }

R="$T/repo"; git init -q -b main "$R"; cd "$R"
git config user.email v@example.invalid; git config user.name validator
echo a > a.txt; git add a.txt; git commit -qm base
git checkout -qb merged-br; echo m > m.txt; git add m.txt; git commit -qm merged
git checkout -q main; git merge -q --ff-only merged-br
git checkout -qb chore-br; echo '{}' > .mcp.json; git add .mcp.json; git commit -qm "chore: untrack harness config files"
git checkout -qb unique-br main; echo u > u.txt; git add u.txt; git commit -qm "real work"
git checkout -q main
MERGED=$(git rev-parse merged-br); CHORE=$(git rev-parse chore-br); UNIQUE=$(git rev-parse unique-br)

# P1: inventory classifies merged-br as merged and unique-br as stale.
J=$(node "$INV" --repo "$R" --json --base main 2>/dev/null)
echo "$J" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const L=JSON.parse(s).local;const v=n=>(L.find(b=>b.name===n)||{}).verdict;process.exit(v("merged-br")==="merged"&&v("unique-br")==="stale"?0:1)})' \
  && pass "inventory: merged-br=merged, unique-br=stale" || fail "inventory classification"

# P2: --apply deletes merged-br but keeps unique-br (and chore-br, which is not reachable).
node "$INV" --repo "$R" --apply --base main >/dev/null 2>&1
if ! git show-ref -q refs/heads/merged-br && git show-ref -q refs/heads/unique-br; then
  pass "--apply deleted merged branch, preserved branch with unique work"
else fail "--apply deletion set"; fi

# P3: verifier passes on a record of merged + chore-only deletions.
printf 'git branch merged-br %s\ngit branch chore-br %s\n' "$MERGED" "$CHORE" > "$T/ok.sh"
node "$VER" --repo "$R" --base main "$T/ok.sh" >/dev/null && pass "verifier: merged + chore-only record verifies" || fail "verifier rejected a clean record"

# N1: verifier fails when a deleted branch carried unique work.
printf 'git branch unique-br %s\n' "$UNIQUE" > "$T/bad.sh"
node "$VER" --repo "$R" --base main "$T/bad.sh" >/dev/null && fail "verifier accepted a branch with unique work" || pass "verifier: unique work flagged (non-zero)"

# N2: verifier fails when the commit object is missing (not restorable).
printf 'git branch ghost %s\n' 0123456789abcdef0123456789abcdef01234567 > "$T/ghost.sh"
node "$VER" --repo "$R" --base main "$T/ghost.sh" >/dev/null && fail "verifier accepted a missing commit" || pass "verifier: missing commit flagged (non-zero)"

echo "---"; [ $fails -eq 0 ] && { echo "ALL PASS"; exit 0; } || { echo "$fails FAILED"; exit 1; }
