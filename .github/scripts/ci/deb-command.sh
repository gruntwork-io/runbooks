#!/usr/bin/env bash
# Types the installed .deb's `runbooks` command in terminals, and checks that it gives the prompt
# back, that the app outlives its terminal, and that --verbose keeps it. Needs a display whose X
# server doesn't reset when its last client leaves (-noreset).
# Usage: deb-command.sh <runbook> [argument for the app...]

set -uo pipefail
runbook="$1"
shift

app=/opt/Runbooks/runbooks
PROMPT_SECONDS=10
START_SECONDS=60
STAY_SECONDS=5
QUIT_SECONDS=30
STOP_SECONDS=2

work="$(mktemp -d)"
terminals=()
sessions=()

# The app's main processes: the app's path among the arguments, no --type=, and this script's own
# process namespace, since a process of a container beside this script can name the path too.
app_pids() {
  ps -eo pid=,pidns=,args= | awk -v app="$app" -v own="$own_pidns" '
    $2 != own || / --type=/ { next }
    { for (i = 3; i <= NF; i++) if ($i == app) { print $1; next } }'
}

# Without the zombies, which no signal ends.
session_pids() {
  ps -eo pid=,sid=,stat= | awk -v sid="$1" '$2 == sid && $3 !~ /^Z/ { print $1 }'
}

column_of() {
  ps -o "$1=" -p "$2" | tr -d ' '
}

stop_started() {
  local session pid
  for pid in "${terminals[@]}"; do kill -KILL "$pid" 2>/dev/null; done
  for session in "${sessions[@]}"; do
    for pid in $(session_pids "$session"); do kill -TERM "$pid" 2>/dev/null; done
    wait_for "$STOP_SECONDS" session_ended "$session" && continue
    for pid in $(session_pids "$session"); do kill -KILL "$pid" 2>/dev/null; done
  done
}
trap stop_started EXIT

fail() {
  echo "::error::$*"
  local out
  for out in "$work"/*.out; do
    echo "--- the terminal $(basename "$out" .out):"
    cat -v "$out"
  done
  exit 1
}

wait_for() { # seconds, command...
  local left=$(($1 * 5))
  shift
  until "$@"; do
    left=$((left - 1))
    [ "$left" -gt 0 ] || return 1
    sleep 0.2
  done
}

saw() { grep -aq -- "$2" "$work/$1.out"; }
app_runs() { [ -n "$(app_pids)" ]; }
gone() { ! kill -0 "$1" 2>/dev/null; }
session_ended() { [ -z "$(session_pids "$1")" ]; }

# Opens a pseudo-terminal with an interactive bash in it: what is written to fd $typing is typed.
open_terminal() { # name
  mkfifo "$work/$1.in"
  script -qfc 'bash --norc --noprofile -i' "$work/$1.out" <"$work/$1.in" >/dev/null 2>&1 &
  terminal=$!
  terminals+=("$terminal")
  disown "$terminal"
  exec {typing}>"$work/$1.in"
  # Typed as two parts, so that the terminal's echo of it isn't what the check waits for.
  printf 'printf "SHELL-%%s\\n" "$$"\n' >&"$typing"
  wait_for "$START_SECONDS" saw "$1" 'SHELL-[0-9]' || fail "no shell started in the terminal $1"
  # The echo of the line has no digit after the dash.
  shell="$(grep -ao 'SHELL-[0-9][0-9]*' "$work/$1.out" | head -1 | cut -d- -f2)"
  [ -n "$shell" ] || fail "no process id for the shell of the terminal $1"
  # `script` may leave a shell of its own above bash, which then leads the session.
  shell_session="$(column_of sid "$shell")"
  [ -n "$shell_session" ] || fail "no session id for the shell of the terminal $1"
  sessions+=("$shell_session")
}

type_line() { printf '%s\n' "$1" >&"$typing"; }
marker='printf "PROMPT-%s\n" BACK'

own_pidns="$(column_of pidns $$)"
[[ "$own_pidns" =~ ^[0-9]+$ ]] || fail "ps shows no process namespace for this script, so it can't tell the app from a container's process"
[ -z "$(app_pids)" ] || fail "Runbooks already runs, which would take the launch over"

open_terminal first
typed="runbooks $(printf '%q ' "$runbook" "$@")"
type_line "$typed"
type_line "$marker"
wait_for "$PROMPT_SECONDS" saw first PROMPT-BACK ||
  fail "the prompt did not come back within $PROMPT_SECONDS seconds of: $typed"
wait_for "$PROMPT_SECONDS" app_runs || fail "no app process after: $typed"
sleep "$STAY_SECONDS"
started="$(app_pids | head -1)"
[ -n "$started" ] || fail "the app stopped within $STAY_SECONDS seconds of its start"

session="$(column_of sid "$started")"
tty="$(column_of tty "$started")"
ps -o pid,sid,tty,args -p "$shell,$started" | cut -c1-150
[ -n "$session" ] || fail "no session id for the app"
[ "$session" != "$shell_session" ] || fail "the app is in the shell's session, $shell_session"
[ "$tty" = "?" ] || fail "the app has the terminal $tty"
sessions+=("$session")

# As a closed terminal window does: the pseudo-terminal hangs up.
kill -KILL "$terminal"
exec {typing}>&-
wait_for "$PROMPT_SECONDS" gone "$shell" || fail "the shell did not stop with its terminal"
sleep "$STAY_SECONDS"
kill -0 "$started" 2>/dev/null || fail "the app stopped when its terminal closed"
echo "The prompt came back, and the app outlived its terminal."

# A second launch hands over to the app that runs, so stop that one first.
for pid in $(session_pids "$session"); do kill -TERM "$pid" 2>/dev/null; done
wait_for "$QUIT_SECONDS" gone "$started" || fail "the app did not stop on TERM"

open_terminal verbose
# A runbook that isn't there, which the app says on its standard error.
typed="runbooks --verbose $(printf '%q ' "$@" "$work/no-such-runbook.mdx")"
type_line "$typed"
type_line "$marker"
wait_for "$START_SECONDS" saw verbose 'could not open' ||
  fail "the app's logs did not come to the terminal after: $typed"
sleep "$STAY_SECONDS"
! saw verbose PROMPT-BACK || fail "the prompt came back while the app ran: $typed"
echo "--verbose kept the terminal and printed the app's logs."
