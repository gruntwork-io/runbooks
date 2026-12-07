/**
 * The command palette in the window, end to end: today's checks
 * (electron/e2e/command-palette.spec.ts) on a runbook with a few sections
 * far enough apart that the last starts off screen. The Header menu's
 * item opens it; Jump to section scrolls the runbook, and so does typing
 * a heading's name; the last row and Find in page hand the focus to the
 * find bar. View > Command Palette… opens and closes it, and Escape
 * closes it; a theme command applies.
 *
 * Today's spec opens the palette by the menu item, as Cmd/Ctrl+K would,
 * since there the native accelerator is the only binding. The rebuilt
 * window has the shortcut itself, so these open it by the key and keep
 * the menu item's check, and they add that the key toggles it, and that
 * Go to chapter… and Jump to section follow the chapter shown (index line
 * 1229). The page's Content-Security-Policy refuses nothing meanwhile: a
 * modal dialog's or menu's `<style>` would be refused.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page } from "@playwright/test"
import { runInMain } from "./main-process.ts"
import { expect, expectCleanRunbook, runbookHeading, test, trust } from "./fixtures.ts"

/** Sections far enough apart that the last one starts off screen. */
const RUNBOOK = [
  "# Command palette",
  "## Prepare",
  ...Array.from({ length: 30 }, (_, i) => `Preparation step ${i + 1}.`),
  "## Deploy",
  ...Array.from({ length: 30 }, (_, i) => `Deployment step ${i + 1}.`),
  "## Verify",
  "Verify that the deployment worked.",
].join("\n\n")

/** The runbook, `RUNBOOK` unless given, written to a folder of the test's own. */
function written(folder: string, runbook = RUNBOOK): string {
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), runbook)
  return fs.realpathSync(folder)
}

/**
 * Records what the page's Content-Security-Policy refuses from now on, as
 * the directive and what it blocked, and returns a reader of it (as
 * inputs.spec.ts's).
 */
async function watchPolicy(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const refused: string[] = []
    Object.assign(globalThis, { refusedByPolicy: refused })
    document.addEventListener("securitypolicyviolation", (event) => {
      refused.push(`${event.effectiveDirective} ${event.blockedURI}`)
    })
  })
  return () => page.evaluate(() => [...(Reflect.get(globalThis, "refusedByPolicy") as string[])])
}

const palette = (page: Page) => page.getByRole("dialog", { name: "Command Palette" })

/** Cmd+K on macOS, Ctrl+K elsewhere, and waits for the palette's search to take the focus. */
async function openPalette(page: Page) {
  await page.keyboard.press("ControlOrMeta+k")
  await expect(palette(page)).toBeVisible()
  await expect(palette(page).getByRole("combobox")).toBeFocused()
}

/** Types `query` and runs the first matching command. */
async function run(page: Page, query: string) {
  await page.keyboard.type(query)
  await page.keyboard.press("Enter")
}

test.describe("Command palette", () => {
  let app: ElectronApplication
  let page: Page
  let refused: () => Promise<string[]>

  test.beforeEach(async ({ launch }, testInfo) => {
    ;({ app, page } = await launch({ args: [written(testInfo.outputPath("runbook"))] }))
    await expect(
      page.locator(".runbook-body").getByRole("heading", { name: "Command palette" }),
    ).toBeVisible({ timeout: 60_000 })
    refused = await watchPolicy(page)
  })

  test.afterEach(async () => {
    expect(await refused()).toEqual([])
  })

  /** View > Command Palette…, the system package's menu item, by today's id. */
  const clickPaletteMenuItem = () =>
    runInMain(
      app,
      ({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById("command-palette")
        if (!item) throw new Error("no Command Palette menu item")
        item.click()
      },
      undefined,
    )

  test("the menu item opens and closes it, and Escape closes it", async () => {
    await clickPaletteMenuItem()
    await expect(palette(page)).toBeVisible()
    await expect(palette(page).getByRole("combobox")).toBeFocused()
    await expect(palette(page).getByRole("option", { name: /Jump to section/ })).toBeVisible()

    await clickPaletteMenuItem()
    await expect(palette(page), "closed by the menu item").toBeHidden()

    await clickPaletteMenuItem()
    await expect(palette(page).getByRole("combobox")).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(palette(page)).toBeHidden()
  })

  test("Cmd/Ctrl+K opens and closes it", async () => {
    await openPalette(page)
    await page.keyboard.press("ControlOrMeta+k")
    await expect(palette(page)).toBeHidden()
    await openPalette(page)
  })

  test("the runbook behind it stays put under the wheel, and scrolls again once it closes", async () => {
    const runbook = page.getByRole("main")
    const scrolled = () => runbook.evaluate((main) => main.scrollTop)
    const { width, height } = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }))
    // Over the backdrop, in the window's corner, away from the palette.
    await page.mouse.move(width - 20, height - 20)
    await openPalette(page)
    await page.mouse.wheel(0, 600)
    // Past what the wheel's own scroll takes to land.
    await page.waitForTimeout(500)
    expect(await scrolled()).toBe(0)

    await page.keyboard.press("Escape")
    await expect(palette(page)).toBeHidden()
    await page.mouse.wheel(0, 600)
    await expect.poll(scrolled).toBeGreaterThan(0)
  })

  test("the Header menu's Command Palette… item opens it with focus", async () => {
    const menu = page.getByRole("button", { name: "Menu" })
    await menu.click()
    await page.getByRole("menuitem", { name: /Command Palette/ }).click()
    await expect(palette(page)).toBeVisible()
    await expect(palette(page).getByRole("combobox")).toBeFocused()

    // Escape gives the focus back to the menu's button, once the palette has gone.
    await page.keyboard.press("Escape")
    await expect(palette(page)).toBeHidden()
    await expect(menu).toBeFocused()
  })

  test("Jump to section scrolls the runbook to the chosen heading", async () => {
    const runbook = page.getByRole("main")
    const verify = runbookHeading(page, "Verify")
    expect(await runbook.evaluate((el) => el.scrollTop)).toBe(0)

    await openPalette(page)
    await run(page, "jump")
    await expect(palette(page).getByRole("option", { name: "Verify" })).toBeVisible()
    await run(page, "verify")

    await expect(palette(page)).toBeHidden()
    await expect(verify).toBeInViewport()
    await expect.poll(() => runbook.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  })

  test("typing a heading's name jumps to it without the Jump to section step", async () => {
    const verify = runbookHeading(page, "Verify")
    await openPalette(page)
    await expect(
      palette(page).getByRole("option", { name: /Jump to section › Verify/ }),
    ).toBeHidden()

    await page.keyboard.type("verify")
    await expect(
      palette(page).getByRole("option", { name: /Jump to section › Verify/ }),
    ).toBeVisible()
    await page.keyboard.press("Enter")

    await expect(palette(page)).toBeHidden()
    await expect(verify).toBeInViewport()
  })

  test("the last row finds the typed text in the page", async () => {
    await openPalette(page)
    await page.keyboard.type("Deployment step 7")
    const findRow = palette(page).getByRole("option", { name: 'Find "Deployment step 7" in page' })
    await expect(findRow).toBeVisible()
    await expect(palette(page).getByRole("option").last()).toHaveText(/Find "Deployment step 7"/)

    await page.keyboard.press("End")
    await page.keyboard.press("Enter")
    await expect(palette(page)).toBeHidden()
    const input = page.getByRole("textbox", { name: "Find in page" })
    await expect(input).toBeFocused()
    await expect(input).toHaveValue("Deployment step 7")
    await expect(page.getByRole("search").getByRole("status")).toHaveText("1 of 1")
  })

  test("Find in page opens the find bar with focus", async () => {
    await openPalette(page)
    await run(page, "find")
    await expect(palette(page)).toBeHidden()
    await expect(page.getByRole("textbox", { name: "Find in page" })).toBeFocused()

    // Keys typed right away land in the find bar, not on the page.
    await page.keyboard.type("Verify")
    await expect(page.getByRole("search").getByRole("status")).toHaveText("1 of 2")
  })

  test("switches the theme", async () => {
    const html = page.locator("html")
    await expect(html).not.toHaveClass(/dark/)

    await openPalette(page)
    await run(page, "theme dark")
    await expect(palette(page)).toBeHidden()
    await expect(html).toHaveClass(/dark/)
  })
})

test.describe("Command palette in a runbook with chapters", () => {
  const chapters = fs.realpathSync(
    path.join(import.meta.dirname, "..", "blocks", "chapter", "testdata", "chapters"),
  )

  test("Go to chapter… shows the chapter picked, and Jump to section lists the sections on screen", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [chapters] })
    await expectCleanRunbook(page)
    await trust(page)
    const refused = await watchPolicy(page)
    const bar = page.getByRole("navigation", { name: "Chapter bar" })
    await expect(bar).toContainText("Chapter 1 of 3 · Set up")
    const options = palette(page).getByRole("option")

    await openPalette(page)
    await run(page, "jump")
    await expect(options).toHaveText(["Chapters", "Name the app", "Prepare a workspace"])
    await page.keyboard.press("Escape")

    await openPalette(page)
    await expect(palette(page).getByRole("option", { name: /Go to chapter…/ })).toHaveText(
      /3 chapters/,
    )
    await run(page, "go to chapter")
    await expect(options).toHaveText([
      /^1\. Set up\s*current$/,
      "2. Deploy hello-world",
      "3. Verify",
    ])
    await run(page, "3. verify")
    await expect(palette(page)).toBeHidden()
    await expect(bar).toContainText("Chapter 3 of 3 · Verify")

    await openPalette(page)
    await run(page, "jump")
    await expect(options).toHaveText(["Chapters", "Check the deployment"])
    await run(page, "check")
    await expect(palette(page)).toBeHidden()
    await expect(runbookHeading(page, "Check the deployment")).toBeInViewport()
    expect(await refused()).toEqual([])
  })
})

test.describe("Command palette in a runbook with a closed <details>", () => {
  /** A heading inside an author's closed <details>, between two outside it. */
  const FOLDED = [
    "# Folded",
    "<details>\n<summary>\nMore\n</summary>\n\n## Hidden step\n\nInside the details.\n\n</details>",
    "## Shown step",
    "Outside the details.",
  ].join("\n\n")

  test("Jump to section leaves out a heading the closed <details> hides, and lists it once it is open", async ({
    launch,
  }, testInfo) => {
    const { page } = await launch({ args: [written(testInfo.outputPath("runbook"), FOLDED)] })
    await expect(
      page.locator(".runbook-body").getByRole("heading", { name: "Folded" }),
    ).toBeVisible({ timeout: 60_000 })
    const refused = await watchPolicy(page)
    const options = palette(page).getByRole("option")

    await openPalette(page)
    await run(page, "jump")
    await expect(options).toHaveText(["Folded", "Shown step"])
    await page.keyboard.press("Escape")
    await expect(palette(page)).toBeHidden()

    await page.getByText("More", { exact: true }).click()
    await expect(runbookHeading(page, "Hidden step")).toBeVisible()
    await openPalette(page)
    await run(page, "jump")
    await expect(options).toHaveText(["Folded", "Hidden step", "Shown step"])
    expect(await refused()).toEqual([])
  })
})
