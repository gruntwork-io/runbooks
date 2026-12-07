#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release commit that isn't a full 40-character SHA.
# A branch name or a short SHA could name a later commit by the time the
# draft is created or published, so only a full SHA pins the release.
#
# Usage: enforce-commit-sha.sh <commit SHA>
# Or via environment variable:
#   COMMIT=abc123... enforce-commit-sha.sh

function main {
	local -r commit="${1:-${COMMIT:-}}"

	if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
		# %q shows the value on one line, so a newline in it can't start a
		# workflow command.
		printf '::error::Input commit is %q: expected the full 40-character SHA of a commit, in lowercase, as git rev-parse prints it. A branch name or a short SHA is refused: it could name a later commit by the time the release is published.\n' "$commit"
		exit 1
	fi

	printf 'Input commit %s is a full SHA.\n' "$commit"

	return 0
}

main "$@"
