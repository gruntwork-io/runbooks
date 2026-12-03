#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release whose app keeps its data in another folder than
# the released app's, `runbooks` in the OS's app data folder. That folder
# holds each user's sessions and settings, and an app that reads another
# starts every user who updates with none of them.
#
# It reads APP_USER_DATA from packages/platform-node/src/mcp/contract.ts at
# the release's commit, through GitHub's API: the job's checkout is the ref
# the workflow was started from, not the release's.
#
# Usage: enforce-app-user-data.sh <commit SHA>
# Or via environment variable:
#   REF=abc123... enforce-app-user-data.sh
# Environment variables:
#   GH_TOKEN: GitHub token for authentication (required)
#   GITHUB_REPOSITORY: owner/repo, which GitHub Actions sets (required)

readonly CONTRACT="packages/platform-node/src/mcp/contract.ts"
readonly RELEASED='export const APP_USER_DATA = "runbooks"'

function main {
	local -r ref="${1:-${REF:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"

	if [[ -z "$ref" ]]; then
		echo "ERROR: No ref provided. Pass as argument or set REF env var." >&2
		exit 1
	fi

	local contract
	if ! contract=$(gh api -H "Accept: application/vnd.github.raw" "repos/$GITHUB_REPOSITORY/contents/$CONTRACT?ref=$ref"); then
		echo "::error::Could not read $CONTRACT at $ref, so the app's data folder is unchecked."
		exit 1
	fi

	# The definition is the one line that starts `export const APP_USER_DATA`,
	# and it must be the released line exactly: a copy in a comment or a
	# string makes two, and trailing text, a carriage return or indentation
	# makes none match.
	local defs count
	defs=$(grep -nE '^export const APP_USER_DATA([^A-Za-z0-9_]|$)' <<<"$contract" || true)
	count=$(grep -c . <<<"$defs" || true)
	if [[ "$count" -eq 1 ]] && grep -qxF "$RELEASED" <<<"$(cut -d: -f2- <<<"$defs")"; then
		printf 'APP_USER_DATA is "runbooks" at %s: the released app'"'"'s data folder.\n' "$ref"
		return 0
	fi

	local location what
	if [[ "$count" -eq 0 ]]; then
		location="file=$CONTRACT"
		what="$CONTRACT has no line that starts \`export const APP_USER_DATA\`"
	elif [[ "$count" -gt 1 ]]; then
		location="file=$CONTRACT,line=${defs%%:*}"
		what="$CONTRACT has $count lines that start \`export const APP_USER_DATA\` (lines $(cut -d: -f1 <<<"$defs" | paste -sd, - | sed 's/,/, /g')), so which one defines it is unclear"
	else
		local text
		text=$(cut -d: -f2- <<<"$defs")
		location="file=$CONTRACT,line=${defs%%:*}"
		what="$CONTRACT:${defs%%:*} has \`${text//$'\r'/\\r}\`"
	fi
	echo "::error $location::No release: at $ref, $what. The release needs \`$RELEASED\` as the one line of $CONTRACT that starts \`export const APP_USER_DATA\`, exactly: the released app keeps its data in \`runbooks\`, and users who update would start with none of their sessions or settings. Set APP_USER_DATA to \"runbooks\", with the user data folder test in e2e/window.spec.ts and the folder table in docs/src/content/docs/commands/mcp.mdx. In the same pull request, remove the notes that say every release stops here: the data folder check in .claude/skills/release/SKILL.md, the sentence on it in release.yml's header, and the \"Blocks a release\" line in row 6.6 of .more9s/rebuild.md. Then draft the release on a commit that holds them."
	exit 1
}

main "$@"
