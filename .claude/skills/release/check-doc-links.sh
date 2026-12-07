#!/usr/bin/env bash
# check-doc-links.sh <notes.md> [<dist>]: checks each
# https://runbooks.gruntwork.io/ link in release notes against a docs site
# build, by default the one built from this checkout, docs/dist/
# (`cd docs && bun install --frozen-lockfile && bun run build`): the page
# must exist, and its #anchor must be an id on that page. Prints each link
# that fails and exits 1, or how many it checked and exits 0. Exits 2 when
# there is no build to check against.
set -euo pipefail

notes=${1:?usage: check-doc-links.sh <notes.md> [<dist>]}
dist=${2:-"$(cd "$(dirname "$0")/../../.." && pwd)/docs/dist"}
if [[ ! -d $dist ]]; then
	echo "No docs build at $dist: build the docs first (cd docs && bun install --frozen-lockfile && bun run build)." >&2
	exit 2
fi

failed=0
checked=0
while read -r url; do
	checked=$((checked + 1))
	rest=${url#https://runbooks.gruntwork.io/}
	page=${rest%%#*}
	anchor=
	case $rest in *'#'*) anchor=${rest#*#} ;; esac
	file="$dist/${page%/}/index.html"
	[[ -n ${page%/} ]] || file="$dist/index.html"
	if [[ ! -f $file ]]; then
		echo "no page: $url"
		failed=1
	elif [[ -n $anchor ]] && ! grep -qF "id=\"$anchor\"" "$file"; then
		echo "no anchor: $url"
		failed=1
	fi
done < <(grep -oE 'https://runbooks\.gruntwork\.io/[^) "]*' "$notes" | sort -u)

echo "checked $checked links"
exit $failed
