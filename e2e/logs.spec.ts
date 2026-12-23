/** Electron's save dialog can't be answered by a test, so each test gives the window's session a save path. */
import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page } from "@playwright/test"
import { readFromMain, runInMain } from "./main-process.ts"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const RUNBOOK = path.join(import.meta.dirname, "runbooks", "logs")

async function ran(page: Page): Promise<Locator> {
  const count = page.locator("#runbook-block-count")
  await trust(page)
  await count.getByRole("button", { name: "Run" }).click()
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
  test("shows and searches every line the session keeps of the run, past the page the window follows", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [RUNBOOK] })
    await expectCleanRunbook(page)
    const count = await ran(page)
    const log = count.getByRole("region", { name: "Log output" })
    await expect(log).toContainText(/counting\nstep 1\n/)
    await expect(log).toContainText("step 300")
    await expect(count.getByText(/^Lines /)).toHaveCount(0)

    await count.getByRole("button", { name: "Search logs" }).click()
    const input = count.getByRole("textbox", { name: "Find in logs" })
    await expect(input).toBeFocused()
    await input.fill("step 7")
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

  test("copies the whole log as plain text, and a prompt for an LLM with its last lines, to the clipboard", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [RUNBOOK] })
    const count = await ran(page)
    const pasted = () => readFromMain(app, ({ clipboard }) => clipboard.readText(), undefined)
    await runInMain(app, ({ clipboard }) => clipboard.clear(), undefined)
    await expect(count.getByRole("region", { name: "Log output" })).toContainText(
      /counting\nstep 1\n/,
    )

    await count.getByRole("button", { name: "Copy logs" }).click()
    await expect.poll(pasted).toMatch(/step 300$/)
    const copied = (await pasted()).split("\n")
    expect(copied).toHaveLength(301)
    expect(copied[0]).toMatch(/^\[[\dTZ:-]+\] \[INFO\] +counting$/)
    expect(copied.slice(1)).toEqual(Array.from({ length: 300 }, (_, i) => `step ${i + 1}`))

    await count.getByRole("button", { name: "Copy prompt for LLM" }).click()
    await expect.poll(pasted).toMatch(/^Here are the logs for step `count` /)
    const prompt = await pasted()
    expect(prompt).toMatch(
      /^Here are the logs for step `count` of the Gruntwork Runbook \S+logs[/\\]runbook\.mdx:\n\n/,
    )
    expect(prompt).toContain("(Only the last 200 of 301 lines are shown.)\n\n```\nstep 101\n")
    expect(prompt).toContain("\nstep 300\n```\n\n")
    expect(
      prompt.endsWith(
        "The step succeeded. Summarize what it did and point out anything in the logs that needs attention.",
      ),
    ).toBe(true)
  })
})
