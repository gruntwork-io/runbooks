#!/usr/bin/env bash

set -euo pipefail

# Script to create the draft release of a version, pinned to a commit, or to
# reuse the one an earlier run created, so a failed build can run again.
# It refuses a draft of the version that targets another commit, a version
# already published, and a version with more than one draft.
#
# The draft's body is GitHub's generated notes since PREVIOUS, less the line
# breaks at their end, when they fit the most a release body holds, and else a
# short note that says so and links the changes since PREVIOUS: GitHub refuses
# a longer body, and the release notes written by hand replace either one.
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

# The most a release body holds. GitHub gives the limit as characters: it
# answers a longer body with HTTP 422, "body is too long (maximum is 125000
# characters)". This script counts bytes, which are never fewer than the
# characters of the same text, so notes it passes are accepted whether GitHub
# counts characters or bytes. A count of characters made with bash or wc
# changes with the locale; wc -c does not.
#
# Not covered: a release body edited on github.com ends its lines with CRLF,
# where one written through the API keeps LF. If GitHub counted a body with
# each \n as \r\n anyway, notes within one byte per line of the limit would
# still get a 422 from gh release create. The recovery is a draft made by
# hand, which the next run reuses.
readonly NOTES_LIMIT=125000

readonly BETA_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-beta\.[1-9][0-9]*$'

# Prints the body of the draft of version $3 of repository $4, whose generated
# notes since tag $2, of $1 bytes, are too long for a release.
function short_notes {
	local size=$1 previous=$2 version=$3 repository=$4
	printf "GitHub's generated list of changes since %s is too long for a release: %s bytes, and a release body holds at most %s characters.\n\n**Full Changelog**: https://github.com/%s/compare/%s...%s" \
		"$previous" "$size" "$NOTES_LIMIT" "$repository" "$previous" "$version"
}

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
		# The tag needn't exist: target_commitish says where it will be.
		local notes size body
		if ! notes=$(gh api "repos/$GITHUB_REPOSITORY/releases/generate-notes" -f tag_name="$VERSION" -f target_commitish="$COMMIT" -f previous_tag_name="$PREVIOUS" --jq .body); then
			echo "::error::Could not generate the release notes of $VERSION since $PREVIOUS (the error gh printed is above), so the draft was not created. Run the workflow again: the call may succeed."
			exit 1
		fi
		size=$(printf '%s' "$notes" | wc -c | tr -d ' ')
		if ((size <= NOTES_LIMIT)); then
			body=$notes
			printf "The draft's body is GitHub's generated notes since %s (%s of %s bytes).\n" "$PREVIOUS" "$size" "$NOTES_LIMIT"
		else
			body=$(short_notes "$size" "$PREVIOUS" "$VERSION" "$GITHUB_REPOSITORY")
			echo "::warning::GitHub's generated notes since $PREVIOUS are $size bytes, over the $NOTES_LIMIT characters a release body holds: the draft's body is a short note that links the changes since $PREVIOUS, for the release notes to replace."
		fi
		# Through standard input: no temporary file to clean up, and a body near
		# the limit is near the 131072 bytes Linux allows one argument.
		printf '%s' "$body" | gh release create "$VERSION" --draft ${prerelease[@]+"${prerelease[@]}"} --target "$COMMIT" --title "$VERSION" --notes-file -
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
