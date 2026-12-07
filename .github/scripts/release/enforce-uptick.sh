#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release version that isn't a proper uptick from the
# published releases: the next patch, minor or major of the highest one by
# semver, counting only vX.Y.Z tags, no draft and no prerelease. A version
# with a published release or a tag is refused too; a draft of it passes,
# since a rerun reuses that draft.
#
# It writes the highest published release's tag to the step's `previous`
# output, where the draft's generated notes start.
#
# Usage: enforce-uptick.sh <version>
# Or via environment variable:
#   VERSION=v1.2.3 enforce-uptick.sh
# Environment variables:
#   GH_TOKEN: GitHub token for authentication (required)
#   GITHUB_REPOSITORY: owner/repo, which GitHub Actions sets (required)
#   GITHUB_OUTPUT: Path to GitHub output file (required)

readonly VERSION_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

function main {
	local -r version="${1:-${VERSION:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"
	: "${GITHUB_OUTPUT:?ERROR: GITHUB_OUTPUT is a required environment variable}"

	if [[ ! "$version" =~ $VERSION_RE ]]; then
		printf '::error::Input version is %q: expected vX.Y.Z.\n' "$version"
		exit 1
	fi

	local releases
	if ! releases=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100"); then
		printf '::error::Input version is %s: expected an uptick from the published releases of %s, but GitHub could not list them (the error gh printed is above).\n' "$version" "$GITHUB_REPOSITORY"
		exit 1
	fi

	# Every release but a draft is published, a prerelease included. -s and
	# .[][] read the listing whether gh merged its pages into one array or
	# printed each page's in turn.
	local published
	published=$(jq -r -s --arg version "$version" '[.[][] | select((.draft | not) and .tag_name == $version) | .html_url] | first // empty' <<<"$releases")
	if [[ -n "$published" ]]; then
		printf '::error::Input version is %s: expected a version with no published release, but %s is already published (%s).\n' "$version" "$version" "$published"
		exit 1
	fi

	local refs
	if ! refs=$(gh api "repos/$GITHUB_REPOSITORY/git/matching-refs/tags/$version"); then
		printf '::error::Input version is %s: expected a version with no tag, but GitHub could not list the tags of %s (the error gh printed is above).\n' "$version" "$GITHUB_REPOSITORY"
		exit 1
	fi
	# matching-refs matches a prefix, so v1.2.3 also finds v1.2.30.
	if jq -e --arg ref "refs/tags/$version" 'any(.[]; .ref == $ref)' <<<"$refs" >/dev/null; then
		printf '::error::Input version is %s: expected a version with no tag, but tag %s already exists in %s.\n' "$version" "$version" "$GITHUB_REPOSITORY"
		exit 1
	fi

	# jq compares the arrays of numbers element by element, which is semver's
	# order for vX.Y.Z.
	local highest
	highest=$(jq -r -s --arg re "$VERSION_RE" '[.[][] | select((.draft | not) and (.prerelease | not)) | .tag_name | select(test($re))]
		| max_by(ltrimstr("v") | split(".") | map(tonumber)) // empty' <<<"$releases")
	if [[ -z "$highest" ]]; then
		printf '::error::Input version is %s: expected an uptick from the highest published vX.Y.Z release, but %s has no published vX.Y.Z release that is not a prerelease. The repository has releases, so the listing is wrong: check that the token can read them.\n' "$version" "$GITHUB_REPOSITORY"
		exit 1
	fi

	[[ "$highest" =~ $VERSION_RE ]]
	local -r major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}"
	local -r next_patch="v$major.$minor.$((patch + 1))"
	local -r next_minor="v$major.$((minor + 1)).0"
	local -r next_major="v$((major + 1)).0.0"
	case "$version" in
	"$next_patch" | "$next_minor" | "$next_major") ;;
	*)
		printf '::error::Input version is %s: expected the next patch, minor or major of %s, the highest published release: %s, %s or %s.\n' "$version" "$highest" "$next_patch" "$next_minor" "$next_major"
		exit 1
		;;
	esac

	printf 'previous=%s\n' "$highest" >>"$GITHUB_OUTPUT"
	printf 'Input version %s is an uptick from %s, the highest published release.\n' "$version" "$highest"

	return 0
}

main "$@"
