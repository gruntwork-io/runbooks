import path from "node:path"
import type { ElectronApplication } from "@playwright/test"
import { expect, NO_SESSION_KEY, recordBrowserOpens, test } from "./fixtures.ts"
import { runInMain } from "./main-process.ts"

const RUNBOOK = path.join(import.meta.dirname, "..", "blocks", "inputs", "testdata", "end-to-end")

const size = (app: ElectronApplication, width: number, height: number, zoom = 1) =>
  runInMain(
    app,
    ({ BrowserWindow }, to) => {
      const [appWindow] = BrowserWindow.getAllWindows()
      appWindow?.setSize(to.width, to.height)
      appWindow?.webContents.setZoomFactor(to.zoom)
    },
    { width, height, zoom },
  )

/** Stands for a refused Keychain prompt, or a locked keyring, in this launch alone. */
const cannotEncrypt = (app: ElectronApplication) =>
  runInMain(
    app,
    ({ safeStorage }) => {
      const refuse = () => {
        throw new Error("refused")
      }
      safeStorage.encryptString = refuse
      safeStorage.decryptString = refuse
    },
    undefined,
  )

test("the note leaves the trust button in view at the smallest window, fits at 200% zoom, and its link opens the docs", async ({
  launch,
}) => {
  const { app, page } = await launch({
    args: [RUNBOOK],
    env: NO_SESSION_KEY,
    beforeStart: cannotEncrypt,
  })
  const opened = await recordBrowserOpens(app)
  const note = page.getByRole("region", { name: "Your progress isn't being saved" })
  await size(app, 1024, 600)
  await expect(note).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole("button", { name: "I trust this runbook" })).toBeInViewport({
    ratio: 1,
  })
  await size(app, 1440, 900, 2)
  await expect
    .poll(() =>
      note.evaluate((element) => [
        element.scrollWidth - element.clientWidth,
        Math.max(0, Math.ceil(element.getBoundingClientRect().right) - window.innerWidth),
        Math.max(0, -Math.floor(element.getBoundingClientRect().left)),
      ]),
    )
    .toEqual([0, 0, 0])
  await note.getByRole("link", { name: "Why progress isn't saved" }).focus()
  await page.keyboard.press("Enter")
  await expect
    .poll(opened)
    .toEqual(["https://runbooks.gruntwork.io/commands/sessions/#when-progress-isnt-saved"])
})
