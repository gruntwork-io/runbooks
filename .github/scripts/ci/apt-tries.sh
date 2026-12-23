#!/usr/bin/env bash

set -uo pipefail

# apt has no overall time limit, not even on a download that keeps trickling in.

TRIES=3
TRY_SECONDS="${APT_TRY_SECONDS:-120}"
KILL_AFTER_SECONDS=10
MIRRORS="${APT_MIRRORS_FILE:-/etc/apt/apt-mirrors.txt}"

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
