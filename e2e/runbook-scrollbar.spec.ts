/**
 * Where the runbook's scrollbar sits, end to end: the old app's
 * electron/e2e/runbook-scrollbar.spec.ts on the rebuilt window. The pane
 * (`.app-main`, the window's `main`) scrolls, not the runbook's bordered
 * box, so the scrollbar sits at the pane's right edge, outside the box. The
 * box keeps the same border and padding on both sides, and the pane leaves
 * room beside and below it for its shadow. Measured at 1280 and 1920px, in
 * the light and dark themes, with content wider than the box.
 *
 * What differs from the old spec:
 *
 * - The runbook here generates no files, so the Files panel stays hidden
 *   and the pane's right edge is the window's. The old spec's files-shown
 *   half, its divider and its drag to the 400px minimum are not here
 *   (baseline/gate/e2eSpecs.ts).
 * - The theme is the system's, switched by Chromium's
 *   `prefers-color-scheme` emulation, where the old spec picked it from the
 *   header's menu.
 * - A window's size is its content's (`getContentSize`), so a title bar
 *   doesn't shorten the pane the test measures.
 *
 * Playwright can't see a scrollbar, so its width comes from the scroller's
 * offsetWidth and clientWidth. Electron draws classic scrollbars here unless
 * it is launched with --hide-scrollbars, which stands in for macOS overlay
 * scrollbars: they take no width.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { readFromMain, resizeMainWindow } from "../electron/e2e/main-process.ts"
import { expect, type Launched, type LaunchOptions, runbookHeading, test } from "./fixtures.ts"

const paragraphs = (chapter: string) =>
  Array.from({ length: 60 }, (_, i) => `${chapter} paragraph ${i + 1}.`).join("\n\n")

/** Content wider than the box: none of it may make the pane scroll sideways. */
const WIDE_CONTENT = [
  "```\n" + "x".repeat(400) + "\n```",
  "| " + Array.from({ length: 30 }, (_, i) => `column ${i + 1}`).join(" | ") + " |",
  "|" + Array.from({ length: 30 }, () => "---").join("|") + "|",
  "| " + Array.from({ length: 30 }, (_, i) => `value ${i + 1}`).join(" | ") + " |",
  "",
  "y".repeat(300),
  '<Iframe id="page" src="./assets/page.html" title="Page" />',
].join("\n")

/** Two chapters, each long enough to scroll at every window size below. */
const LONG_RUNBOOK = [
  "# Scrollbar",
  `<Chapter title="First">\n\n${WIDE_CONTENT}\n\n${paragraphs("First")}\n\n</Chapter>`,
  `<Chapter title="Second">\n\n${paragraphs("Second")}\n\n</Chapter>`,
].join("\n\n")

/** Too short to scroll. */
const SHORT_RUNBOOK = "# Scrollbar\n\nOne paragraph."

/** Where the scrollbar and the runbook's box are, in the window's pixels. */
function measure(page: Page) {
  return page.evaluate(() => {
    const box = document.querySelector<HTMLElement>("article.runbook")
    if (!box) throw new Error("the runbook's box (article.runbook) is not on the page")
    // Whatever scrolls the runbook: the box itself, or the nearest element around it.
    let scroller: HTMLElement | null = box
    while (scroller && !["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement
    }
    if (!scroller) {
      throw new Error("nothing scrolls the runbook: no element around its box has overflow-y auto")
    }
    const sides = (el: HTMLElement) => {
      const style = getComputedStyle(el)
      return {
        border: [parseFloat(style.borderLeftWidth), parseFloat(style.borderRightWidth)] as const,
        padding: [parseFloat(style.paddingLeft), parseFloat(style.paddingRight)] as const,
      }
    }
    // The width a classic scrollbar takes inside an element's border.
    const scrollbarWidth = (el: HTMLElement) => {
      const { border } = sides(el)
      return el.offsetWidth - el.clientWidth - border[0] - border[1]
    }
    // How far the box's shadow reaches past each of its edges: each layer's
    // blur and spread, moved by its offset ("color x y blur spread"). The
    // colors go first, in whichever function the computed style writes them.
    const shadow = { left: 0, right: 0, bottom: 0 }
    for (const layer of getComputedStyle(box)
      .boxShadow.replace(/[a-z-]+\([^)]*\)/gi, "")
      .split(",")) {
      const lengths = layer
        .trim()
        .split(/\s+/)
        .filter((part) => part.endsWith("px"))
        .map(parseFloat)
      const [x = 0, y = 0, blur = 0, spread = 0] = lengths
      shadow.left = Math.max(shadow.left, blur + spread - x)
      shadow.right = Math.max(shadow.right, blur + spread + x)
      shadow.bottom = Math.max(shadow.bottom, blur + spread + y)
    }
    const scrollerRect = scroller.getBoundingClientRect()
    const scrollerBorder = sides(scroller).border
    const boxRect = box.getBoundingClientRect()
    const { border, padding } = sides(box)
    const scrollbarRight = scrollerRect.right - scrollerBorder[1]
    return {
      scrollerIsMain: scroller.tagName === "MAIN",
      scrolls: scroller.scrollHeight > scroller.clientHeight,
      scrollWidth: scroller.scrollWidth,
      clientWidth: scroller.clientWidth,
      colorScheme: getComputedStyle(scroller).colorScheme,
      scrollbarWidth: scrollbarWidth(scroller),
      scrollbarRight,
      // With the Files panel hidden, the pane ends at the window's right edge.
      windowRight: document.documentElement.clientWidth,
      boxRight: boxRect.right,
      boxScrollbarWidth: scrollbarWidth(box),
      border,
      padding,
      // From the box's outer edges to its content, scrollbar included.
      contentLeft: box.clientLeft + padding[0],
      contentRight: boxRect.right - (boxRect.left + box.clientLeft + box.clientWidth) + padding[1],
      shadow,
      // The room the pane leaves around the box, inside its border and scrollbar.
      gapLeft: boxRect.left - scrollerRect.left - scrollerBorder[0],
      gapRight: scrollbarRight - scrollbarWidth(scroller) - boxRect.right,
      gapBottom: scroller.scrollHeight - (boxRect.bottom - scrollerRect.top + scroller.scrollTop),
      scrollerPaddingBottom: parseFloat(getComputedStyle(scroller).paddingBottom),
    }
  })
}

type Layout = Awaited<ReturnType<typeof measure>>

/**
 * The pane scrolls the runbook, and the box has the same border and padding
 * on both sides, and nothing scrolls inside it. The pane never scrolls
 * sideways, and leaves the same room on both sides of the box, and enough
 * beside and below it for its shadow. Nothing but that room lies between
 * the box and the pane's edge.
 */
function expectSymmetricBox(m: Layout, label: string) {
  const at = `${label}: ${JSON.stringify(m)}`
  expect(m.scrollerIsMain, `the pane scrolls the runbook, ${at}`).toBe(true)
  expect(m.scrollWidth, `no sideways scroll, ${at}`).toBe(m.clientWidth)
  expect(m.boxScrollbarWidth, at).toBe(0)
  expect(m.border[0], at).toBe(m.border[1])
  expect(m.padding[0], at).toBe(m.padding[1])
  expect(Math.abs(m.contentLeft - m.contentRight), at).toBeLessThanOrEqual(1)
  expect(Math.abs(m.gapLeft - m.gapRight), `equal room beside the box, ${at}`).toBeLessThanOrEqual(
    1,
  )
  expect(m.shadow.bottom, `the box has a shadow, ${at}`).toBeGreaterThan(0)
  expect(m.gapLeft, `room for the shadow, ${at}`).toBeGreaterThanOrEqual(m.shadow.left)
  expect(m.gapRight, `room for the shadow, ${at}`).toBeGreaterThanOrEqual(m.shadow.right)
  // The box's height can be fractional; the pane's scroll height is rounded.
  expect(m.gapBottom + 1, `room for the shadow, ${at}`).toBeGreaterThanOrEqual(m.shadow.bottom)
  // At the window's edge, with only the room beside the box and the scrollbar before it.
  expect(Math.abs(m.scrollbarRight - m.windowRight), at).toBeLessThanOrEqual(1)
  expect(
    Math.abs(m.boxRight + m.gapRight + m.scrollbarWidth - m.windowRight),
    at,
  ).toBeLessThanOrEqual(1)
}

/** Sizes the window, then waits until the page has its new content size. */
async function resize(app: ElectronApplication, page: Page, width: number, height: number) {
  await resizeMainWindow(app, width, height)
  const [contentWidth, contentHeight] = await readFromMain(
    app,
    ({ BrowserWindow }) => {
      const [appWindow] = BrowserWindow.getAllWindows()
      if (!appWindow) throw new Error("the app has no window")
      return appWindow.getContentSize()
    },
    undefined,
  )
  await expect
    .poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]))
    .toEqual([contentWidth, contentHeight])
  await page.waitForFunction(() => document.getAnimations().length === 0)
}

/** The system theme, as the OS's color scheme sets it, and the window drawn in it. */
async function setTheme(page: Page, theme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: theme })
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
    .toBe(theme === "dark")
}

test.describe("runbook scrollbar", () => {
  /** Launches the app on `runbook`, saved as runbook.mdx beside an assets/page.html. */
  async function launchOn(
    launch: (options?: LaunchOptions) => Promise<Launched>,
    testInfo: TestInfo,
    runbook: string,
    ...switches: string[]
  ): Promise<Launched> {
    const runbookDir = testInfo.outputPath("scrollbar")
    fs.mkdirSync(path.join(runbookDir, "assets"), { recursive: true })
    fs.writeFileSync(path.join(runbookDir, "assets", "page.html"), "<p>An embedded page.</p>")
    fs.writeFileSync(path.join(runbookDir, "runbook.mdx"), runbook)
    const launched = await launch({ args: [...switches, runbookDir] })
    await expect(runbookHeading(launched.page, "Scrollbar")).toBeVisible({
      timeout: 60_000,
    })
    return launched
  }

  test("sits at the pane's edge, outside the runbook's box", async ({ launch }, testInfo) => {
    const { app, page } = await launchOn(launch, testInfo, LONG_RUNBOOK)
    const bar = page.getByRole("navigation", { name: "Chapter bar" })
    await expect(bar).toBeVisible()
    await page.getByRole("button", { name: "Load page" }).click()
    await expect(page.locator("webview")).toHaveCount(1)

    for (const [width, height] of [
      [1280, 900],
      [1920, 1080],
    ] as const) {
      await resize(app, page, width, height)
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme)
        const label = `${width}px, ${theme}`
        const m = await measure(page)
        const at = `${label}: ${JSON.stringify(m)}`
        expect(m.scrolls, at).toBe(true)
        expect(m.scrollbarWidth, at).toBeGreaterThan(0)
        // Outside the box: the box ends where the scrollbar starts.
        expect(m.boxRight, at).toBeLessThanOrEqual(m.scrollbarRight - m.scrollbarWidth + 1)
        expectSymmetricBox(m, label)
        // The scrollbar is drawn in the theme's colors.
        expect(m.colorScheme, at).toBe(theme === "dark" ? "dark" : "normal")
      }
    }

    // The chapter bar sticks at the top of the pane as it scrolls.
    const pane = page.getByRole("main")
    await pane.evaluate((el) => el.scrollBy({ top: 600 }))
    await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    const [barTop, paneTop] = await Promise.all([
      bar.evaluate((el) => el.getBoundingClientRect().top),
      pane.evaluate((el) => el.getBoundingClientRect().top),
    ])
    expect(Math.abs(barTop - paneTop)).toBeLessThanOrEqual(1)

    // Scrolled to the end, the room below the box is still there.
    await pane.evaluate((el) => el.scrollTo({ top: el.scrollHeight }))
    await expect
      .poll(() => pane.evaluate((el) => el.scrollTop + el.clientHeight - el.scrollHeight))
      .toBeGreaterThanOrEqual(-1)
    expectSymmetricBox(await measure(page), "scrolled to the end")
  })

  test("ends at the window's foot in a narrow window, so the window never scrolls", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launchOn(launch, testInfo, LONG_RUNBOOK)
    const pane = page.getByRole("main")
    for (const [width, height] of [
      [1100, 800],
      [900, 700],
    ] as const) {
      await resize(app, page, width, height)
      const m = await page.evaluate(() => ({
        windowScrollHeight: document.documentElement.scrollHeight,
        innerHeight,
      }))
      const at = `${width}x${height}: ${JSON.stringify(m)}`
      expect(m.windowScrollHeight, at).toBe(m.innerHeight)
      const bottom = await pane.evaluate((el) => el.getBoundingClientRect().bottom)
      expect(Math.abs(bottom - m.innerHeight), at).toBeLessThanOrEqual(1)
    }
  })

  for (const [name, runbook, switches] of [
    ["with overlay scrollbars", LONG_RUNBOOK, ["--hide-scrollbars"]],
    ["when the runbook is too short to scroll", SHORT_RUNBOOK, []],
  ] as const) {
    test(`keeps the runbook's box symmetric ${name}`, async ({ launch }, testInfo) => {
      const { app, page } = await launchOn(launch, testInfo, runbook, ...switches)
      for (const [width, height] of [
        [1280, 900],
        [1920, 1080],
      ] as const) {
        await resize(app, page, width, height)
        const m = await measure(page)
        const at = `${width}px: ${JSON.stringify(m)}`
        expect(m.scrollbarWidth, at).toBe(0)
        // A short runbook's box still reaches the room at the foot of the pane.
        if (runbook === SHORT_RUNBOOK) {
          expect(m.scrolls, at).toBe(false)
          expect(Math.abs(m.gapBottom - m.scrollerPaddingBottom), at).toBeLessThanOrEqual(1)
        }
        expectSymmetricBox(m, `${width}px`)
      }
    })
  }
})
