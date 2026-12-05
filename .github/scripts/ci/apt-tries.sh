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
#
# A slow mirror is never left on its own: the runner's apt reads its
# mirrors from a list (mirror+file:), one per line in the order it uses
# them, each with its priority, and goes to the next only when one fails.
# So each later try drops the first, while more than one is left, and the
# rest of the job uses the ones after it. Playwright's install-deps runs
# `apt-get update` first, so it reads the next mirror's package lists. A
# try of a command that doesn't, such as `apt-get install`, reads the
# lists the last update fetched; a mirror without one of their versions
# fails that try at once, with apt's "Failed to fetch ... 404".

TRIES=3
TRY_SECONDS=120
# How long a try that ignores TERM has before it gets KILL.
KILL_AFTER_SECONDS=10
# The runner image's list. Only GitHub's runners have one.
MIRRORS="${APT_MIRRORS_FILE:-/etc/apt/apt-mirrors.txt}"

# Drops the first mirror from MIRRORS, while more than one is left, and
# prints the list before and after.
next_mirror() {
  if [ ! -f "$MIRRORS" ]; then
    echo "No mirror list at $MIRRORS: the next try uses apt's sources as they are."
    return
  fi
  echo "apt's mirrors, in order:"
  cat "$MIRRORS"
  if [ "$(grep -c . "$MIRRORS")" -le 1 ]; then
    echo "One mirror is left, so the next try uses it again."
    return
  fi
  # Written beside it and moved in, so apt never reads a half-written list.
  sudo sh -c 'tail -n +2 "$1" > "$1.next" && mv "$1.next" "$1"' sh "$MIRRORS"
  echo "The next try uses these:"
  cat "$MIRRORS"
}

for try in $(seq 1 "$TRIES"); do
  if [ "$try" -gt 1 ]; then
    sudo dpkg --configure -a
    next_mirror
  fi
  sudo env "PATH=$PATH" timeout --kill-after="$KILL_AFTER_SECONDS" "$TRY_SECONDS" "$@" && exit 0
  status=$?
  echo "::warning::$* failed or ran past $TRY_SECONDS seconds (exit $status, try $try of $TRIES)." >&2
done
echo "::error::$* failed $TRIES times." >&2
exit 1
