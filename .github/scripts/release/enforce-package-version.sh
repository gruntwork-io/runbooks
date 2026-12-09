#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release whose commit's package.json holds another
# version. The uptick pull request sets package.json's version to the
# release's, without its v, so this shows that pull request merged. A
# beta's keeps its suffix: v0.36.0-beta.1 needs 0.36.0-beta.1, not 0.36.0.
#
# It reads package.json at the release's commit, through GitHub's API: the
# job's checkout is the ref the workflow was started from, not the release's.
#
# Usage: enforce-package-version.sh <version> <commit SHA>
# Or via environment variables:
#   VERSION=v1.2.3 COMMIT=abc123... enforce-package-version.sh
# Environment variables:
#   GH_TOKEN: GitHub token for authentication (required)
#   GITHUB_REPOSITORY: owner/repo, which GitHub Actions sets (required)

function main {
	local -r version="${1:-${VERSION:-}}"
	local -r commit="${2:-${COMMIT:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"

	if [[ -z "$version" ]]; then
		echo "ERROR: Pass the version and the commit as arguments, or set VERSION and COMMIT." >&2
		exit 1
	fi
	# Run alone, nothing has checked the commit, and it goes into an API path.
	[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { printf '::error::Input commit is %q: expected the full 40-character SHA of a commit.\n' "$commit"; exit 1; }

	local -r expected="${version#v}"
	local package found
	if ! package=$(gh api -H "Accept: application/vnd.github.raw" "repos/$GITHUB_REPOSITORY/contents/package.json?ref=$commit"); then
		printf '::error file=package.json::Input version is %s: expected package.json at %s to hold version %s, but GitHub could not read it (the error gh printed is above).\n' "$version" "$commit" "$expected"
		exit 1
	fi
	if ! found=$(jq -r '.version // empty' <<<"$package" 2>/dev/null) || [[ -z "$found" ]]; then
		printf '::error file=package.json::Input version is %s: expected package.json at %s to hold version %s, but no version could be read from it.\n' "$version" "$commit" "$expected"
		exit 1
	fi

	if [[ "$found" != "$expected" ]]; then
		printf "::error file=package.json::Input version is %s, but package.json's version at %s is %q: expected %s. Merge the pull request that sets package.json's version to %s, then release its commit.\n" "$version" "$commit" "$found" "$expected" "$expected"
		exit 1
	fi

	printf "package.json's version at %s is %s, the version without its v.\n" "$commit" "$found"

	return 0
}

main "$@"
