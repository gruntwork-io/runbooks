#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release commit that main doesn't hold. GitHub's compare
# of the commit with main says how main stands to it: `identical` or `ahead`
# means the commit is main's head or one of its ancestors.
#
# Usage: enforce-commit-on-main.sh <commit SHA>
# Or via environment variable:
#   COMMIT=abc123... enforce-commit-on-main.sh
# Environment variables:
#   GH_TOKEN: GitHub token for authentication (required)
#   GITHUB_REPOSITORY: owner/repo, which GitHub Actions sets (required)

function main {
	local -r commit="${1:-${COMMIT:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"

	# Run alone, nothing has checked the commit, and it goes into an API path.
	[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { printf '::error::Input commit is %q: expected the full 40-character SHA of a commit.\n' "$commit"; exit 1; }

	# per_page=1 lists one of the commits between them; only the status is read.
	local compare
	if ! compare=$(gh api "repos/$GITHUB_REPOSITORY/compare/$commit...main?per_page=1"); then
		printf '::error::Input commit is %s: expected a commit on main, but GitHub could not compare it with main (the error gh printed is above).\n' "$commit"
		exit 1
	fi

	local status
	status=$(jq -r '.status' <<<"$compare")
	case "$status" in
	identical)
		printf "Input commit %s is on main: it is main's head.\n" "$commit"
		;;
	ahead)
		printf 'Input commit %s is on main: main is ahead of it.\n' "$commit"
		;;
	behind)
		printf '::error::Input commit is %s: expected a commit on main, but main is behind it (GitHub compares them as behind), so main does not hold it. Merge it into main, then release a commit main holds.\n' "$commit"
		exit 1
		;;
	diverged)
		printf '::error::Input commit is %s: expected a commit on main, but main has diverged from it (GitHub compares them as diverged), so main does not hold it. Release a commit main holds.\n' "$commit"
		exit 1
		;;
	*)
		printf '::error::Input commit is %s: expected a commit on main, but GitHub compares main with it as %q, which this check does not know.\n' "$commit" "$status"
		exit 1
		;;
	esac

	return 0
}

main "$@"
