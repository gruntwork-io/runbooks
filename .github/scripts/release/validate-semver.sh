#!/usr/bin/env bash

set -euo pipefail

# electron-updater moves an installed pre-release to the stable release only from alpha or beta.
# Accepts vX.Y.Z and vX.Y.Z-beta.N, N from 1, with no leading zeros.
# create-draft.sh and enforce-uptick.sh match a beta by the same pattern as BETA_RE.

readonly STABLE_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
readonly BETA_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-beta\.[1-9][0-9]*$'

function main {
	local -r version="${1:-${VERSION:-}}"

	if [[ "$version" =~ $STABLE_RE ]]; then
		printf 'Input version %s is vX.Y.Z.\n' "$version"
	elif [[ "$version" =~ $BETA_RE ]]; then
		printf 'Input version %s is vX.Y.Z-beta.N.\n' "$version"
	else
		printf '::error::Input version is %q: expected vX.Y.Z, such as v1.2.3, or vX.Y.Z-beta.N, such as v1.2.3-beta.1, with no other pre-release label and no build suffix.\n' "$version"
		exit 1
	fi

	return 0
}

main "$@"
