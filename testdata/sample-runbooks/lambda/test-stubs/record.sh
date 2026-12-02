# Sourced by the stand-in tools in bin/. `record TOOL ARGS...` appends one
# line, the tool and its arguments with each line break a space, to
# $GENERATED_FILES/.stub-calls/TOOL.log, which reaches generated/ when the
# run exits 0 or 2, so a step's assertions read the calls that step made.
# A run without $GENERATED_FILES, such as a Prerequisites check's, keeps no
# record.
record() {
  [ -n "${GENERATED_FILES:-}" ] || return 0
  mkdir -p "$GENERATED_FILES/.stub-calls"
  printf '%s\n' "$(printf '%s ' "$@" | tr '\n' ' ' | sed 's/ *$//')" \
    >>"$GENERATED_FILES/.stub-calls/$1.log"
}
