import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page } from "@playwright/test"
import {
  clickMenuItem,
  expect,
  expectCleanRunbook,
  NO_SESSION_KEY,
  openFileEvent,
  recordBrowserOpens,
  runbookHeading,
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

test("a step done while progress isn't saved lasts through a switch away and back and a reload, and only what was saved of it is gone after a quit", async ({
  launch,
}, testInfo) => {
  const runbook = (name: string) => {
    const folder = testInfo.outputPath(name)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, "step.sh"), "#!/bin/bash\necho done\n")
    const steps = ["first", "second"].map((id) => `<Command id="${id}" path="step.sh" />`)
    fs.writeFileSync(path.join(folder, "runbook.mdx"), [`# ${name}`, ...steps].join("\n\n"))
    return path.join(folder, "runbook.mdx")
  }
  const front = runbook("front")
  const other = runbook("other")
  const shown = (page: Page, name: string) =>
    expect(runbookHeading(page, name)).toBeVisible({ timeout: 60_000 })
  const step = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
  const isDone = (page: Page, id: string) =>
    expect(step(page, id).locator(".block-status")).toHaveText("Done")
  const run = async (page: Page, id: string) => {
    await step(page, id).getByRole("button", { name: "Run", exact: true }).click()
    await isDone(page, id)
  }

  const first = await launch({ args: [front] })
  await shown(first.page, "front")
  await trust(first.page)
  await run(first.page, "first")
  await run(first.page, "second")
  await first.app.close()

  const { app, page } = await launch({
    args: [front],
    env: NO_SESSION_KEY,
    beforeStart: cannotEncrypt,
  })
  await shown(page, "front")
  await run(page, "second")
  await openFileEvent(app, other)
  await shown(page, "other")
  await expect(page.locator(".unsaved")).toBeVisible()
  await clickMenuItem(app, ["File", "Switch Session…"])
  await page.getByRole("dialog", { name: "Sessions" }).locator(".sessions-row-open:enabled").click()
  await shown(page, "front")
  await isDone(page, "second")
  await clickMenuItem(app, ["View", "Reload"])
  await shown(page, "front")
  await isDone(page, "second")
  await expect(page.locator(".unsaved")).toBeVisible()
  await app.close()

  const next = await launch()
  await shown(next.page, "front")
  await expect(next.page.locator(".session-notice-text")).toContainText(
    "Runbooks couldn't save what you did last time, so it isn't shown.",
  )
  await expect(next.page.locator(".unsaved")).toHaveCount(0)
  await isDone(next.page, "first")
  await expect(
    step(next.page, "second").getByRole("button", { name: "Run", exact: true }),
  ).toBeEnabled()
  await expect(step(next.page, "second").locator(".block-status")).toHaveCount(0)
})
