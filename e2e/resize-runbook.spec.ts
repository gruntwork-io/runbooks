/**
 * The divider between the runbook and the Files panel, end to end: the old
 * app's web/e2e/resize-runbook.spec.ts, which no ruling changes, in the
 * rebuilt app's window. Runs in the real window, as the widths come from
 * its layout: the runbook follows the dragged divider, the width persists
 * across a reload (the engine's `runbookWidth` setting), and a double-click
 * puts back the width the layout gives the runbook itself.
 *
 * Differences from the baseline, for the rebuilt app alone: the app's
 * window, at the size of the old spec's page (1280 wide, the panel's
 * layout from 1250); the runbook's pane is `.app-main`, the window's
 * scroller, where the old one was `runbook-scroller`.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { resizeMainWindow } from "../electron/e2e/main-process.ts"
import { expect, expectCleanRunbook, test } from "./fixtures.ts"

const RUNBOOK = path.join(
  import.meta.dirname,
  "..",
  "testdata",
  "sample-runbooks",
  "my-first-runbook",
)

/**
 * The runbook width the settings file in `userDataDir` holds: undefined
 * before the engine writes it, null for the layout's own. The window draws a
 * dragged width at once and saves it after, so a reload waits for this.
 */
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
    // The pane, which scrolls: the width the handle drags, scrollbar included.
    const runbook = page.locator(".app-main")
    const handle = page.getByRole("separator", { name: "Resize the runbook" })
    const width = async () => (await runbook.boundingBox())?.width
    // How far the width is from `expected` as a drag or a key lands it: on
    // a whole pixel, where the layout's own width may not be one.
    const off = (expected: number) => async () =>
      Math.abs(((await width()) ?? Number.NaN) - Math.round(expected))

    await showFiles(page)
    const defaultWidth = (await width()) ?? 0
    expect(defaultWidth).toBeGreaterThan(0)

    await drag(page, handle, 120)
    await expect.poll(off(defaultWidth + 120)).toBeLessThanOrEqual(1)

    // The arrow keys move a focused handle.
    await handle.focus()
    await page.keyboard.press("ArrowLeft")
    await expect.poll(off(defaultWidth + 104)).toBeLessThanOrEqual(1)

    // A click doesn't change the width.
    await handle.click()
    await expect.poll(off(defaultWidth + 104)).toBeLessThanOrEqual(1)

    // The runbook can't be dragged narrower than 400px.
    await drag(page, handle, -1000)
    await expect.poll(width).toBe(400)

    // The dragged width comes back after a reload.
    await drag(page, handle, 50)
    await expect.poll(width).toBeCloseTo(450, 0)
    // The saved width comes from the engine's settings after the page draws.
    await expect.poll(() => savedWidth(userDataDir)).toBe(450)
    await page.reload()
    await showFiles(page)
    await expect.poll(width).toBeCloseTo(450, 0)

    // Double-clicking the handle puts back the default width.
    await handle.dblclick()
    await expect.poll(width).toBeCloseTo(defaultWidth, 0)
    await expect.poll(() => savedWidth(userDataDir)).toBe(null)

    await page.reload()
    await showFiles(page)
    await expect.poll(width).toBeCloseTo(defaultWidth, 0)
  })
})

/** Shows the files workspace beside the runbook, once it has finished sliding in. */
async function showFiles(page: Page) {
  await expect(page.locator(".runbook")).toBeVisible({ timeout: 15_000 })
  await page.getByTitle("Show generated files").click()
  await page.waitForFunction(() => document.getAnimations().length === 0)
}

/**
 * Drags `handle` `dx` pixels to the right, or to the left when negative.
 *
 * Moves in steps of a quarter of the handle's width, so each move lands on the
 * handle even once it has lost the pointer capture. On the Linux CI runner the
 * X server can send a move with no button held mid-drag, which releases it.
 */
async function drag(page: Page, handle: Locator, dx: number) {
  const box = await handle.boundingBox()
  if (!box) throw new Error("The resize handle isn't on screen")
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + dx, y, { steps: Math.ceil(Math.abs(dx) / (box.width / 4)) })
  await page.mouse.up()
}
