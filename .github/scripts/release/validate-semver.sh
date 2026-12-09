#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release version that isn't vX.Y.Z or vX.Y.Z-beta.N.
# Usage: validate-semver.sh <version>
# Or via environment variable:
#   VERSION=v1.0.0 validate-semver.sh
#
# Accepted: v1.0.0, v0.35.1 (a release), v1.0.0-beta.1, v0.36.0-beta.12 (a
# beta, which create-draft.sh marks as a pre-release)
# Refused: v1.0.0-rc.1, v1.0.0-alpha.1 (beta is the one pre-release label:
# electron-updater moves an installed pre-release on to the stable release
# only for alpha and beta, so an rc would never be offered it),
# v1.0.0-beta and v1.0.0-beta.0 and v1.0.0-beta.01 (N counts from 1, with no
# leading zero), v1.0.0+build.1 (no build metadata), 1.0.0 (no prefix), v1
# (incomplete), v01.0.0 (leading zero)

readonly STABLE_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
readonly BETA_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-beta\.[1-9][0-9]*$'

function main {
	local -r version="${1:-${VERSION:-}}"

	if [[ "$version" =~ $STABLE_RE ]]; then
		printf 'Input version %s is vX.Y.Z.\n' "$version"
	elif [[ "$version" =~ $BETA_RE ]]; then
		printf 'Input version %s is vX.Y.Z-beta.N.\n' "$version"
	else
		# %q shows the value on one line, so a newline in it can't start a
		# workflow command.
		printf '::error::Input version is %q: expected vX.Y.Z, such as v1.2.3, or vX.Y.Z-beta.N, such as v1.2.3-beta.1, with no other pre-release label and no build suffix.\n' "$version"
		exit 1
	fi

	return 0
}

main "$@"
