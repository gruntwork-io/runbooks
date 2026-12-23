#!/bin/sh
## Not open -a: LaunchServices drops a running app's arguments and starts it in / with its own env.
# {{marker}}
runbooks_app={{app}}
missing() {
  printf "runbooks: Runbooks was not found at %s. If you moved or reinstalled it, open Runbooks and install the 'runbooks' command again.\n" "$1" >&2
  exit 127
}
if [ ! -x "$runbooks_app" ]; then missing "$runbooks_app"; fi
case "${1-}" in
  mcp | test | validate)
{{findProgram}}
    if [ ! -x "$runbooks_program" ]; then missing "$runbooks_program"; fi
    exec "$runbooks_program" "$@"
    ;;
esac
for runbooks_arg in "$@"; do
  if [ "$runbooks_arg" = {{verboseFlag}} ]; then exec "$runbooks_app" "$@"; fi
done
## A plain & leaves the app in the launcher's process group, which a terminal's SIGHUP or Ctrl+C reaches.
trap '' HUP
if command -v setsid >/dev/null 2>&1; then
  setsid "$runbooks_app" "$@" </dev/null >/dev/null 2>&1 &
else
  ## macOS has no setsid(1); its /bin/sh is bash, whose set -m gives the app its own process group.
  if [ -n "${BASH_VERSION-}" ]; then set -m; fi
  "$runbooks_app" "$@" </dev/null >/dev/null 2>&1 &
fi
