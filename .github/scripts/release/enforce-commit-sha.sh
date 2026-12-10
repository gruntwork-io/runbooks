#!/usr/bin/env bash

set -euo pipefail

# GitHub's commits API also finds a commit that only a fork of this repository holds; enforce-commit-on-main.sh refuses it.

function main {
	local -r commit="${1:-${COMMIT:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"

	if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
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
