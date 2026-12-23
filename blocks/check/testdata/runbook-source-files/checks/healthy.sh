#!/usr/bin/env bash
set -euo pipefail

test "$0" = "$RUNBOOK_SOURCE_FILES/checks/healthy.sh"
source "$(dirname "$0")/lib.sh"
healthy
