#!/usr/bin/env bash
# Waits for containers that run in the background, and prints each one's log. Fails if one failed,
# can't be found, or still runs when the time that all of them share is up.
# Usage: wait-for-containers.sh <container name...>

set -uo pipefail
: "${1:?the name of a container is missing}"

LIMIT_SECONDS="${CONTAINERS_LIMIT_SECONDS:-840}"
KILL_AFTER_SECONDS=10

failed=0
fail() {
  echo "::error::$*"
  failed=1
}

for name in "$@"; do
  left=$((LIMIT_SECONDS - SECONDS))
  # timeout takes 0 as no limit.
  [ "$left" -gt 0 ] || left=1
  code="$(timeout --kill-after="$KILL_AFTER_SECONDS" "$left" docker wait "$name")"
  waited=$?
  echo "::group::The log of the container $name"
  docker logs "$name" 2>&1
  echo "::endgroup::"
  docker inspect --format "The container $name started at {{.State.StartedAt}} and {{if .State.Running}}still runs{{else}}ended at {{.State.FinishedAt}}{{end}}." "$name"
  case "$waited:$code" in
    0:0) ;;
    0:[0-9]*) fail "The container $name failed: it exited with $code." ;;
    124:* | 137:*) fail "The container $name did not end within $LIMIT_SECONDS seconds." ;;
    *) fail "The container $name can't be waited for, so it may never have started (docker wait: exit $waited, '$code')." ;;
  esac
done
exit "$failed"
