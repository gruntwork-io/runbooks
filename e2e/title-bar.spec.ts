/**
 * The window's title bar, end to end, as today's app has it: the window
 * has no frame (packages/app-main/src/system/theme.ts), and the page's
 * header is its title bar (packages/app-renderer/src/titleBar.tsx). On
 * macOS the traffic lights sit inset in it; on Windows and Linux Electron
 * draws the window's controls over its right end, in the theme's colors.
 * A count and a bar along its bottom edge say how many of the runbook's
 * steps are done, and the count goes to the next step not done.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Locator, Page, TestInfo } from "@playwright/test"
import { expect, expectCleanRunbook, type Launched, test, trust } from "./fixtures.ts"
import { readFromMain, resizeMainWindow, runInMain } from "./main-process.ts"

const WALK = path.join(import.meta.dirname, "runbooks", "walk")

/** The window as main has it: where it and its page are, its least size, and its background. */
const windowOf = (app: Launched["app"]) =>
  readFromMain(
    app,
    ({ BrowserWindow }) => {
      const [win] = BrowserWindow.getAllWindows()
      if (win === undefined) throw new Error("no window")
      return {
        bounds: win.getBounds(),
        content: win.getContentBounds(),
        least: win.getMinimumSize(),
        background: win.getBackgroundColor().toUpperCase(),
      }
    },
    undefined,
  )

/** Where `locator` is drawn, failing when it isn't. */
async function boxOf(locator: Locator) {
  const box = await locator.boundingBox()
  if (box === null) throw new Error(`${locator.toString()} is not drawn`)
  return box
}

/** The Window Controls Overlay as the page reads it, which Electron shows with `titleBarOverlay`. */
const overlayOf = (page: Page) =>
  page.evaluate(() => {
    const overlay = (
      navigator as Navigator & {
        windowControlsOverlay?: { visible: boolean; getTitlebarAreaRect(): DOMRect }
      }
    ).windowControlsOverlay
    if (overlay === undefined || !overlay.visible) return undefined
    const { x, width, height } = overlay.getTitlebarAreaRect()
    return { right: x + width, height }
  })

const menuOf = (page: Page) => page.getByRole("banner").getByRole("button", { name: "Menu" })

/** Zooms the page in by `factor`, as View > Zoom In does: the window keeps its size, and the page's width shrinks. */
const zoom = (app: Launched["app"], factor: number) =>
  runInMain(
    app,
    ({ BrowserWindow }, by) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(by),
    factor,
  )

test.describe("the window's title bar", () => {
  test("is the page's header: no frame above it, a least width of 1024, and the window's controls clear of the Menu", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [WALK] })
    await expectCleanRunbook(page)
    const shown = await windowOf(app)
    // A frame's title bar would put the page below the window's top.
    expect(shown.content.y).toBe(shown.bounds.y)
    expect(shown.least).toEqual([1024, 600])
    const header = await boxOf(page.getByRole("banner"))
    // As high as the controls Electron draws over it on Windows and Linux (TITLE_BAR_HEIGHT).
    expect({ y: header.y, height: header.height }).toEqual({ y: 0, height: 64 })
    // Past macOS's traffic lights.
    const logo = await boxOf(
      page.getByRole("banner").getByRole("img", { name: "Gruntwork Runbooks" }),
    )
    expect({ x: logo.x, height: logo.height }).toEqual({ x: 80, height: 32 })

    const overlay = await overlayOf(page)
    if (process.platform === "darwin") expect(overlay).toBeUndefined()
    else {
      // Electron's minimize, maximize and close, as high as the header, left of which the Menu sits.
      expect(overlay?.height).toBe(64)
      const menu = await boxOf(menuOf(page))
      expect(menu.x + menu.width).toBeLessThanOrEqual(overlay?.right ?? 0)
    }
  })

  // An element with no region of its own is dragged with the header it is in.
  test("is dragged by the header, and by nothing in it a click or a hover is for, nor the Menu that opens over it", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [WALK] })
    await expectCleanRunbook(page)
    const regions = () =>
      page.evaluate(() => {
        const header = document.querySelector("header")
        if (header === null) throw new Error("no header")
        const regionOf = (element: Element) =>
          getComputedStyle(element).getPropertyValue("-webkit-app-region")
        return {
          header: regionOf(header),
          controls: Array.from(
            header.querySelectorAll("button, input, [data-testid='runbook-name']"),
            (element) =>
              `${element.getAttribute("aria-label") ?? element.textContent}: ${regionOf(element)}`,
          ),
          menus: Array.from(
            document.querySelectorAll("[data-radix-popper-content-wrapper]"),
            regionOf,
          ),
        }
      })
    expect(await regions()).toEqual({
      header: "drag",
      controls: [
        "Copy runbook path: no-drag",
        "Walk the document: no-drag",
        "Copy session name: no-drag",
        expect.stringMatching(/^Rename session [a-z-]+: no-drag$/),
        "Copy session directory: no-drag",
        // The step count, a button while a step is left.
        "0 of 1 step done: no-drag",
        "Menu: no-drag",
      ],
      menus: [],
    })
    // The session's name, renamed in place, is a field.
    await page.getByTestId("session-name").click()
    await expect(
      page.getByRole("banner").getByRole("textbox", { name: "Session name" }),
    ).toBeFocused()
    expect((await regions()).controls).toContain("Session name: no-drag")
    await page.keyboard.press("Escape")

    await menuOf(page).click()
    await expect(page.getByRole("menu")).toBeVisible()
    expect((await regions()).menus).toEqual(["no-drag"])
  })

  test("cuts a long runbook name short at 1024px wide, the least, between the logo and the Menu", async ({
    launch,
  }, testInfo: TestInfo) => {
    const folder = testInfo.outputPath(
      "a-runbook-whose-folder-name-is-much-too-long-to-show-whole-in-the-title-bar",
    )
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, "runbook.mdx"), "# Long name\n")
    const { app, page } = await launch({ args: [folder] })
    await expectCleanRunbook(page)
    await resizeMainWindow(app, 1024, 600)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1024)

    const banner = page.getByRole("banner")
    const name = banner.getByTestId("runbook-name")
    const logo = await boxOf(banner.getByRole("img", { name: "Gruntwork Runbooks" }))
    const menu = await boxOf(menuOf(page))
    const shown = await boxOf(name)
    expect(shown.x).toBeGreaterThan(logo.x + logo.width)
    expect(shown.x + shown.width).toBeLessThan(menu.x)
    // The rest of the session's part fits before the Menu too.
    const folderButton = await boxOf(banner.getByRole("button", { name: "Copy session directory" }))
    expect(folderButton.x + folderButton.width).toBeLessThan(menu.x)
    // Cut short, and whole in its tooltip.
    expect(await name.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
    await expect(name).toHaveAttribute("title", path.basename(folder))
  })

  test("below 768px wide, as zoomed in at the least width, shows only the session's part: no runbook name and no Menu", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [WALK] })
    await expectCleanRunbook(page)
    await resizeMainWindow(app, 1024, 600)
    const banner = page.getByRole("banner")
    await expect(menuOf(page)).toBeVisible()
    await expect(banner.getByTestId("runbook-name")).toBeVisible()

    await zoom(app, 1.6)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThan(768)
    await expect(menuOf(page)).toBeHidden()
    await expect(banner.getByTestId("runbook-name")).toBeHidden()
    await expect(banner.getByTestId("session-name")).toBeVisible()
    await expect(banner.getByRole("button", { name: "Copy session directory" })).toBeVisible()
  })

  test("colors the window by the theme, from launch and at each change", async ({ launch }) => {
    const { app, page } = await launch({ settings: { theme: "dark" } })
    // Today's: the page's own background, which shows before it paints.
    expect((await windowOf(app)).background).toBe("#1F1F1F")
    await menuOf(page).click()
    await page.getByRole("menuitemradio", { name: "Light" }).click()
    await expect.poll(async () => (await windowOf(app)).background).toBe("#FAF9F5")
    await menuOf(page).click()
    await page.getByRole("menuitemradio", { name: "Dark" }).click()
    await expect.poll(async () => (await windowOf(app)).background).toBe("#1F1F1F")
  })

  test("counts the runbook's steps done, in a bar along its bottom edge and, from 1250px wide, in words", async ({
    launch,
  }, testInfo: TestInfo) => {
    const folder = testInfo.outputPath("two-steps")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      '# Two steps\n\n<Command id="first" command="true" />\n\n<Command id="second" command="true" />\n',
    )
    const { app, page } = await launch({ args: [folder] })
    await expectCleanRunbook(page)
    const banner = page.getByRole("banner")
    const count = banner.getByTestId("runbook-progress-count")
    const bar = banner.getByRole("progressbar", { name: "Runbook progress" })
    await expect(count).toHaveText("0 of 2 steps done")
    await expect(bar).toHaveAttribute("aria-valuenow", "0")

    await trust(page)
    await page
      .locator("#runbook-block-first")
      .getByRole("button", { name: "Run", exact: true })
      .click()
    await expect(count).toHaveText("1 of 2 steps done")
    await expect(bar).toHaveAttribute("aria-valuenow", "1")
    // Along the header's bottom edge, over its border, the width of the window.
    const header = await boxOf(banner)
    const drawn = await boxOf(bar)
    expect({ x: drawn.x, width: drawn.width, bottom: drawn.y + drawn.height }).toEqual({
      x: 0,
      width: header.width,
      bottom: header.y + header.height,
    })

    // At the least width, below 1250px, the count and the "Session" label go, and the bar stays.
    await resizeMainWindow(app, 1024, 700)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1024)
    await expect(banner.getByTestId("runbook-name")).toBeVisible()
    await expect(count).toBeHidden()
    await expect(banner.getByText("Session", { exact: true })).toBeHidden()
    await expect(bar).toBeVisible()
  })

  // The theme's lg breakpoint (packages/ui/src/theme.css), today's.
  test('shows the step count and the "Session" label from 1250px wide, and neither at 1249px', async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [WALK] })
    await expectCleanRunbook(page)
    const banner = page.getByRole("banner")
    const count = banner.getByTestId("runbook-progress-count")
    const label = banner.getByText("Session", { exact: true })

    await resizeMainWindow(app, 1250, 700)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1250)
    await expect(count).toBeVisible()
    await expect(label).toBeVisible()

    await resizeMainWindow(app, 1249, 700)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1249)
    await expect(count).toBeHidden()
    await expect(label).toBeHidden()
    await expect(banner.getByRole("progressbar", { name: "Runbook progress" })).toBeVisible()
  })

  test("goes from the count to the next step not done, showing the chapter that holds it, and from the last back to the first", async ({
    launch,
  }, testInfo: TestInfo) => {
    const folder = testInfo.outputPath("steps-in-chapters")
    fs.mkdirSync(folder, { recursive: true })
    const filler = Array.from({ length: 60 }, (_, line) => `Line ${line + 1}.\n\n`).join("")
    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      [
        "# Steps in chapters\n\n",
        '<Chapter id="one" title="One">\n\n<Command id="first" command="true" />\n\n',
        '<Command id="second" command="true" />\n\n</Chapter>\n\n',
        `<Chapter id="two" title="Two">\n\n${filler}<Command id="third" command="true" />\n\n</Chapter>\n`,
      ].join(""),
    )
    const { page } = await launch({ args: [folder] })
    await expectCleanRunbook(page)
    await trust(page)
    const frameOf = (id: string) => page.locator(`#runbook-block-${id}`)
    await frameOf("first").getByRole("button", { name: "Run", exact: true }).click()
    /** The count, a button while `done` of the three steps are done. */
    const count = (done: number) =>
      page.getByRole("banner").getByRole("button", { name: `${done} of 3 steps done` })
    const chapter = page.getByRole("navigation", { name: "Chapter bar" })
    await expect(chapter).toContainText("Chapter 1 of 2 · One")

    await count(1).click()
    await expect(frameOf("second")).toBeInViewport()
    // The next is on the chapter the window hides: it shows that chapter, scrolled to the step.
    await count(1).click()
    await expect(chapter).toContainText("Chapter 2 of 2 · Two")
    await expect(frameOf("third")).toBeInViewport()
    await expect(page.getByText("Line 1.", { exact: true })).not.toBeInViewport()
    // From the last back to the first not done.
    await count(1).click()
    await expect(chapter).toContainText("Chapter 1 of 2 · One")
    await expect(frameOf("second")).toBeInViewport()
    await frameOf("second").getByRole("button", { name: "Run", exact: true }).click()
    await count(2).click()
    await expect(chapter).toContainText("Chapter 2 of 2 · Two")
    await frameOf("third").getByRole("button", { name: "Run", exact: true }).click()
    // Every step done: the count is only text.
    await expect(page.getByTestId("runbook-progress-count")).toHaveText("3 of 3 steps done")
    await expect(page.getByRole("banner").getByRole("button", { name: /steps done/ })).toHaveCount(
      0,
    )
  })
})
