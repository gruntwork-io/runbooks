#!/bin/sh
## Not open -a: LaunchServices drops a running app's arguments and starts it in / with its own env.
# {{marker}}
app={{app}}
if [ ! -x "$app" ]; then
  printf "runbooks: Runbooks was not found at %s. If you moved or reinstalled it, open Runbooks and install the 'runbooks' command again.\n" "$app" >&2
  exit 127
fi
for arg in "$@"; do
  if [ "$arg" = {{verboseFlag}} ]; then exec "$app" "$@"; fi
done
## A plain & leaves the app in the launcher's process group, which a terminal's SIGHUP or Ctrl+C reaches.
trap '' HUP
if command -v setsid >/dev/null 2>&1; then
  setsid "$app" "$@" </dev/null >/dev/null 2>&1 &
else
  ## macOS has no setsid(1); its /bin/sh is bash, whose set -m gives the app its own process group.
  if [ -n "${BASH_VERSION-}" ]; then set -m; fi
  "$app" "$@" </dev/null >/dev/null 2>&1 &
fi
