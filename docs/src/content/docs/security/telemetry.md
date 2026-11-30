---
title: Telemetry
description: Runbooks sends no usage data and has no update check.
---

Runbooks sends no usage data. It has no analytics, no crash reporting and no update check.

Earlier versions contained code for sending usage events to Mixpanel, but no release was configured to send them. That code has been removed.

## No update check

Earlier versions checked GitHub for a new release each time the installed app started. This version doesn't check: to update, download the new release from the [releases of gruntwork-io/runbooks](https://github.com/gruntwork-io/runbooks/releases).

## `gh` and `glab`

When Runbooks itself runs `gh` or `glab`, to find a login for a sign-in block or to check which version you have, it turns off their update notices, and `glab`'s telemetry: it sets `GH_NO_UPDATE_NOTIFIER=1` for `gh`, and `GLAB_CHECK_UPDATE=false` and `GLAB_SEND_TELEMETRY=false` for `glab`. It doesn't set them for a runbook's scripts: set them in a block's [`env`](/authoring/blocks/command/#setting-variables-with-env) to turn them off there.

## The `--no-telemetry` flag

`runbooks open` takes the `--no-telemetry` flag so existing launch commands keep working. It has no effect, because there is nothing to turn off. `runbooks open` isn't built yet, and the app itself ignores the flag (see [open](/commands/open/#until-runbooks-open-is-built)).

Earlier versions also read the `RUNBOOKS_TELEMETRY_DISABLE` environment variable. This version doesn't read it, so it has no effect either.
