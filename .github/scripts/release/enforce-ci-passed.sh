#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release commit that CI hasn't passed: CI (test.yml)
# must have a run for the commit, on a push to main, that concluded success.
# A rerun of a failed CI run that succeeds counts: a run's conclusion is its
# latest attempt's.
#
# Usage: enforce-ci-passed.sh <commit SHA>
# Or via environment variable:
#   COMMIT=abc123... enforce-ci-passed.sh
# Environment variables:
#   GH_TOKEN: GitHub token that can read Actions (required)
#   GITHUB_REPOSITORY: owner/repo, which GitHub Actions sets (required)

readonly CI_WORKFLOW="test.yml"

function main {
	local -r commit="${1:-${COMMIT:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"

	# Run alone, nothing has checked the commit, and it goes into an API path.
	[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { printf '::error::Input commit is %q: expected the full 40-character SHA of a commit.\n' "$commit"; exit 1; }

	local runs
	if ! runs=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/workflows/$CI_WORKFLOW/runs?head_sha=$commit&event=push&branch=main&per_page=100"); then
		printf "::error::Input commit is %s: expected a run of CI (%s) on a push to main that concluded success, but GitHub could not list CI's runs (the error gh printed is above).\n" "$commit" "$CI_WORKFLOW"
		exit 1
	fi

	# Each page is an object with its own workflow_runs.
	if jq -e -s 'any(.[].workflow_runs[]; .conclusion == "success")' <<<"$runs" >/dev/null; then
		printf 'CI (%s) concluded success on a push to main at %s.\n' "$CI_WORKFLOW" "$commit"
		return 0
	fi

	local seen
	seen=$(jq -r -s '[.[].workflow_runs[] | "\(.conclusion // .status) (\(.html_url))"] | join(", ")' <<<"$runs")
	if [[ -z "$seen" ]]; then
		printf "::error::Input commit is %s: expected a run of CI (%s) on a push to main that concluded success, but there is no run of it on a push to main at that commit. Release a commit that was main's head when CI ran.\n" "$commit" "$CI_WORKFLOW"
	else
		printf '::error::Input commit is %s: expected a run of CI (%s) on a push to main that concluded success, but its runs there are: %s. Wait for a run under way to finish, or rerun a failed one, then run this workflow again.\n' "$commit" "$CI_WORKFLOW" "$seen"
	fi
	exit 1
}

main "$@"
