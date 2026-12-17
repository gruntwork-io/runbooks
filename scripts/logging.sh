#!/usr/bin/env bash
# Documented at https://runbooks.gruntwork.io/authoring/blocks/command#logging. macOS's /bin/bash is Bash 3.2, so this file uses nothing newer.

if [ -n "${_RUNBOOKS_LOGGING_LOADED:-}" ]; then
  return 0 2>/dev/null || exit 0
fi
_RUNBOOKS_LOGGING_LOADED=1

_log_timestamp() {
  date -u +"%Y-%m-%dT%H:%M:%SZ"
}

_log_write() {
  local tag="$1"
  shift
  if [ -n "${RUNBOOK_LOG:-}" ] &&
    { printf '[%s] %s %s\n' "$(_log_timestamp)" "$tag" "$*" >> "$RUNBOOK_LOG"; } 2>/dev/null; then
    return 0
  fi
  printf '[%s] %s %s\n' "$(_log_timestamp)" "$tag" "$*" >&2
}

log_info() {
  _log_write "[INFO] " "$@"
}

log_warn() {
  _log_write "[WARN] " "$@"
}

log_error() {
  _log_write "[ERROR]" "$@"
}

log_debug() {
  if [ "${DEBUG:-}" = "true" ]; then
    _log_write "[DEBUG]" "$@"
  fi
}
