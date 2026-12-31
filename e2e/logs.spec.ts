/** Electron's save dialog can't be answered by a test, so each test gives the window's session a save path. */
import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page } from "@playwright/test"
import { readFromMain, runInMain } from "./main-process.ts"
import { expect, test, trust } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const RUNBOOK = path.join(import.meta.dirname, "runbooks", "logs")

async function ran(page: Page): Promise<Locator> {
  const count = page.locator("#runbook-block-count")
  await trust(page)
  await count.getByRole("button", seenAs("Run")).click()
  await expect(count.locator(".block-status")).toHaveText("Done")
  return count
}

function saveDownloadsAt(app: ElectronApplication, file: string) {
  return runInMain(
    app,
    ({ BrowserWindow }, savePath) => {
      const [appWindow] = BrowserWindow.getAllWindows()
      if (!appWindow) throw new Error("the app has no window")
      const offered: string[] = []
      Reflect.set(globalThis, "runbooksE2eOffered", offered)
      appWindow.webContents.session.on("will-download", (_event, item) => {
        offered.push(item.getFilename())
        item.setSavePath(savePath)
      })
    },
    file,
  )
}

const offered = (app: ElectronApplication) =>
  readFromMain(app, () => Reflect.get(globalThis, "runbooksE2eOffered") as string[], undefined)

test.describe("A task's log", () => {
  test("downloads the whole log, raw or structured, to the file the person chooses", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch({ args: [RUNBOOK] })
    const count = await ran(page)
    const file = testInfo.outputPath("saved")
    await saveDownloadsAt(app, file)

    await count.getByRole("button", { name: "Download Logs" }).click()
    await page.getByRole("menuitem", { name: "Raw Logs (.log)" }).click()
    await expect
      .poll(() => fs.existsSync(file) && fs.readFileSync(file, "utf8"))
      .toMatch(/step 300$/)
    const raw = fs.readFileSync(file, "utf8").split("\n")
    expect(raw).toHaveLength(301)
    expect(raw[0]).toMatch(/^\[[\dTZ:-]+\] \[INFO\] +counting$/)
    expect(raw.slice(1)).toEqual(Array.from({ length: 300 }, (_, i) => `step ${i + 1}`))
    fs.rmSync(file)

    await expect(page.getByRole("menu")).toBeHidden()
    await expect(count.getByRole("button", { name: "Download Logs" })).toBeFocused()
    await count.getByRole("button", { name: "Download Logs" }).click()
    await page.getByRole("menuitem", { name: "Structured Logs (.json)" }).click()
    await expect.poll(() => fs.existsSync(file) && fs.readFileSync(file, "utf8")).toMatch(/\]$/)
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual([
      {
        timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        level: "INFO",
        message: ["counting", ...Array.from({ length: 300 }, (_, i) => `step ${i + 1}`)].join("\n"),
        block_id: "count",
      },
    ])
    expect(await offered(app)).toEqual([
      expect.stringMatching(/^runbook-count-[\dT-]+Z\.log$/),
      expect.stringMatching(/^runbook-count-[\dT-]+Z\.json$/),
    ])
  })
})
