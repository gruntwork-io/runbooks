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
  readonly restart: (install: () => void) => Promise<void>
  readonly installFailed: () => void
  readonly later?: (check: () => void, millis: number) => void
}

export function startUpdater({
  packaged,
  updater: load,
  dialog,
  log: write,
  restart,
  installFailed,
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
  let installing = false
  const install = () => {
    installing = true
    updater.quitAndInstall()
  }

  updater.on("checking-for-update", () => log("Checking for update…"))
  updater.on("update-available", (info) => {
    log(`Update available: ${info.version}`)
    dialog
      .showMessageBox({
        type: "info",
        title: "Update Available",
        message: `Runbooks ${info.version} is available. It downloads in the background, and you'll be asked before the app restarts.`,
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
        message: `Runbooks ${info.version} is ready. Restart to use it now, or choose Later and it installs when you quit.`,
        buttons: ["Restart", "Later"],
        defaultId: 0,
        cancelId: 1,
      })
      .then(({ response }) => {
        return response === 0 ? restart(install) : undefined
      })
      .catch((error: unknown) => log(`Restart prompt failed: ${errorMessage(error)}`))
  })
  updater.on("error", (error) => {
    log(`Error: ${error.message}`)
    if (installing) installFailed()
  })

  later(() => {
    updater.checkForUpdates().catch((error: unknown) => log(`Check failed: ${errorMessage(error)}`))
  }, UPDATE_CHECK_DELAY_MS)
}
