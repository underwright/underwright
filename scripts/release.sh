#!/bin/bash
set -e

# Release script for underwright: bump version, build, test, tag, push
# Usage: scripts/release.sh <version>
# Example: scripts/release.sh 0.2.0

if [ -z "$1" ]; then
  echo "Usage: $0 <version>" >&2
  echo "Example: $0 0.2.0" >&2
  exit 1
fi

VERSION="$1"

# Verify version format (semver: major.minor.patch)
if ! [[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9]+)?$ ]]; then
  echo "Invalid version format: $VERSION (expected semver, e.g., 0.2.0)" >&2
  exit 1
fi

echo "Releasing underwright v$VERSION..."

# Build
echo "Building..."
npm run build

# Test
echo "Testing..."
npm test

# Bump version and create tag (npm version handles both)
# This updates package.json and package-lock.json
echo "Bumping version to $VERSION and creating tag..."
npm version "$VERSION" --no-git-tag-version
git add package.json package-lock.json
git commit -m "chore: release v$VERSION"
git tag -a "v$VERSION" -m "Release v$VERSION"

# Push tag and commit
echo "Pushing to remote..."
git push origin HEAD
git push origin "v$VERSION"

echo "✓ Release v$VERSION complete. CI will publish to npm on tag push."
