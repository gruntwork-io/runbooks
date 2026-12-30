---
title: Telemetry
description: Runbooks sends no usage data. What its update check sends to GitHub.
---

Runbooks sends no usage data. It has no analytics and no crash reporting.

Earlier versions contained code for sending usage events to Mixpanel, but no release was configured to send them. That code has been removed.

## Update checks

The installed app checks GitHub for a new release each time it starts, about ten seconds after launch. It uses [electron-updater](https://github.com/electron-userland/electron-builder/tree/master/packages/electron-updater) with the [releases of gruntwork-io/runbooks](https://github.com/gruntwork-io/runbooks/releases):

1. It reads `https://github.com/gruntwork-io/runbooks/releases.atom` to find the newest release.
2. It downloads that release's update file: `latest-mac.yml` on macOS, `latest.yml` on Windows or `latest-linux.yml` on Linux.

If that release is newer than yours, Runbooks tells you, downloads it from GitHub and asks whether to restart to install it. If you choose not to restart, the update installs when you quit. If a script is running, **Restart** [asks first](/commands/sessions/#stopping-a-running-script), and **Keep running** leaves Runbooks open.

These requests go to GitHub, not to Gruntwork. GitHub sees your IP address, as it does for any request. electron-updater also sends an `x-user-staging-id` header with a random ID that it creates once and keeps in a file named `.updaterId` in the Runbooks data folder. The ID is not derived from your machine or your account. GitHub counts how often each release file is downloaded, and Gruntwork can see those counts but not who made the downloads.

An app that isn't packaged, such as one you run from source with `just dev`, does not check for updates. There is no setting to turn the check off.

The update check is in [`packages/app-main/src/system/updater.ts`](https://github.com/gruntwork-io/runbooks/blob/main/packages/app-main/src/system/updater.ts).

## `gh` and `glab`

When Runbooks itself runs `gh` or `glab`, to find a login for a sign-in block or for a runbook you open from a URL, it turns off their update notices, and `glab`'s telemetry: it sets `GH_NO_UPDATE_NOTIFIER=1` for `gh`, and `GLAB_CHECK_UPDATE=false` and `GLAB_SEND_TELEMETRY=false` for `glab`. It doesn't set them for a runbook's scripts: set them in a block's [`env`](/authoring/blocks/command/#setting-variables-with-env) to turn them off there.

## The `--no-telemetry` flag

`runbooks open` takes the `--no-telemetry` flag so existing launch commands keep working. It has no effect, because there is nothing to turn off. The installed `runbooks` command passes it to the app, which ignores it (see [open](/commands/open/#starting-the-app-without-the-runbooks-command)).

Earlier versions also read the `RUNBOOKS_TELEMETRY_DISABLE` environment variable. This version doesn't read it, so it has no effect either.
