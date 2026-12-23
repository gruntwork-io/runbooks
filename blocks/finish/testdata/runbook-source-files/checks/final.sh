#!/usr/bin/env bash
set -euo pipefail

test "$0" = "$RUNBOOK_SOURCE_FILES/checks/final.sh"
source "$(dirname "$0")/lib.sh"
finished
