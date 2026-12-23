    runbooks_pipes=$(mktemp -d "${TMPDIR:-/tmp}/runbooks.XXXXXX") && mkfifo "$runbooks_pipes/alive" "$runbooks_pipes/mount" || exit 127
    ## The program and what it starts inherit 9, the watcher doesn't, so the watcher reads the end of 8 once they are all gone.
    exec 9<>"$runbooks_pipes/alive" 8<"$runbooks_pipes/alive" 7<>"$runbooks_pipes/mount" 6<"$runbooks_pipes/mount"
    rm "$runbooks_pipes/alive" "$runbooks_pipes/mount" && rmdir "$runbooks_pipes"
    runbooks_session=
    if command -v setsid >/dev/null 2>&1; then runbooks_session=setsid; fi
    ## The trap comes after the image starts: its FUSE daemon ends itself with TERM, and would inherit an ignored one.
    $runbooks_session sh -c '
      unset APPIMAGE_EXTRACT_AND_RUN
      "$0" --appimage-mount </dev/null >&7 7>&- 8<&- &
      trap "" HUP TERM
      exec 7>&-
      read -r _ <&8
      kill -KILL "$!" 2>/dev/null
    ' "$runbooks_app" 9>&- 6<&- </dev/null >/dev/null &
    exec 7>&- 8<&-
    runbooks_mount=
    while [ -z "$runbooks_mount" ] && read -r runbooks_line <&6; do
      case "$runbooks_line" in
        /*) runbooks_mount=$runbooks_line ;;
        ?*) printf '%s\n' "$runbooks_line" >&2 ;;
      esac
    done
    exec 6<&-
    runbooks_program="$runbooks_mount/resources/bin/runbooks-test"
    if [ ! -x "$runbooks_program" ]; then
      printf "runbooks: %s could not be mounted, so 'runbooks %s' can't run. Check that FUSE is installed.\n" "$runbooks_app" "$1" >&2
      exit 127
    fi
