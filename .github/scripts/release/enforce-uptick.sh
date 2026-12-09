#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release version that isn't a proper uptick from the
# published releases. A version with a published release or a tag is refused;
# a draft of it passes, since a rerun reuses that draft.
#
# A release, vX.Y.Z, is the next patch, minor or major of the highest
# published release by semver, counting only vX.Y.Z tags, no draft and no
# prerelease. Betas are ignored, so a release after betas of the same
# version is allowed.
#
# A beta, vX.Y.Z-beta.N, is a beta of such a version: X.Y.Z is the next
# patch, minor or major of that highest release, and has no published
# release and no tag as a release. N is 1 when no beta of X.Y.Z is
# published, and else one more than the highest published N, counted as a
# number, so beta.10 follows beta.9.
#
# It writes the tag where the draft's generated notes start to the step's
# `previous` output. For a release, that is the highest published release,
# so its notes cover everything since the last release, betas included. For
# a beta, it is the highest published release by semver, betas included, so
# beta.2's notes start from beta.1.
#
# Usage: enforce-uptick.sh <version>
# Or via environment variable:
#   VERSION=v1.2.3 enforce-uptick.sh
# Environment variables:
#   GH_TOKEN: GitHub token for authentication (required)
#   GITHUB_REPOSITORY: owner/repo, which GitHub Actions sets (required)
#   GITHUB_OUTPUT: Path to GitHub output file (required)

readonly STABLE_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
readonly BETA_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-beta\.([1-9][0-9]*)$'

# jq's `key` of a vX.Y.Z or vX.Y.Z-beta.N tag, an array of numbers that jq
# compares element by element, which is semver's order: a beta comes before
# the release of its version, and betas in the order of their N as numbers.
readonly SEMVER_KEY='def key: ltrimstr("v") | split("-beta.")
	| (.[0] | split(".") | map(tonumber)) + (if length == 2 then [0, (.[1] | tonumber)] else [1, 0] end);'

function main {
	local -r version="${1:-${VERSION:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"
	: "${GITHUB_OUTPUT:?ERROR: GITHUB_OUTPUT is a required environment variable}"

	# The vX.Y.Z the version is, or is a beta of, and the beta's N.
	local base beta=""
	if [[ "$version" =~ $STABLE_RE ]]; then
		base="$version"
	elif [[ "$version" =~ $BETA_RE ]]; then
		base="v${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.${BASH_REMATCH[3]}"
		beta="${BASH_REMATCH[4]}"
	else
		printf '::error::Input version is %q: expected vX.Y.Z or vX.Y.Z-beta.N.\n' "$version"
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
	if [[ -n "$beta" ]]; then
		published=$(jq -r -s --arg version "$base" '[.[][] | select((.draft | not) and .tag_name == $version) | .html_url] | first // empty' <<<"$releases")
		if [[ -n "$published" ]]; then
			printf '::error::Input version is %s: expected a beta of a version with no published release, but %s is already published (%s).\n' "$version" "$base" "$published"
			exit 1
		fi
	fi

	# One listing holds the tags of the version and, for a beta, of its
	# release: matching-refs matches a prefix, so v1.2.3 also finds v1.2.30
	# and v1.2.3-beta.1, which the whole names below tell apart.
	local refs
	if ! refs=$(gh api --paginate "repos/$GITHUB_REPOSITORY/git/matching-refs/tags/$base"); then
		printf '::error::Input version is %s: expected a version with no tag, but GitHub could not list the tags of %s (the error gh printed is above).\n' "$version" "$GITHUB_REPOSITORY"
		exit 1
	fi
	if jq -e -s --arg ref "refs/tags/$version" 'any(.[][]; .ref == $ref)' <<<"$refs" >/dev/null; then
		printf '::error::Input version is %s: expected a version with no tag, but tag %s already exists in %s.\n' "$version" "$version" "$GITHUB_REPOSITORY"
		exit 1
	fi
	if [[ -n "$beta" ]] && jq -e -s --arg ref "refs/tags/$base" 'any(.[][]; .ref == $ref)' <<<"$refs" >/dev/null; then
		printf '::error::Input version is %s: expected a beta of a version with no tag, but tag %s already exists in %s.\n' "$version" "$base" "$GITHUB_REPOSITORY"
		exit 1
	fi

	local highest
	highest=$(jq -r -s --arg re "$STABLE_RE" "$SEMVER_KEY"'[.[][] | select((.draft | not) and (.prerelease | not)) | .tag_name | select(test($re))]
		| max_by(key) // empty' <<<"$releases")
	if [[ -z "$highest" ]]; then
		printf '::error::Input version is %s: expected an uptick from the highest published vX.Y.Z release, but %s has no published vX.Y.Z release that is not a prerelease. The repository has releases, so the listing is wrong: check that the token can read them.\n' "$version" "$GITHUB_REPOSITORY"
		exit 1
	fi

	[[ "$highest" =~ $STABLE_RE ]]
	local -r major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}"
	local -r next_patch="v$major.$minor.$((patch + 1))"
	local -r next_minor="v$major.$((minor + 1)).0"
	local -r next_major="v$((major + 1)).0.0"
	case "$base" in
	"$next_patch" | "$next_minor" | "$next_major") ;;
	*)
		if [[ -z "$beta" ]]; then
			printf '::error::Input version is %s: expected the next patch, minor or major of %s, the highest published release: %s, %s or %s.\n' "$version" "$highest" "$next_patch" "$next_minor" "$next_major"
		else
			printf '::error::Input version is %s: expected a beta of the next patch, minor or major of %s, the highest published release: %s, %s or %s.\n' "$version" "$highest" "$next_patch" "$next_minor" "$next_major"
		fi
		exit 1
		;;
	esac

	local previous="$highest"
	if [[ -n "$beta" ]]; then
		local top
		top=$(jq -r -s --arg prefix "$base-beta." '[.[][] | select((.draft | not) and (.tag_name | startswith($prefix))) | .tag_name | ltrimstr($prefix) | select(test("^[1-9][0-9]*$")) | tonumber] | max // 0' <<<"$releases")
		local -r next_beta="$((top + 1))"
		if [[ "$beta" != "$next_beta" ]]; then
			if [[ "$top" -eq 0 ]]; then
				printf '::error::Input version is %s: expected %s-beta.1, the first beta of %s, which has no published beta.\n' "$version" "$base" "$base"
			else
				printf '::error::Input version is %s: expected %s-beta.%s, the next beta of %s, after its highest published beta, %s-beta.%s.\n' "$version" "$base" "$next_beta" "$base" "$base" "$top"
			fi
			exit 1
		fi
		previous=$(jq -r -s --arg stable "$STABLE_RE" --arg beta "$BETA_RE" "$SEMVER_KEY"'[.[][] | select(.draft | not)
			| select(((.tag_name | test($stable)) and (.prerelease | not)) or (.tag_name | test($beta)))
			| .tag_name] | max_by(key)' <<<"$releases")
	fi

	printf 'previous=%s\n' "$previous" >>"$GITHUB_OUTPUT"
	if [[ -z "$beta" ]]; then
		printf 'Input version %s is an uptick from %s, the highest published release.\n' "$version" "$highest"
	else
		printf 'Input version %s is beta %s of %s, an uptick from %s, the highest published release; its notes start from %s.\n' "$version" "$beta" "$base" "$highest" "$previous"
	fi

	return 0
}

main "$@"
