#!/usr/bin/env bash
set -euo pipefail

test "$0" = "$RUNBOOK_SOURCE_FILES/scripts/greet.sh"
source "$(dirname "$0")/lib.sh"

echo "message=$(greeting)" >> "$RUNBOOK_OUTPUT"
if [ -x "$0" ]; then
  echo "executable=yes" >> "$RUNBOOK_OUTPUT"
else
  echo "executable=no" >> "$RUNBOOK_OUTPUT"
fi
