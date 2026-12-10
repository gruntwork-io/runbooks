#!/usr/bin/env bash

set -euo pipefail

readonly STABLE_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
readonly BETA_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-beta\.([1-9][0-9]*)$'

readonly SEMVER_KEY='def key: ltrimstr("v") | split("-beta.")
	| (.[0] | split(".") | map(tonumber)) + (if length == 2 then [0, (.[1] | tonumber)] else [1, 0] end);'

function main {
	local -r version="${1:-${VERSION:-}}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"
	: "${GITHUB_REPOSITORY:?ERROR: GITHUB_REPOSITORY is a required environment variable}"
	: "${GITHUB_OUTPUT:?ERROR: GITHUB_OUTPUT is a required environment variable}"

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
