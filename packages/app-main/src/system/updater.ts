/** Only `import type` from electron and electron-updater, so bun tests it with stand-ins. */
import type { Dialog } from "electron"
import type { AppUpdater } from "electron-updater"
import { errorMessage } from "@runbooks/core/errors/message"

export const UPDATE_CHECK_DELAY_MS = 10_000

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
  readonly packaged: boolean
  readonly updater: () => Updater
  readonly dialog: Pick<Dialog, "showMessageBox">
  readonly log: (line: string) => void
  readonly later?: (check: () => void, millis: number) => void
}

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
