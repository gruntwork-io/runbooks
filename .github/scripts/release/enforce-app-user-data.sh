#!/usr/bin/env bash

set -euo pipefail

readonly CONTRACT="packages/platform-node/src/mcp/contract.ts"
readonly RELEASED='export const APP_USER_DATA = "runbooks"'

function main {
	local -r ref="${1:-${COMMIT:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"

	[[ "$ref" =~ ^[0-9a-f]{40}$ ]] || { printf '::error::Input commit is %q: expected the full 40-character SHA of a commit.\n' "$ref"; exit 1; }

	local contract
	if ! contract=$(gh api -H "Accept: application/vnd.github.raw" "repos/$GITHUB_REPOSITORY/contents/$CONTRACT?ref=$ref"); then
		echo "::error::Could not read $CONTRACT at $ref, so the app's data folder is unchecked."
		exit 1
	fi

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
	echo "::error $location::No release: at $ref, $what. The release needs \`$RELEASED\` as the one line of $CONTRACT that starts \`export const APP_USER_DATA\`, exactly: the released app keeps its data in \`runbooks\`, and the app imports each user's settings from there, so with another folder users who update would start with none of them. Set APP_USER_DATA to \"runbooks\", with the user data folder test in e2e/window.spec.ts and the folder table in docs/src/content/docs/commands/mcp.mdx."
	exit 1
}

main "$@"
