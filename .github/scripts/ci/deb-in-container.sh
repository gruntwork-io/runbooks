#!/usr/bin/env bash
# Run as root in a bare Debian or Ubuntu container: installs the .deb and checks what it brought.
# Usage: deb-in-container.sh <file.deb, as an absolute path>, with apt-tries.sh beside this script.

set -uo pipefail
export DEBIAN_FRONTEND=noninteractive
deb="$1"
here="$(dirname "$0")"

app=/opt/Runbooks/runbooks
launcher=/opt/Runbooks/resources/runbooks-command

# apt-tries.sh calls sudo, which a bare container lacks.
printf '#!/bin/sh\nexec "$@"\n' >/usr/local/bin/sudo
chmod 755 /usr/local/bin/sudo

"$here/apt-tries.sh" apt-get update || exit 1
"$here/apt-tries.sh" apt-get install -y --no-install-recommends "$deb" || exit 1

failed=0
fail() {
  echo "::error::$*"
  failed=1
}

if linked="$(ldd "$app")"; then
  missing="$(printf '%s\n' "$linked" | awk '/not found/ { print $1 }' | sort -u | tr '\n' ' ')"
  [ -z "$missing" ] || fail "libraries the app can't find: $missing"
else
  fail "ldd can't read $app"
fi
git --version || fail "git is missing"
if cached="$(ldconfig -p)"; then
  grep -q 'libsecret-1\.so\.0 ' <<<"$cached" || fail "libsecret-1.so.0 is missing"
else
  fail "ldconfig can't run"
fi
leads="$(readlink -f /usr/bin/runbooks)"
[ "$leads" = "$launcher" ] || fail "/usr/bin/runbooks leads to '$leads', not to $launcher"
[ -x "$launcher" ] || fail "$launcher is missing or not executable"

[ "$failed" = 0 ] && echo "The package brought what Runbooks needs, and its command is the launcher."
exit "$failed"
