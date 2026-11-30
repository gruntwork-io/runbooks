/**
 * A task's log, end to end: it shows and searches every line the session
 * keeps of the run, not only the page the window follows, and Download Logs
 * saves the whole log where the person chooses (packages/app-renderer/src/logs/,
 * packages/app-main/src/logs/downloads.ts). No spec of today's covers
 * them: its log search is pinned by unit tests only. Maximized logs and
 * Find… are find-in-page.spec.ts's.
 *
 * Electron asks where to save a download in its save dialog, which a test
 * can't answer, so each test gives the window's session a save path first,
 * as the person's choice.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page } from "@playwright/test"
import { readFromMain, runInMain } from "../electron/e2e/main-process.ts"
import { expect, test, trust } from "./fixtures.ts"

/** count writes `[time] [INFO]  counting`, then step 1 to step 300. */
const RUNBOOK = path.join(import.meta.dirname, "runbooks", "logs")

/** Runs count and waits for it to be done. */
async function ran(page: Page): Promise<Locator> {
  const count = page.locator("#runbook-block-count")
  await trust(page)
  await count.getByRole("button", { name: "Run" }).click()
  await expect(count.locator(".block-status")).toHaveText("Done")
  return count
}

/** Saves each download the window starts at `file`, as the person would choose it, and keeps the name it offered. */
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

/** The names the window offered its downloads under, in turn. */
const offered = (app: ElectronApplication) =>
  readFromMain(app, () => Reflect.get(globalThis, "runbooksE2eOffered") as string[], undefined)

test.describe("A task's log", () => {
  test("shows and searches every line the session keeps of the run, past the page the window follows", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [RUNBOOK] })
    const count = await ran(page)
    const log = count.getByRole("region", { name: "Log output" })
    // The window follows the last 200 lines; the log reads the rest.
    await expect(log).toContainText(/counting\nstep 1\n/)
    await expect(log).toContainText("step 300")
    await expect(count.getByText(/^Lines /)).toHaveCount(0)

    await count.getByRole("button", { name: "Search logs" }).click()
    const input = count.getByRole("textbox", { name: "Find in logs" })
    await expect(input).toBeFocused()
    await input.fill("step 7")
    // step 7 and step 70 to 79, all above the page the window followed. The
    // log opens at its end, so the search starts on the closest above it.
    const status = count.getByRole("search", { name: "Search logs" }).getByRole("status")
    await expect(status).toHaveText("11 of 11")
    await input.press("Enter")
    await expect(status).toHaveText("1 of 11")
    expect(
      await page.evaluate(() =>
        [...(CSS.highlights.get("runbooks-log-active") ?? [])].map((range) =>
          range instanceof Range ? range.toString() : "not a Range",
        ),
      ),
    ).toEqual(["step 7"])

    await input.press("Escape")
    await expect(count.getByRole("search")).toHaveCount(0)
    await expect(log).toBeFocused()
  })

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

    await count.getByRole("button", { name: "Download Logs" }).click()
    await page.getByRole("menuitem", { name: "Structured Logs (.json)" }).click()
    await expect.poll(() => fs.existsSync(file) && fs.readFileSync(file, "utf8")).toMatch(/\]$/)
    // A line in neither format is added to the entry before it.
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual([
      {
        timestamp: expect.stringMatching(/^[\dTZ:-]+$/),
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
