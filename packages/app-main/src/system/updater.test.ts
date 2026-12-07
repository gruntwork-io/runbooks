import { describe, expect, it } from "bun:test"
import type { MessageBoxOptions } from "electron"
import { startUpdater, UPDATE_CHECK_DELAY_MS, type Updater } from "./updater.ts"

/** electron-updater's autoUpdater, as the updater uses it: what it was asked, and its events to emit. */
function fakeUpdater(check: () => Promise<unknown> = () => Promise.resolve(null)) {
  const listeners = new Map<string, (value?: unknown) => void>()
  const asked: string[] = []
  const updater = {
    autoDownload: true,
    autoInstallOnAppQuit: false,
    on: (event: string, listener: (value?: unknown) => void) => {
      listeners.set(event, listener)
      return updater
    },
    checkForUpdates: () => {
      asked.push("check")
      return check()
    },
    downloadUpdate: () => {
      asked.push("download")
      return Promise.resolve([])
    },
    quitAndInstall: () => void asked.push("quitAndInstall"),
  }
  const emit = (event: string, value?: unknown) => listeners.get(event)?.(value)
  return { updater: updater as unknown as Updater, fake: updater, asked, emit }
}

/** Starts the updater over stand-ins; the message boxes answer `response`. */
function starting(packaged: boolean, response = 0, check?: () => Promise<unknown>) {
  const { updater, fake, asked, emit } = fakeUpdater(check)
  const logged: string[] = []
  const shown: MessageBoxOptions[] = []
  const scheduled: number[] = []
  let checkLater: (() => void) | undefined
  let loaded = false
  startUpdater({
    packaged,
    updater: () => {
      loaded = true
      return updater
    },
    dialog: {
      showMessageBox: ((options: MessageBoxOptions) => {
        shown.push(options)
        return Promise.resolve({ response, checkboxChecked: false })
      }) as never,
    },
    log: (line) => logged.push(line),
    later: (run, millis) => {
      scheduled.push(millis)
      checkLater = run
    },
  })
  return { fake, asked, emit, logged, shown, scheduled, checkLater, loaded: () => loaded }
}

/** Lets the message boxes' answers and what follows them run. */
const settle = () => Bun.sleep(0)

describe("the updater", () => {
  it("in an unpackaged app, never reads electron-updater's autoUpdater or checks", () => {
    const { loaded, scheduled, logged } = starting(false)
    expect(loaded()).toBe(false)
    expect(scheduled).toEqual([])
    expect(logged).toEqual(["updater: Skipping auto-update in development mode"])
  })

  it("in a packaged app, checks once, 10 seconds after start, downloading nothing until told, and installing on quit", async () => {
    const { fake, asked, checkLater, scheduled } = starting(true)
    expect(scheduled).toEqual([UPDATE_CHECK_DELAY_MS])
    expect(UPDATE_CHECK_DELAY_MS).toBe(10_000)
    expect([fake.autoDownload, fake.autoInstallOnAppQuit]).toEqual([false, true])
    expect(asked).toEqual([])
    checkLater?.()
    await settle()
    expect(asked).toEqual(["check"])
  })

  it("says an update is available, then downloads it", async () => {
    const { asked, emit, shown, logged } = starting(true)
    emit("update-available", { version: "0.32.0" })
    await settle()
    expect(shown).toEqual([
      {
        type: "info",
        title: "Update Available",
        message: "A new version (0.32.0) is available. It will be downloaded in the background.",
        buttons: ["OK"],
      },
    ])
    expect(asked).toEqual(["download"])
    expect(logged).toContain("updater: Update available: 0.32.0")
  })

  it("offers to restart once downloaded: Restart installs it now, Later leaves it for the quit", async () => {
    const restart = starting(true, 0)
    restart.emit("update-downloaded", { version: "0.32.0" })
    await settle()
    expect(restart.shown).toEqual([
      {
        type: "info",
        title: "Update Ready",
        message: "Version 0.32.0 has been downloaded. Restart now to apply the update?",
        buttons: ["Restart", "Later"],
        defaultId: 0,
      },
    ])
    expect(restart.asked).toEqual(["quitAndInstall"])
    const later = starting(true, 1)
    later.emit("update-downloaded", { version: "0.32.0" })
    await settle()
    expect(later.asked).toEqual([])
  })

  it("logs each step and each failure", async () => {
    const { emit, logged, checkLater } = starting(true, 0, () =>
      Promise.reject(new Error("offline")),
    )
    emit("checking-for-update")
    emit("update-not-available")
    emit("download-progress", { percent: 41.6 })
    emit("error", new Error("bad feed"))
    checkLater?.()
    await settle()
    expect(logged).toEqual([
      "updater: Checking for update…",
      "updater: No update available",
      "updater: Download progress: 42%",
      "updater: Error: bad feed",
      "updater: Check failed: offline",
    ])
  })
})
