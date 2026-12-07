#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release commit that isn't the full 40-character SHA of
# a commit in this repository. A branch name or a short SHA could name a
# later commit by the time the draft is created or published, so only a
# full SHA pins the release.
#
# GitHub also finds a commit that only a fork holds, through the fork
# network; enforce-commit-on-main.sh refuses one, since main doesn't hold it.
#
# Usage: enforce-commit-sha.sh <commit SHA>
# Or via environment variable:
#   COMMIT=abc123... enforce-commit-sha.sh
# Environment variables:
#   GH_TOKEN: GitHub token for authentication (required)
#   GITHUB_REPOSITORY: owner/repo, which GitHub Actions sets (required)

function main {
	local -r commit="${1:-${COMMIT:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"

	if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
		# %q shows the value on one line, so a newline in it can't start a
		# workflow command.
		printf '::error::Input commit is %q: expected the full 40-character SHA of a commit, in lowercase, as git rev-parse prints it. A branch name or a short SHA is refused: it could name a later commit by the time the release is published.\n' "$commit"
		exit 1
	fi

	local answer
	if ! answer=$(gh api "repos/$GITHUB_REPOSITORY/commits/$commit" 2>&1 >/dev/null); then
		printf '::error::Input commit is %s: expected a commit in %s, but GitHub answered: %s\n' "$commit" "$GITHUB_REPOSITORY" "${answer//$'\n'/ }"
		exit 1
	fi

	printf 'Input commit %s is a commit in %s.\n' "$commit" "$GITHUB_REPOSITORY"

	return 0
}

main "$@"
