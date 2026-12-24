#!/bin/bash
# Runs for $CLOSE_RUNS_FOR seconds (1 by default), or until it is stopped.
# Stopped (SIGTERM), it writes a file in $CLOSE_STOPPING, a folder the scripts
# stopped with it share, waits until $CLOSE_SCRIPTS of them have, takes half a
# second to clean up, then writes the file `stopped-<its pid>` in the folder it
# runs in. It gives up on the others after 20 seconds or more, past its grace.
cleanup() {
  local looks=1000
  touch "${CLOSE_STOPPING:?}/$$"
  while [ "$(ls "$CLOSE_STOPPING" | wc -l)" -lt "$CLOSE_SCRIPTS" ]; do
    ((looks-- > 0)) || exit 1
    sleep 0.02
  done
  sleep 0.5
  echo stopped > "stopped-$$"
  exit 0
}
trap cleanup TERM
echo started
sleep "${CLOSE_RUNS_FOR:-1}" &
wait $!
