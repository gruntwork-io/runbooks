/**
 * Holds the app's start until the fixture reads main's output (fixtures.ts).
 * Electron loads it into main with `-r`, after Playwright's loader and
 * before the app. Playwright lets `app.whenReady()` resolve before
 * `electron.launch` returns, and its own readers take main's stdout and
 * stderr from the spawn, so what main writes before the fixture listens
 * never reaches the fixture. Here `app.whenReady()` resolves only once the
 * fixture calls `globalThis.runbooksE2eStart()`.
 */
import fs from "node:fs"
import { app, BrowserWindow } from "electron"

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
app.whenReady = () => started.then(ready)
globalThis.runbooksE2eStart = start

// On macOS a test's window never takes the person's focus: the app runs as
// an accessory app (no Dock icon, never the active app), windows show
// without activating, and focus calls do nothing. The window is created
// hidden and shown at ready-to-show (main.ts), so every show passes through
// here. Chromium would throttle a window that never comes to the front, so
// its backgrounding is off. Other platforms run as they are; CI runs Linux.
if (process.platform === "darwin") {
  const accessory = () => app.setActivationPolicy("accessory")
  app.once("will-finish-launching", accessory)
  app.once("ready", accessory)
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows")
  app.commandLine.appendSwitch("disable-renderer-backgrounding")
  app.commandLine.appendSwitch("disable-background-timer-throttling")
  BrowserWindow.prototype.show = function () {
    this.showInactive()
  }
  BrowserWindow.prototype.focus = () => {}
  BrowserWindow.prototype.moveTop = () => {}
  app.focus = () => {}
}
