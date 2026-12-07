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
	is_draft=$(jq -r '.isDraft' <<<"$release")
	target=$(jq -r '.targetCommitish' <<<"$release")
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

	local name
	while IFS= read -r name; do
		[[ -n "$name" ]] || continue
		echo "Deleting $name, which an earlier run left on the draft..."
		gh release delete-asset "$VERSION" "$name" --yes
	done < <(jq -r '.assets[].name' <<<"$release")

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
