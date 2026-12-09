/**
 * Holds the app's start until the fixture reads main's output (fixtures.ts),
 * keeps what main itself writes to its standard output and error apart from
 * what Chromium's processes write to the same descriptors
 * (`globalThis.runbooksE2eWrites`, main-writes.mjs), and on macOS keeps a
 * test's window from taking the person's focus.
 * Electron loads it into main with `-r`, after Playwright's loader and
 * before the app. Playwright lets `app.whenReady()` resolve before
 * `electron.launch` returns, and its own readers take main's stdout and
 * stderr from the spawn, so what main writes before the fixture listens
 * never reaches the fixture. Here `app.whenReady()` resolves only once the
 * fixture calls `globalThis.runbooksE2eStart()`. The app asks for
 * `app.whenReady()` once its top level has run, so `globalThis.runbooksE2eLoaded`,
 * which settles then, says every listener the app registers before it is
 * ready is in place: a test can act on the app as the OS does before it
 * starts (`LaunchOptions.beforeStart`).
 */
import fs from "node:fs"
import { app, BrowserWindow } from "electron"
import { keepWrites } from "./main-writes.mjs"

// Electron leaves `-r <this file>` in main's argv, where the app would take
// this file for the runbook to open. Playwright's loader has taken its own.
const [, flag, file] = process.argv
if (flag !== "-r" || file === undefined || fs.realpathSync(file) !== import.meta.filename)
  throw new Error(
    `Expected -r ${import.meta.filename} first in main's argv: ${process.argv.join(" ")}`,
  )
process.argv.splice(1, 2)

const ready = app.whenReady.bind(app)
let start
const started = new Promise((resolve) => {
  start = resolve
})
let loaded
globalThis.runbooksE2eLoaded = new Promise((resolve) => {
  loaded = resolve
})
app.whenReady = () => {
  loaded()
  return started.then(ready)
}
globalThis.runbooksE2eStart = start
globalThis.runbooksE2eWrites = keepWrites([process.stdout, process.stderr])

// On macOS a test's window never takes the person's focus. The window is
// created hidden and shown at ready-to-show (main.ts), so every show passes
// through here and shows it without activating the app. A second instance
// focuses the window (main.ts), which does nothing here. The app runs as an
// accessory app, so a test run puts no icon in the Dock. Other platforms run
// as they are; CI runs Linux.
if (process.platform === "darwin") {
  const accessory = () => app.setActivationPolicy("accessory")
  app.once("will-finish-launching", accessory)
  app.once("ready", accessory)
  BrowserWindow.prototype.show = function () {
    this.showInactive()
  }
  BrowserWindow.prototype.focus = () => {}
}
