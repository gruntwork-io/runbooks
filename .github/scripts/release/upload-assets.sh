#!/usr/bin/env bash

set -euo pipefail

# Script to upload release assets to GitHub.
#
# It first deletes every asset an earlier run left on the draft: an upload
# that fails here is retried by verify-assets-uploaded.sh, which checks
# names only, so an earlier run's file left under the same name would pass
# for this run's. It refuses a release that is no longer a draft, or that
# targets another commit than the one this run built.
#
# Usage: upload-assets.sh <artifacts-directory>
# Environment variables:
#   VERSION: The version/tag to upload to
#   COMMIT: The commit this run built, which the draft must target
#   GH_TOKEN: GitHub token for authentication
#   CLOBBER: Set to 'true' to overwrite existing assets (default: false)

# Refuses the release when `field` can't be read from what gh release view
# printed.
function unreadable {
	local -r field="$1"
	echo "::error::Could not read $field from the release $VERSION as gh release view printed it (any error jq printed is above). Nothing was uploaded or deleted."
	exit 1
}

function main {
	local -r bin_dir="${1:-artifacts}"
	local -r clobber="${CLOBBER:-false}"

	# Validate required environment variables
	: "${VERSION:?ERROR: VERSION is a required environment variable}"
	: "${COMMIT:?ERROR: COMMIT is a required environment variable}"
	: "${GH_TOKEN:?ERROR: GH_TOKEN is a required environment variable}"

	if [[ ! -d "$bin_dir" ]]; then
		echo "ERROR: Directory $bin_dir does not exist" >&2
		exit 1
	fi

	local release is_draft target
	if ! release=$(gh release view "$VERSION" --json isDraft,targetCommitish,assets); then
		echo "::error::Could not read the draft release $VERSION (the error gh printed is above). Nothing was uploaded. validate made the draft, so if it is gone it was deleted during the build: run the workflow again."
		exit 1
	fi
	# Read each field before acting on any, and stop on one jq can't read:
	# a run that went on without the asset names would upload over an
	# earlier run's assets without deleting them.
	if ! is_draft=$(jq -er '.isDraft | booleans | tostring' <<<"$release"); then
		unreadable isDraft
	fi
	if ! target=$(jq -er '.targetCommitish | strings' <<<"$release"); then
		unreadable targetCommitish
	fi
	# Each asset's name ends with a NUL, as a name can hold a newline. They
	# go through a file, as bash drops a NUL from a $(...), removed as soon
	# as it is read. Not by an EXIT trap: under bash 3.2, an error such as
	# an unbound variable would then exit with the trap's status, 0.
	# In TMPDIR, as named: given no template, macOS's mktemp ignores TMPDIR.
	local names_file
	if ! names_file=$(mktemp "${TMPDIR:-/tmp}/upload-assets.XXXXXXXX"); then
		echo "::error::Could not make a temporary file for the asset names of the release $VERSION (the error mktemp printed is above). Nothing was uploaded or deleted."
		exit 1
	fi
	if ! jq -j '.assets[].name + "\u0000"' <<<"$release" >"$names_file"; then
		rm -f -- "$names_file"
		unreadable assets
	fi
	local names=() name
	while IFS= read -r -d '' name; do
		names+=("$name")
	done <"$names_file"
	rm -f -- "$names_file"
	# ${names[@]+...} expands to nothing for no names: bash before 4.4
	# calls an empty array unbound under set -u.
	for name in ${names[@]+"${names[@]}"}; do
		if [[ -z "$name" ]]; then
			echo "::error::The draft release $VERSION has an asset with no name, which gh can't delete by name. Nothing was uploaded or deleted. Delete that asset on the draft's page, then run the workflow again."
			exit 1
		fi
	done
	if [[ "$is_draft" != "true" ]]; then
		echo "::error::Release $VERSION is published, not a draft: this run attaches installers only to the draft validate made. Nothing was uploaded or deleted."
		exit 1
	fi
	if [[ "$target" != "$COMMIT" ]]; then
		# A draft retargeted by hand can target a branch, which the SHA step refuses.
		local advice="Delete the draft (gh release delete $VERSION), then run the workflow again."
		if [[ "$target" =~ ^[0-9a-f]{40}$ ]]; then
			advice="Run the workflow with commit $target to build the draft's commit."
		fi
		echo "::error::The draft release $VERSION targets $target, but this run built $COMMIT: the draft was retargeted during the build. Nothing was uploaded or deleted. $advice"
		exit 1
	fi

	for name in ${names[@]+"${names[@]}"}; do
		printf 'Deleting %q, which an earlier run left on the draft...\n' "$name"
		# gh reads every argument after -- as an argument, so a name that
		# starts with -, such as --help, is deleted rather than read as a flag.
		gh release delete-asset --yes -- "$VERSION" "$name"
	done

	# Build upload command with optional --clobber flag
	local clobber_flag=""
	if [[ "$clobber" == "true" ]]; then
		clobber_flag="--clobber"
		echo "Note: --clobber enabled - will overwrite existing assets"
	else
		echo "Note: --clobber disabled - will fail if assets already exist"
	fi

	printf 'Uploading assets to existing release %s...\n' "$VERSION"

	# Use pushd/popd to avoid side effects on caller's working directory
	pushd "$bin_dir" >/dev/null || return 1

	# Upload all files using gh CLI
	for file in *; do
		[[ -f "$file" ]] || continue
		echo "Uploading $file..."
		if gh release upload "$VERSION" "$file" $clobber_flag; then
			echo "Uploaded $file"
		else
			echo "Upload failed for $file (will retry in verification)" >&2
		fi
	done

	popd >/dev/null || return 1

	echo "Upload phase completed"

	return 0
}

main "$@"
