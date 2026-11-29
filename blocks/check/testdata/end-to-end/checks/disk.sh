#!/usr/bin/env bash
set -euo pipefail
test "$FROM_TOOLS" = found
test "$SHELL_NAME" = bash
echo "free=4GB" >> "$RUNBOOK_OUTPUT"
log_warn "less than 5GB free"
exit 2
