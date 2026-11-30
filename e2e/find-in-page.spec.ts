/**
 * Find in page, end to end: the old app's electron/e2e/find-in-page.spec.ts
 * on the rebuilt window (packages/app-renderer/src/find). No ruling changes
 * what it tests, so it has no behaviour-change patch. What differs:
 *
 * - Find…, Find Next and Find Previous are their shortcuts, Cmd+F, Cmd+G
 *   and Shift+Cmd+G on macOS, Ctrl elsewhere (`command`), where the old
 *   spec clicked the Edit menu's items. The rebuilt window has no menu yet:
 *   the system package brings it, and its items call the same `find`.
 * - The app launches through fixtures.ts.
 * - One test is new: a search covers the chapter on screen and what is
 *   outside the chapters, not the window's own words, as today's Chapter
 *   docs say.
 *
 * Two of the old spec's tests come back with the shell packages they need:
 * "searches maximized logs with Find…, where Escape closes the search
 * first" with the logs package, and "stays clear of the narrow layout's
 * Markdown/Code toggle" with the files panel package.
 *
 * A search starts where the reader is, and every match, even one far
 * along a code line or under the find bar, which floats over the top of
 * the runbook, scrolls into view: jsdom lays nothing out, so this checks it.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import { resizeMainWindow } from "../electron/e2e/main-process.ts"
import { expect, type Launched, type LaunchOptions, test } from "./fixtures.ts"

const RUNBOOK = `# Find in page

The first needle is in this paragraph.

Some filler text between the matches.

Run \`needle --version\` to check the install.

The last needle is here.
`

/** Needles above, in and below the view once scrolled to paragraph 40, then one at the end of a long code line. */
const LONG_RUNBOOK = [
  "# Long runbook",
  ...Array.from(
    { length: 90 },
    (_, i) => `Paragraph ${i + 1}${[5, 45, 85].includes(i + 1) ? " has a needle" : ""}.`,
  ),
  "```\n" + "x".repeat(400) + " needle\n```",
].join("\n\n")

/** Rows of needles as wide as the runbook, far enough down to scroll either way. */
const NEEDLE_ROWS = 60
const ROWS_RUNBOOK = [
  "# Long rows",
  ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}.`),
  Array(NEEDLE_ROWS).fill("needle").join(" "),
  ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 41}.`),
].join("\n\n")

/** Two chapters, each with a needle in its title and its text, and one in the text outside them. */
const CHAPTERS_RUNBOOK = `# Chapters

The introduction has a needle.

<Chapter title="Needle one">

The first chapter's needle.

</Chapter>

<Chapter title="Needle two">

The second chapter's needle.

</Chapter>
`

/** Find…, Find Next and Find Previous, by the keys their Edit menu items bind. */
const SHORTCUTS = {
  find: "ControlOrMeta+F",
  "find-next": "ControlOrMeta+G",
  "find-previous": "Shift+ControlOrMeta+G",
} as const

test.describe("Find in page", () => {
  let page: Page

  /** Launches the app on `markdown`, saved as runbook.mdx in a folder named `folder`. */
  async function launchOn(
    launch: (options?: LaunchOptions) => Promise<Launched>,
    testInfo: TestInfo,
    markdown: string,
    heading: string,
    folder = "needle",
  ): Promise<Launched> {
    const runbookDir = testInfo.outputPath(folder)
    fs.mkdirSync(runbookDir, { recursive: true })
    fs.writeFileSync(path.join(runbookDir, "runbook.mdx"), markdown)
    const launched = await launch({ args: [runbookDir] })
    page = launched.page
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible({
      timeout: 60_000,
    })
    return launched
  }

  /** Find…, Find Next or Find Previous, as the menu item's shortcut asks for it. */
  const command = (id: keyof typeof SHORTCUTS) => page.keyboard.press(SHORTCUTS[id])

  /**
   * Find…, then waits for the find bar's input to take focus, so keys typed
   * next land in it, not on the page.
   */
  async function openFind() {
    await command("find")
    await expect(page.getByRole("textbox", { name: "Find in page" })).toBeFocused()
  }

  const highlightSize = (name: string) =>
    page.evaluate(
      (highlightName) => (CSS.highlights.get(highlightName) as Set<Range> | undefined)?.size ?? 0,
      name,
    )

  /**
   * Whether the current match is on screen: inside the window and every box
   * that clips it, and not under the find bar, which floats over the page.
   */
  const currentMatchInView = () =>
    page.evaluate(() => {
      const active = CSS.highlights.get("runbooks-find-active") as Set<Range> | undefined
      const range = active && [...active][0]
      if (!range) return false
      const rect = range.getBoundingClientRect()
      // A pixel of slack for fractional layout.
      const inside = (box: { top: number; bottom: number; left: number; right: number }) =>
        rect.top >= box.top - 1 &&
        rect.bottom <= box.bottom + 1 &&
        rect.left >= box.left - 1 &&
        rect.right <= box.right + 1
      if (!inside({ top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth }))
        return false
      for (let el = range.startContainer.parentElement; el; el = el.parentElement) {
        const style = getComputedStyle(el)
        if (
          (style.overflowX !== "visible" || style.overflowY !== "visible") &&
          !inside(el.getBoundingClientRect())
        ) {
          return false
        }
      }
      const bar = document.querySelector('[role="search"]')?.getBoundingClientRect()
      const underBar =
        !!bar &&
        rect.top < bar.bottom - 1 &&
        rect.bottom > bar.top + 1 &&
        rect.left < bar.right - 1 &&
        rect.right > bar.left + 1
      return !underBar
    })

  test("finds, steps through and highlights matches without losing focus", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, RUNBOOK, "Find in page")
    await openFind()

    const input = page.getByRole("textbox", { name: "Find in page" })
    const status = page.getByRole("search").getByRole("status")

    // Typed a key at a time: every keystroke searches, and none may be lost.
    await page.keyboard.type("needle")
    await expect(input).toHaveValue("needle")
    await expect(status).toHaveText("1 of 3")
    expect(await highlightSize("runbooks-find-match")).toBe(3)
    expect(await highlightSize("runbooks-find-active")).toBe(1)

    await page.keyboard.press("Enter")
    await expect(status).toHaveText("2 of 3")
    await expect(input).toBeFocused()

    await command("find-next")
    await expect(status).toHaveText("3 of 3")
    await command("find-next")
    await expect(status).toHaveText("1 of 3")
    await command("find-previous")
    await expect(status).toHaveText("3 of 3")

    await page.keyboard.press("Shift+Enter")
    await expect(status).toHaveText("2 of 3")

    // A button click steps too, and leaves focus in the input for typing.
    await page.getByRole("button", { name: "Next match" }).click()
    await expect(status).toHaveText("3 of 3")
    await expect(input).toBeFocused()

    await page.keyboard.press("Escape")
    await expect(page.getByRole("search")).toBeHidden()
    expect(await highlightSize("runbooks-find-match")).toBe(0)
    expect(await highlightSize("runbooks-find-active")).toBe(0)
  })

  test("reopens with the last query and reports no results", async ({ launch }, testInfo) => {
    await launchOn(launch, testInfo, RUNBOOK, "Find in page")
    await openFind()
    const input = page.getByRole("textbox", { name: "Find in page" })
    await page.keyboard.type("needle")
    await expect(input).toHaveValue("needle")
    await expect(page.getByRole("search").getByRole("status")).toHaveText("1 of 3")
    await page.keyboard.press("Escape")

    await openFind()
    await expect(input).toHaveValue("needle")
    await expect(page.getByRole("search").getByRole("status")).toHaveText("1 of 3")

    // The query is selected, so typing replaces it.
    await page.keyboard.type("haystack")
    await expect(input).toHaveValue("haystack")
    await expect(page.getByRole("search").getByRole("status")).toHaveText("No results")

    // The hidden files panel stays mounted at zero width; its placeholder
    // text isn't on screen, so it isn't a match.
    await input.fill("cloned repositories")
    await expect(page.getByRole("search").getByRole("status")).toHaveText("No results")
  })

  test("starts at the first match in view and scrolls each match into view", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, LONG_RUNBOOK, "Long runbook", "long")
    // Read from paragraph 40 on: paragraph 5's needle is above the view.
    await page
      .getByText("Paragraph 40.", { exact: true })
      .evaluate((p) => p.scrollIntoView({ block: "start" }))

    await openFind()
    await page.keyboard.type("needle")
    const status = page.getByRole("search").getByRole("status")
    await expect(status).toHaveText("2 of 4")
    await expect.poll(currentMatchInView).toBe(true)

    // Down to paragraph 85, across to the end of the code line, then around
    // to paragraph 5 at the top.
    for (const current of [3, 4, 1]) {
      await page.keyboard.press("Enter")
      await expect(status).toHaveText(`${current} of 4`)
      await expect.poll(currentMatchInView).toBe(true)
    }
  })

  // The bar sits lower in the narrow layout, under its Markdown/Code toggle.
  for (const [layout, width] of [
    ["wide", 1280],
    ["narrow", 900],
  ] as const) {
    test(`brings a match out from under the find bar (${layout} layout)`, async ({
      launch,
    }, testInfo) => {
      const { app } = await launchOn(launch, testInfo, ROWS_RUNBOOK, "Long rows", "rows")
      await resizeMainWindow(app, width, 800)
      // The first row of needles at the top of the runbook's box, where the
      // bar floats over the row's right-hand end.
      await page.getByText(/^needle needle/).evaluate((p) => p.scrollIntoView({ block: "start" }))

      await openFind()
      await page.keyboard.type("needle")
      const status = page.getByRole("search").getByRole("status")
      await expect(status).toHaveText(`1 of ${NEEDLE_ROWS}`)
      await expect.poll(currentMatchInView).toBe(true)

      // Along the first row, under the bar, and on into the next rows.
      for (let current = 2; current <= 30; current++) {
        await page.keyboard.press("Enter")
        await expect(status).toHaveText(`${current} of ${NEEDLE_ROWS}`)
        await expect.poll(currentMatchInView).toBe(true)
      }
    })
  }

  test("searches the chapter on screen and the text outside the chapters, not the window's own words", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, CHAPTERS_RUNBOOK, "Chapters", "chapters")
    const bar = page.getByRole("navigation", { name: "Chapter bar" })
    await expect(bar).toContainText("Chapter 1 of 2 · Needle one")
    await openFind()
    const input = page.getByRole("textbox", { name: "Find in page" })
    const status = page.getByRole("search").getByRole("status")

    // The introduction and the first chapter: not the second, which is
    // hidden, nor the chapter bar or the links at the chapter's end.
    await page.keyboard.type("needle")
    await expect(status).toHaveText("1 of 2")
    await input.fill("runbooks")
    await expect(status).toHaveText("No results")

    await bar.getByRole("button", { name: "Next chapter: Needle two" }).click()
    await expect(bar).toContainText("Chapter 2 of 2 · Needle two")
    await openFind()
    await input.fill("second chapter")
    await expect(status).toHaveText("1 of 1")
    await input.fill("first chapter")
    await expect(status).toHaveText("No results")
  })
})
