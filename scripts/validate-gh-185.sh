#!/usr/bin/env bash
# Post-deploy validation for gh-185 (GitHub org polish). Needs an authenticated `gh` that can
# read the underwright org. Prints PASS/FAIL per case and exits non-zero on any failure.
# Usage: scripts/validate-gh-185.sh [org]
set -uo pipefail
ORG="${1:-underwright}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
fails=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; fails=$((fails + 1)); }

# profile-readme (positive): .github repo is public and profile/README.md matches the source here.
vis=$(gh api "repos/$ORG/.github" -q .visibility 2>/dev/null)
[ "$vis" = "public" ] && pass "profile-readme: $ORG/.github is public" || fail "profile-readme: $ORG/.github missing or not public ($vis)"
remote=$(gh api "repos/$ORG/.github/contents/profile/README.md" -H 'Accept: application/vnd.github.raw' 2>/dev/null)
if [ -n "$remote" ] && [ "$remote" = "$(cat "$ROOT/docs/github-org/profile/README.md")" ]; then
  pass "profile-readme: profile/README.md matches docs/github-org/profile/README.md"
else
  fail "profile-readme: profile/README.md missing or out of sync with docs/github-org/profile/README.md"
fi
# profile-readme (negative): the members-only path must not be used for the public profile.
if gh api "repos/$ORG/.github-private/contents/profile/README.md" >/dev/null 2>&1; then
  fail "profile-readme: .github-private/profile/README.md exists (members-only; public profile belongs in .github)"
else
  pass "profile-readme: no members-only .github-private profile shadowing the public one"
fi

# repo-metadata: every public, non-archived repo has description, homepage and core topics.
core="ai-agents coding-agents mcp"
repos=$(gh repo list "$ORG" --visibility public --no-archived --limit 200 \
  --json name,description,homepageUrl,repositoryTopics \
  -q '.[] | [.name, (.description // ""), (.homepageUrl // ""), ([.repositoryTopics[]?.name] | join(","))] | @tsv')
[ -n "$repos" ] || fail "repo-metadata: no public repos listed for $ORG"
while IFS=$'\t' read -r name desc home topics; do
  [ -n "$name" ] || continue
  [ -n "$desc" ] && pass "repo-metadata: $name has a description" || fail "repo-metadata: $name has no description"
  [[ "$home" == https://* ]] && pass "repo-metadata: $name homepage $home" || fail "repo-metadata: $name has no https homepage"
  for t in $core; do
    [[ ",$topics," == *",$t,"* ]] && pass "repo-metadata: $name has topic $t" || fail "repo-metadata: $name missing core topic $t"
  done
done <<< "$repos"

# pinned-repos: underwright first, then metewright. UI-only; fails until an org owner pins them.
pinned=$(gh api graphql -F org="$ORG" -f query='query($org:String!){organization(login:$org){pinnedItems(first:6){nodes{... on Repository{name}}}}}' \
  -q '[.data.organization.pinnedItems.nodes[].name] | join(",")' 2>/dev/null)
[[ "$pinned" == underwright,metewright* ]] && pass "pinned-repos: $pinned" || fail "pinned-repos: expected underwright,metewright first, got '${pinned}'"

# social-preview: asset committed at 1280x640 and uploaded (custom OG image in use).
png="$ROOT/docs/assets/social-preview.png"
if [ -f "$png" ]; then
  dims=$(od -An -tu1 -j16 -N8 "$png" | awk '{print $1*16777216+$2*65536+$3*256+$4 "x" $5*16777216+$6*65536+$7*256+$8}')
  [ "$dims" = "1280x640" ] && pass "social-preview: asset is 1280x640" || fail "social-preview: asset is $dims, want 1280x640"
else
  fail "social-preview: $png not committed"
fi
og=$(gh api graphql -F org="$ORG" -f query='query($org:String!){repository(owner:$org,name:"underwright"){usesCustomOpenGraphImage}}' \
  -q .data.repository.usesCustomOpenGraphImage 2>/dev/null)
[ "$og" = "true" ] && pass "social-preview: usesCustomOpenGraphImage=true" || fail "social-preview: usesCustomOpenGraphImage=$og (upload in Settings → Social preview)"

# negative: a repo that does not exist must not read as having metadata (guards a vacuous pass).
if gh api "repos/$ORG/does-not-exist-gh-185" >/dev/null 2>&1; then
  fail "negative: nonexistent repo unexpectedly resolved"
else
  pass "negative: nonexistent repo is rejected by the API"
fi

echo "---"
[ "$fails" -eq 0 ] && { echo "ALL PASS"; exit 0; } || { echo "$fails FAILED"; exit 1; }
