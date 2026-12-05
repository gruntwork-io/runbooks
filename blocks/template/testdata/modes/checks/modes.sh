#!/usr/bin/env bash
# Generate's files, in the session's generated folder, with the modes their template files have.
set -euo pipefail
mode() {
  test -n "$(find "generated/$2" -maxdepth 0 -perm "$1")" || { echo "$2 is not $1" >&2; exit 1; }
}
mode 644 plain.txt
mode 600 secret.key
mode 444 read-only.txt
mode 755 run.sh
echo "each file has the mode its template file has"
