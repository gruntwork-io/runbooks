import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { readFromMain, resizeMainWindow } from "./main-process.ts"
import {
  dragBy,
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const paragraphs = (chapter: string) =>
  Array.from({ length: 60 }, (_, i) => `${chapter} paragraph ${i + 1}.`).join("\n\n")

const WIDE_CONTENT = [
  "```\n" + "x".repeat(400) + "\n```",
  "| " + Array.from({ length: 30 }, (_, i) => `column ${i + 1}`).join(" | ") + " |",
  "|" + Array.from({ length: 30 }, () => "---").join("|") + "|",
  "| " + Array.from({ length: 30 }, (_, i) => `value ${i + 1}`).join(" | ") + " |",
  "",
  "y".repeat(300),
  '<Iframe id="page" src="./assets/page.html" title="Page" />',
].join("\n")

const LONG_RUNBOOK = [
  "# Scrollbar",
  `<Chapter title="First">\n\n${WIDE_CONTENT}\n\n${paragraphs("First")}\n\n</Chapter>`,
  `<Chapter title="Second">\n\n${paragraphs("Second")}\n\n</Chapter>`,
].join("\n\n")

const FILES_RUNBOOK = LONG_RUNBOOK.replace(
  "# Scrollbar",
  '# Scrollbar\n\n<Command id="generate" title="Generate a file" command={`echo hello > "$GENERATED_FILES/hello.txt"`} />',
)

const SHORT_RUNBOOK = "# Scrollbar\n\nOne paragraph."

function measure(page: Page) {
  return page.evaluate(() => {
    const box = document.querySelector<HTMLElement>("article.runbook")
    if (!box) throw new Error("the runbook's box (article.runbook) is not on the page")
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
    const scrollbarWidth = (el: HTMLElement) => {
      const { border } = sides(el)
      return el.offsetWidth - el.clientWidth - border[0] - border[1]
    }
    // The colors go first, in whichever function the computed style writes them.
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
      windowRight: document.documentElement.clientWidth,
      dividerLeft: (() => {
        const divider = document.querySelector(".files-divider")?.getBoundingClientRect()
        return divider === undefined || divider.width === 0 ? null : divider.left
      })(),
      columnWidth: scrollerRect.width,
      contentsIcon:
        (document.querySelector(".contents-show")?.getBoundingClientRect().width ?? 0) > 0,
      boxRight: boxRect.right,
      boxScrollbarWidth: scrollbarWidth(box),
      border,
      padding,
      contentLeft: box.clientLeft + padding[0],
      contentRight: boxRect.right - (boxRect.left + box.clientLeft + box.clientWidth) + padding[1],
      shadow,
      gapLeft: boxRect.left - scrollerRect.left - scrollerBorder[0],
      gapRight: scrollbarRight - scrollbarWidth(scroller) - boxRect.right,
      gapBottom: scroller.scrollHeight - (boxRect.bottom - scrollerRect.top + scroller.scrollTop),
      scrollerPaddingBottom: parseFloat(getComputedStyle(scroller).paddingBottom),
    }
  })
}

type Layout = Awaited<ReturnType<typeof measure>>

function expectSymmetricBox(m: Layout, label: string, edge: number = m.windowRight) {
  const at = `${label}: ${JSON.stringify(m)}`
  expect(m.scrollerIsMain, `the pane scrolls the runbook, ${at}`).toBe(true)
  expect(m.scrollWidth, `no sideways scroll, ${at}`).toBe(m.clientWidth)
  expect(m.boxScrollbarWidth, at).toBe(0)
  expect(m.border[0], at).toBe(m.border[1])
  expect(m.padding[0], at).toBe(m.padding[1])
  expect(Math.abs(m.contentLeft - m.contentRight), at).toBeLessThanOrEqual(1)
  // A narrow column has room for the icon of the contents at its left.
  const forIcon = m.contentsIcon ? Math.min(24, Math.max(0, 976 - m.columnWidth)) : 0
  expect(
    Math.abs(m.gapLeft - forIcon - m.gapRight),
    `equal room beside the box, ${at}`,
  ).toBeLessThanOrEqual(1)
  expect(m.shadow.bottom, `the box has a shadow, ${at}`).toBeGreaterThan(0)
  expect(m.gapLeft, `room for the shadow, ${at}`).toBeGreaterThanOrEqual(m.shadow.left)
  expect(m.gapRight, `room for the shadow, ${at}`).toBeGreaterThanOrEqual(m.shadow.right)
  // The box's height can be fractional; the pane's scroll height is rounded.
  expect(m.gapBottom + 1, `room for the shadow, ${at}`).toBeGreaterThanOrEqual(m.shadow.bottom)
  expect(Math.abs(m.scrollbarRight - edge), at).toBeLessThanOrEqual(1)
  expect(Math.abs(m.boxRight + m.gapRight + m.scrollbarWidth - edge), at).toBeLessThanOrEqual(1)
}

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

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: theme })
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
    .toBe(theme === "dark")
}

async function pickTheme(page: Page, theme: "Light" | "Dark") {
  await page.getByRole("button", { name: "Menu" }).click()
  await page.getByRole("menuitemradio", { name: theme }).click()
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
    .toBe(theme === "Dark")
  await expect(page.getByRole("menu")).toHaveCount(0)
  await page.waitForFunction(() => document.getAnimations().length === 0)
}

test.describe("runbook scrollbar", () => {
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
    const bar = page.getByRole("navigation", { name: "Chapters", exact: true })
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
        expect(m.boxRight, at).toBeLessThanOrEqual(m.scrollbarRight - m.scrollbarWidth + 1)
        expectSymmetricBox(m, label)
        expect(m.colorScheme, at).toBe(theme)
      }
    }

    const pane = page.getByRole("main")
    await pane.evaluate((el) => el.scrollBy({ top: 600 }))
    await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    const [barTop, paneTop] = await Promise.all([
      bar.evaluate((el) => el.getBoundingClientRect().top),
      pane.evaluate((el) => el.getBoundingClientRect().top),
    ])
    expect(Math.abs(barTop - paneTop)).toBeLessThanOrEqual(1)

    await pane.evaluate((el) => el.scrollTo({ top: el.scrollHeight }))
    await expect
      .poll(() => pane.evaluate((el) => el.scrollTop + el.clientHeight - el.scrollHeight))
      .toBeGreaterThanOrEqual(-1)
    expectSymmetricBox(await measure(page), "scrolled to the end")
  })

  test("sits against the divider with the files shown, in the theme picked from the Menu, and the box keeps its shape dragged to its narrowest", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launchOn(launch, testInfo, FILES_RUNBOOK)
    await page.emulateMedia({ colorScheme: "light" })
    await trust(page)
    const generate = page.locator("#runbook-block-generate")
    await generate.getByRole("button", seenAs("Run")).click()
    await expect(generate).toHaveAttribute("data-status", "Done")
    await expect(page.locator(".files-split")).toHaveAttribute("data-files", "shown")
    await page.getByRole("button", { name: "Load page" }).click()
    await expect(page.locator("webview")).toHaveCount(1)

    for (const [width, height] of [
      [1280, 900],
      [1920, 1080],
    ] as const) {
      await resize(app, page, width, height)
      for (const theme of ["Light", "Dark"] as const) {
        await pickTheme(page, theme)
        const label = `${width}px, files shown, ${theme}`
        const m = await measure(page)
        const at = `${label}: ${JSON.stringify(m)}`
        expect(m.scrolls, at).toBe(true)
        expect(m.scrollbarWidth, at).toBeGreaterThan(0)
        expect(m.dividerLeft, at).not.toBeNull()
        const divider = m.dividerLeft ?? Number.NaN
        expect(Math.abs(m.scrollbarRight - divider), at).toBeLessThanOrEqual(1)
        expect(m.boxRight, at).toBeLessThanOrEqual(m.scrollbarRight - m.scrollbarWidth + 1)
        expectSymmetricBox(m, label, divider)
        expect(m.colorScheme, at).toBe(theme.toLowerCase())
      }
    }

    await resize(app, page, 1280, 900)
    await dragBy(page, page.getByRole("separator", { name: "Resize the runbook" }), -1000)
    const pane = page.getByRole("main")
    await expect.poll(async () => (await pane.boundingBox())?.width).toBe(400)
    const narrowest = await measure(page)
    expect(narrowest.dividerLeft, JSON.stringify(narrowest)).not.toBeNull()
    expectSymmetricBox(narrowest, "dragged to 400px", narrowest.dividerLeft ?? Number.NaN)
  })

  test("ends at the window's foot in a narrow window, so the window never scrolls", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launchOn(launch, testInfo, LONG_RUNBOOK)
    const pane = page.getByRole("main")
    for (const [width, height] of [
      [1100, 800],
      [1024, 700],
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
    // --hide-scrollbars draws no scroll bar, as macOS overlay ones leave the page; Electron draws classic ones.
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
        expect(m.scrollbarWidth, `room for a scroll bar is kept, ${at}`).toBeGreaterThan(0)
        if (runbook === SHORT_RUNBOOK) {
          expect(m.scrolls, at).toBe(false)
          expect(Math.abs(m.gapBottom - m.scrollerPaddingBottom), at).toBeLessThanOrEqual(1)
        }
        expectSymmetricBox(m, `${width}px`)
      }
    })
  }
})
