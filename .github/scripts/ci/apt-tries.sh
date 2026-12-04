#!/usr/bin/env bash

set -uo pipefail

# Runs a command that installs packages from the runner's apt mirror, as
# root, up to 3 times, stopping each try after 2 minutes.
# Usage: apt-tries.sh <command> [args...]
#   apt-tries.sh apt-get install -y xvfb
#   apt-tries.sh bunx playwright install-deps chromium
#
# A download from the mirror can stall partway without an error, and apt
# has no time limit of its own: a stall has held Playwright's deps step to
# its 10-minute timeout, where the whole install takes about 15 seconds.
# The try runs as root, so `timeout` can stop apt, which runs as root, and
# not only the command that started it. A try stopped mid-download resumes
# from apt's partial files; one stopped while dpkg installs leaves packages
# half configured, which the next try finishes first.

TRIES=3
TRY_SECONDS=120

for try in $(seq 1 "$TRIES"); do
  if [ "$try" -gt 1 ]; then
    sudo dpkg --configure -a
  fi
  sudo env "PATH=$PATH" timeout --kill-after=10 "$TRY_SECONDS" "$@" && exit 0
  status=$?
  echo "::warning::$* failed or ran past $TRY_SECONDS seconds (exit $status, try $try of $TRIES)." >&2
done
echo "::error::$* failed $TRIES times." >&2
exit 1
