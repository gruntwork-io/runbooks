#!/usr/bin/env bash

set -euo pipefail

# GitHub refuses a release body over 125000 characters (HTTP 422); bytes are never fewer.
readonly NOTES_LIMIT=125000

readonly BETA_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-beta\.[1-9][0-9]*$'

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

	# Workaround: bash before 4.4 calls an empty array unbound under set -u, so gh release create expands it as ${prerelease[@]+"${prerelease[@]}"} (https://git.savannah.gnu.org/cgit/bash.git/tree/CHANGES?h=bash-4.4#n62).
	local -a prerelease=()
	if [[ "$VERSION" =~ $BETA_RE ]]; then
		prerelease=(--prerelease)
	fi

	local releases
	if ! releases=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100"); then
		echo "::error::Could not list the releases of $GITHUB_REPOSITORY, so the draft of $VERSION was not created."
		exit 1
	fi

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
		printf '%s' "$body" | gh release create "$VERSION" --draft ${prerelease[@]+"${prerelease[@]}"} --target "$COMMIT" --title "$VERSION" --notes-file -
		printf 'Created the draft release %s, which targets %s.\n' "$VERSION" "$COMMIT"
		;;
	1)
		local target url marked
		target=$(cut -f2 <<<"$drafts")
		url=$(cut -f3 <<<"$drafts")
		marked=$(cut -f4 <<<"$drafts")
		if [[ "$target" != "$COMMIT" ]]; then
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
