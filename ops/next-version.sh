#!/usr/bin/env bash
# Prints the next release tag. Reads existing tag names on stdin; anything that is not
# vMAJOR.MINOR.PATCH is ignored. With no tags yet, the first release is v0.1.0 for "minor",
# v0.0.1 for "patch" and v1.0.0 for "major".
#
#   git tag --list | ops/next-version.sh minor
set -euo pipefail

bump="${1:-}"
case "$bump" in
  patch | minor | major) ;;
  *)
    echo "usage: next-version.sh patch|minor|major  (tag names on stdin)" >&2
    exit 2
    ;;
esac

latest="$({ grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true; } | sort -V | tail -n 1)"
latest="${latest:-v0.0.0}"

IFS=. read -r major minor patch <<<"${latest#v}"
case "$bump" in
  major) major=$((major + 1)); minor=0; patch=0 ;;
  minor) minor=$((minor + 1)); patch=0 ;;
  patch) patch=$((patch + 1)) ;;
esac
echo "v${major}.${minor}.${patch}"
