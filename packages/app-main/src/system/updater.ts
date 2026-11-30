/**
 * Updates, as today's app has them (electron/main/updater.ts), through
 * electron-updater and the GitHub release feed electron-builder publishes:
 *
 * - A packaged app checks once, 10 seconds after it starts, so the window
 *   has time to appear. An unpackaged one (`just app-dev`, the e2e tests)
 *   never does: it never even loads the updater.
 * - An update found is said in a message box, and downloaded once the
 *   person dismisses it (`autoDownload` off).
 * - Downloaded, a message box offers Restart, which installs it now, or
 *   Later. It is installed when the app quits either way
 *   (`autoInstallOnAppQuit`).
 * - Each step, and each failure, goes to the log.
 *
 * Only `import type` from electron and electron-updater, so bun tests it
 * with stand-ins.
 */
import type { Dialog } from "electron"
import type { AppUpdater } from "electron-updater"
import { errorMessage } from "@runbooks/core/errors/message"

/** How long after start a packaged app checks for an update. */
export const UPDATE_CHECK_DELAY_MS = 10_000

/** What the updater uses of electron-updater's `autoUpdater`. */
export type Updater = Pick<
  AppUpdater,
  | "autoDownload"
  | "autoInstallOnAppQuit"
  | "on"
  | "checkForUpdates"
  | "downloadUpdate"
  | "quitAndInstall"
>

export interface UpdaterOptions {
  /** `app.isPackaged`. */
  readonly packaged: boolean
  /** electron-updater's `autoUpdater`, asked for only when packaged. */
  readonly updater: () => Updater
  readonly dialog: Pick<Dialog, "showMessageBox">
  /** Main's log, one line at a time. */
  readonly log: (line: string) => void
  /** Runs `check` after `millis`: setTimeout, unless a test gives its own. */
  readonly later?: (check: () => void, millis: number) => void
}

/** Starts checking for updates, once, if the app is packaged. Call once, on app ready. */
export function startUpdater({
  packaged,
  updater: load,
  dialog,
  log: write,
  later = (check, millis) => void setTimeout(check, millis),
}: UpdaterOptions): void {
  const log = (line: string) => write(`updater: ${line}`)
  if (!packaged) {
    log("Skipping auto-update in development mode")
    return
  }
  const updater = load()
  // Not downloaded until the person is told.
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = true

  updater.on("checking-for-update", () => log("Checking for update…"))
  updater.on("update-available", (info) => {
    log(`Update available: ${info.version}`)
    dialog
      .showMessageBox({
        type: "info",
        title: "Update Available",
        message: `A new version (${info.version}) is available. It will be downloaded in the background.`,
        buttons: ["OK"],
      })
      .then(() => updater.downloadUpdate())
      .catch((error: unknown) => log(`Download failed: ${errorMessage(error)}`))
  })
  updater.on("update-not-available", () => log("No update available"))
  updater.on("download-progress", (progress) =>
    log(`Download progress: ${Math.round(progress.percent)}%`),
  )
  updater.on("update-downloaded", (info) => {
    log(`Update downloaded: ${info.version}`)
    dialog
      .showMessageBox({
        type: "info",
        title: "Update Ready",
        message: `Version ${info.version} has been downloaded. Restart now to apply the update?`,
        buttons: ["Restart", "Later"],
        defaultId: 0,
      })
      .then(({ response }) => {
        if (response === 0) updater.quitAndInstall()
      })
      .catch((error: unknown) => log(`Restart prompt failed: ${errorMessage(error)}`))
  })
  updater.on("error", (error) => log(`Error: ${error.message}`))

  later(() => {
    updater.checkForUpdates().catch((error: unknown) => log(`Check failed: ${errorMessage(error)}`))
  }, UPDATE_CHECK_DELAY_MS)
}
