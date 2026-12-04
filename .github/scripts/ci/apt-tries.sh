#!/usr/bin/env bash

# Not -e: a try that fails is retried, so its exit is read, not fatal.
set -uo pipefail

# Runs a command that installs packages from the runner's apt mirror, as
# root, up to 3 times, stopping each try after 2 minutes.
# Usage: apt-tries.sh <command> [args...]
#   apt-tries.sh apt-get install -y xvfb
#   apt-tries.sh bunx playwright install-deps chromium
#
# A download from the mirror can slow to a trickle, and apt has no time
# limit of its own, nor one on a download that keeps sending: a trickle has
# held Playwright's deps step to its 10-minute timeout, where the install
# takes 12 to 33 seconds. The try runs as root, so `timeout` can stop apt,
# which runs as root, and not only the command that started it. A try
# stopped mid-download resumes from apt's partial files; one stopped while
# dpkg installs leaves packages half configured, which the next try
# finishes first. scripts/apt-tries.test.ts runs it with stubs.

TRIES=3
TRY_SECONDS=120
# How long a try that ignores TERM has before it gets KILL.
KILL_AFTER_SECONDS=10

for try in $(seq 1 "$TRIES"); do
  if [ "$try" -gt 1 ]; then
    sudo dpkg --configure -a
  fi
  sudo env "PATH=$PATH" timeout --kill-after="$KILL_AFTER_SECONDS" "$TRY_SECONDS" "$@" && exit 0
  status=$?
  echo "::warning::$* failed or ran past $TRY_SECONDS seconds (exit $status, try $try of $TRIES)." >&2
done
echo "::error::$* failed $TRIES times." >&2
exit 1
