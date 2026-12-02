#!/usr/bin/env bash
# Owner step for gh-185: create underwright/.github (if missing) and publish profile/README.md
# from docs/github-org/profile/README.md. Needs an org owner (or a member allowed to create repos).
# Rerunnable: it only commits when the README changed.
set -euo pipefail
ORG="${1:-underwright}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if ! gh api "repos/$ORG/.github" >/dev/null 2>&1; then
  gh repo create "$ORG/.github" --public --homepage "https://github.com/$ORG" \
    --description "Org profile and community health defaults for the Underwright GitHub org"
fi
gh repo edit "$ORG/.github" --add-topic ai-agents,coding-agents,mcp,github-profile
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
if ! gh repo clone "$ORG/.github" "$T/r" -- -q 2>/dev/null || [ -z "$(ls -A "$T/r" 2>/dev/null | grep -v '^.git$')" ]; then
  rm -rf "$T/r"; mkdir -p "$T/r"; git -C "$T/r" init -q -b main
  git -C "$T/r" remote add origin "https://github.com/$ORG/.github.git"
fi
mkdir -p "$T/r/profile"
cp "$ROOT/docs/github-org/profile/README.md" "$T/r/profile/README.md"
git -C "$T/r" add profile/README.md
if git -C "$T/r" diff --cached --quiet; then echo "profile README already up to date"; exit 0; fi
git -C "$T/r" commit -q -m "Update org profile README from underwright/underwright docs/github-org"
git -C "$T/r" push -q -u origin main
echo "published https://github.com/$ORG"
