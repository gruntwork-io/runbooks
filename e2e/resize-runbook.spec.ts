import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { resizeMainWindow } from "./main-process.ts"
import { dragBy, expect, expectCleanRunbook, test } from "./fixtures.ts"

const RUNBOOK = path.join(
  import.meta.dirname,
  "..",
  "testdata",
  "sample-runbooks",
  "my-first-runbook",
)

const savedWidth = (userDataDir: string): unknown => {
  const file = path.join(userDataDir, "settings.json")
  return fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, "utf8")).settings?.runbookWidth
    : undefined
}

test.describe("runbook resize handle", () => {
  test("drags the runbook's width beside the files workspace", async ({ launch, userDataDir }) => {
    const { app, page } = await launch({ args: [RUNBOOK] })
    await expectCleanRunbook(page)
    await resizeMainWindow(app, 1280, 900)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1280)
    const runbook = page.locator(".app-main")
    const handle = page.getByRole("separator", { name: "Resize the runbook" })
    const width = async () => (await runbook.boundingBox())?.width
    // A drag or a key lands on a whole pixel, where the layout's own width may not.
    const off = (expected: number) => async () =>
      Math.abs(((await width()) ?? Number.NaN) - Math.round(expected))

    await showFiles(page)
    const defaultWidth = (await width()) ?? 0
    expect(defaultWidth).toBeGreaterThan(0)

    await dragBy(page, handle, 120)
    await expect.poll(off(defaultWidth + 120)).toBeLessThanOrEqual(1)

    await handle.focus()
    await page.keyboard.press("ArrowLeft")
    await expect.poll(off(defaultWidth + 104)).toBeLessThanOrEqual(1)

    await handle.click()
    await expect.poll(off(defaultWidth + 104)).toBeLessThanOrEqual(1)

    await dragBy(page, handle, -1000)
    await expect.poll(width).toBe(400)

    await dragBy(page, handle, 50)
    await expect.poll(width).toBeCloseTo(450, 0)
    await expect.poll(() => savedWidth(userDataDir)).toBe(450)
    await page.reload()
    await showFiles(page)
    await expect.poll(width).toBeCloseTo(450, 0)

    await handle.dblclick()
    await expect.poll(width).toBeCloseTo(defaultWidth, 0)
    await expect.poll(() => savedWidth(userDataDir)).toBe(null)

    await page.reload()
    await showFiles(page)
    await expect.poll(width).toBeCloseTo(defaultWidth, 0)
  })
})

async function showFiles(page: Page) {
  await expect(page.locator(".runbook")).toBeVisible({ timeout: 15_000 })
  await page.getByTitle("Show generated files").click()
  await page.waitForFunction(() => document.getAnimations().length === 0)
}
