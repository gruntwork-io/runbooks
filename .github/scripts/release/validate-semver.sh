#!/usr/bin/env bash

set -euo pipefail

# Script to refuse a release version that isn't vX.Y.Z.
# Usage: validate-semver.sh <version>
# Or via environment variable:
#   VERSION=v1.0.0 validate-semver.sh
#
# Accepted: v1.0.0, v0.35.1
# Refused: v1.0.0-rc1, v1.0.0+build.1 (a release is the next patch, minor or
# major of the last published one, never a pre-release), 1.0.0 (no prefix),
# v1 (incomplete), v01.0.0 (leading zero)

readonly VERSION_RE='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

function main {
	local -r version="${1:-${VERSION:-}}"

	if [[ ! "$version" =~ $VERSION_RE ]]; then
		# %q shows the value on one line, so a newline in it can't start a
		# workflow command.
		printf '::error::Input version is %q: expected vX.Y.Z, such as v1.2.3, with no pre-release or build suffix.\n' "$version"
		exit 1
	fi

	printf 'Input version %s is vX.Y.Z.\n' "$version"

	return 0
}

main "$@"
