#!/usr/bin/env bash

set -euo pipefail

# Script to create the draft release of a version, pinned to a commit, or to
# reuse the one an earlier run created, so a failed build can run again.
# It refuses a draft of the version that targets another commit, a version
# already published, and a version with more than one draft.
#
# A beta, vX.Y.Z-beta.N, is marked as a pre-release, so that publishing it
# never makes it the latest release: an installed release is offered the
# latest release only, and so never a beta. A reused draft of a beta that
# isn't marked is marked. A release's draft is made, and reused, as it
# always was.
#
# Usage: create-draft.sh
# Environment variables:
#   VERSION: The version to release, vX.Y.Z or vX.Y.Z-beta.N (required)
#   COMMIT: The full SHA of the commit to release (required)
#   PREVIOUS: The tag where the draft's generated notes start (required)
#   GH_TOKEN: GitHub token that can write releases (required): only such a
#     token is shown drafts
#   GITHUB_REPOSITORY: owner/repo, which GitHub Actions sets (required)

readonly BETA_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-beta\.[1-9][0-9]*$'

function main {
	: "${VERSION:?ERROR: VERSION is a required environment variable}"
	: "${COMMIT:?ERROR: COMMIT is a required environment variable}"
	: "${PREVIOUS:?ERROR: PREVIOUS is a required environment variable}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"

	# ${prerelease[@]+...} expands to nothing for a release: bash before 4.4
	# calls an empty array unbound under set -u.
	local -a prerelease=()
	if [[ "$VERSION" =~ $BETA_RE ]]; then
		prerelease=(--prerelease)
	fi

	local releases
	if ! releases=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100"); then
		echo "::error::Could not list the releases of $GITHUB_REPOSITORY, so the draft of $VERSION was not created."
		exit 1
	fi

	# One line per release of this version: draft or published, its target,
	# its page and whether it is marked as a pre-release.
	local mine
	mine=$(jq -r --arg version "$VERSION" '.[] | select(.tag_name == $version)
		| "\(if .draft then "draft" else "published" end)\t\(.target_commitish)\t\(.html_url)\t\(.prerelease)"' <<<"$releases")

	local published drafts
	published=$(grep '^published' <<<"$mine" || true)
	drafts=$(grep '^draft' <<<"$mine" || true)

	if [[ -n "$published" ]]; then
		echo "::error::Input version is $VERSION, but release $VERSION is already published ($(cut -f3 <<<"$published" | head -1)): expected a version with no published release."
		exit 1
	fi

	local count
	count=$(grep -c . <<<"$drafts" || true)
	case "$count" in
	0)
		gh release create "$VERSION" --draft ${prerelease[@]+"${prerelease[@]}"} --target "$COMMIT" --title "$VERSION" --generate-notes --notes-start-tag "$PREVIOUS"
		printf 'Created the draft release %s, which targets %s.\n' "$VERSION" "$COMMIT"
		;;
	1)
		local target url marked
		target=$(cut -f2 <<<"$drafts")
		url=$(cut -f3 <<<"$drafts")
		marked=$(cut -f4 <<<"$drafts")
		if [[ "$target" != "$COMMIT" ]]; then
			# A draft made by hand can target a branch, which the SHA step refuses.
			local advice="Delete the draft (gh release delete $VERSION) to release $COMMIT."
			if [[ "$target" =~ ^[0-9a-f]{40}$ ]]; then
				advice="Run with commit $target to build that draft again, or delete the draft (gh release delete $VERSION) to release $COMMIT."
			fi
			echo "::error::Input commit is $COMMIT, but the draft release $VERSION ($url) targets $target: expected the commit the draft targets. $advice"
			exit 1
		fi
		printf 'Reusing the draft release %s (%s), which targets %s.\n' "$VERSION" "$url" "$COMMIT"
		if [[ ${#prerelease[@]} -gt 0 && "$marked" != true ]]; then
			gh release edit "$VERSION" --prerelease
			printf 'Marked the draft release %s as a pre-release: it is a beta, and publishing it must not make it the latest release.\n' "$VERSION"
		fi
		;;
	*)
		echo "::error::Input version is $VERSION, but there are $count draft releases of it ($(cut -f3 <<<"$drafts" | paste -sd, - | sed 's/,/, /g')): expected at most one. Delete all but the one to build."
		exit 1
		;;
	esac

	return 0
}

main "$@"
