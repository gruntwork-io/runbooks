import path from "node:path"
import type { ElectronApplication } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  NO_SESSION_KEY,
  recordBrowserOpens,
  test,
  trust,
} from "./fixtures.ts"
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

test("an app that can't encrypt says progress isn't saved, and what was saved before comes back after it", async ({
  launch,
}) => {
  const first = await launch({ args: [RUNBOOK] })
  await expectCleanRunbook(first.page)
  await trust(first.page)
  await first.page
    .locator("#runbook-block-config")
    .getByRole("textbox", { name: "Name" })
    .fill("web")
  await expect(first.page.locator(".unsaved")).toHaveCount(0)
  await first.app.close()

  const locked = await launch({ args: [RUNBOOK], env: NO_SESSION_KEY, beforeStart: cannotEncrypt })
  const note = locked.page.getByRole("region", { name: "Your progress isn't being saved" })
  await expect(note).toContainText("The session's files are kept.")
  await expect(note.getByRole("link", { name: "Why progress isn't saved" })).toBeVisible()
  await expect(locked.page.getByRole("list", { name: "Not resumed" })).toContainText(
    "Runbooks can't read your saved progress for",
  )
  await expect(locked.page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(0)
  await locked.app.close()

  const { page } = await launch({ args: [RUNBOOK] })
  await expect(
    page.locator("#runbook-block-config").getByRole("textbox", { name: "Name" }),
  ).toHaveValue("web")
  await expect(page.locator(".unsaved")).toHaveCount(0)
})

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
