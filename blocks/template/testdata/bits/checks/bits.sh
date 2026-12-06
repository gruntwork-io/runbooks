#!/usr/bin/env bash
# Generate's files, in the session's generated folder, as the template holds them.
set -euo pipefail
test -x generated/run.sh || { echo "run.sh is not executable" >&2; exit 1; }
if test -x generated/notes.txt; then echo "notes.txt is executable" >&2; exit 1; fi
cmp generated/logo.png <(printf '\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\xff\xfe{{ .Name }}')
cmp generated/latin.txt <(printf 'caf\xe9 edge\n')
echo "run.sh is executable, and logo.png and latin.txt are byte for byte"
