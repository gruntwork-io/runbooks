/** Playwright lets app.whenReady() resolve before launch returns, so main's early output misses the fixture. */
import fs from "node:fs"
import { app, BrowserWindow } from "electron"
import { keepWrites } from "./main-writes.mjs"

// Electron leaves `-r <this file>` in main's argv, where the app would take it for the runbook to open.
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

// On macOS the window shows without activating the app, so a test run never takes the person's focus.
if (process.platform === "darwin") {
  const accessory = () => app.setActivationPolicy("accessory")
  app.once("will-finish-launching", accessory)
  app.once("ready", accessory)
  BrowserWindow.prototype.show = function () {
    this.showInactive()
  }
  BrowserWindow.prototype.focus = () => {}
}
