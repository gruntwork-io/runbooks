import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page, TestInfo } from "@playwright/test"
import { readFromMain, resizeMainWindow, runInMain } from "./main-process.ts"
import {
  clickMenuItem,
  expect,
  type Launched,
  type LaunchOptions,
  sizeWindow,
  test,
  trust,
  WIDE_WINDOW,
  zoomTo200,
} from "./fixtures.ts"

const RUNBOOK = `# Find in page

The first needle is in this paragraph.

Some filler text between the matches.

Run \`needle --version\` to check the install.

The last needle is here.
`

const NOT_FOUND =
  "Not found in this runbook. Some parts aren't searched, such as closed logs and form fields."

const LONG_RUNBOOK = [
  "# Long runbook",
  ...Array.from(
    { length: 90 },
    (_, i) => `Paragraph ${i + 1}${[5, 45, 85].includes(i + 1) ? " has a needle" : ""}.`,
  ),
  "```\n" + "x".repeat(400) + " needle\n```",
].join("\n\n")

const NEEDLE_ROWS = 60
const ROWS_RUNBOOK = [
  "# Long rows",
  ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}.`),
  Array(NEEDLE_ROWS).fill("needle").join(" "),
  ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 41}.`),
].join("\n\n")

const CHAPTERS_RUNBOOK = `# Chapters

The introduction has a needle.

<Chapter title="Needle one">

The first chapter's needle.

</Chapter>

<Chapter title="Needle two">

The second chapter's needle.

</Chapter>
`

const LOG_RUNBOOK = `# Log search

<Command id="print_lines" title="Print lines" command="seq -f 'line %g' 1 200 | sed 's/0$/0 needle/'" />
`
const LOG_NEEDLES = 20

const PLACES_RUNBOOK = [
  "# Places",
  "[Top link](#places)",
  ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}.`),
  "1. Say that you are rolling back.\n2. The page goes back to the nightly estimate.\n3. Scale to zero.",
  "```bash\nscale --replicas 0\n```",
  "See [first link](#places), then the middle words, then [guide link](https://example.com/guide) and [last link](#places).",
  ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 41}.`),
].join("\n\n")

const CODE_RUNBOOK = [
  "# Code",
  `\`\`\`text\n${Array.from({ length: 20 }, (_, i) => `line ${i + 1}.`).join("\n")}\n\`\`\``,
  ...Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}.`),
].join("\n\n")

const SAY_RUNBOOK = `# Held keys

<Command id="say" title="Say" command="echo ran" />
`

const FILES_RUNBOOK = `# Files

[Runbook link](#files)

<TemplateInline id="config" title="Config" outputPath="config.txt" generateFile={true}>

\`\`\`text
port 8080
\`\`\`

</TemplateInline>
`

type FindItem = "find" | "find-next" | "find-previous"

test.describe("Find in page", () => {
  let page: Page
  let app: ElectronApplication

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
    app = launched.app
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible({
      timeout: 60_000,
    })
    return launched
  }

  const command = (id: FindItem) =>
    runInMain(
      app,
      ({ Menu }, itemId) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById(itemId)
        if (!item) throw new Error(`no menu item ${itemId}`)
        item.click()
      },
      id,
    )

  /** The menu item only sends the page a window command, so keys typed before the page has run it miss the input. */
  async function openFind() {
    await command("find")
    await expect(page.getByRole("textbox", { name: "Find in runbook" })).toBeFocused()
  }

  const highlightSize = (name: string) =>
    page.evaluate(
      (highlightName) => (CSS.highlights.get(highlightName) as Set<Range> | undefined)?.size ?? 0,
      name,
    )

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

    const input = page.getByRole("textbox", { name: "Find in runbook" })
    const status = page.getByRole("search").locator(".find-status")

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

    await page.getByRole("button", { name: "Next match" }).click()
    await expect(status).toHaveText("3 of 3")
    await expect(input).toBeFocused()

    await page.keyboard.press("Escape")
    await expect(page.getByRole("search")).toBeHidden()
    expect(await highlightSize("runbooks-find-match")).toBe(0)
    expect(await highlightSize("runbooks-find-active")).toBe(0)

    // Off macOS the menu leaves these keys to the page (`registerAccelerator: false`); on macOS Cmd's go first.
    await page.keyboard.press("ControlOrMeta+f")
    await expect(input).toBeFocused()
    await expect(status).toHaveText("3 of 3")
    await page.keyboard.press("ControlOrMeta+g")
    await expect(status).toHaveText("1 of 3")
    await expect(input).toBeFocused()
  })

  test("reopens with the last query and reports no results", async ({ launch }, testInfo) => {
    await launchOn(launch, testInfo, RUNBOOK, "Find in page")
    await openFind()
    const input = page.getByRole("textbox", { name: "Find in runbook" })
    await page.keyboard.type("needle")
    await expect(input).toHaveValue("needle")
    await expect(page.getByRole("search").locator(".find-status")).toHaveText("1 of 3")
    await page.keyboard.press("Escape")

    await openFind()
    await expect(input, "the last query, on reopening").toHaveValue("needle")
    await expect(page.getByRole("search").locator(".find-status")).toHaveText("1 of 3")

    await page.keyboard.type("haystack")
    await expect(input).toHaveValue("haystack")
    await expect(page.getByRole("search").locator(".find-status")).toHaveText(NOT_FOUND)

    await input.fill("cloned repositories")
    await expect(page.getByRole("search").locator(".find-status")).toHaveText(NOT_FOUND)
  })

  test("starts at the first match in view and scrolls each match into view", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, LONG_RUNBOOK, "Long runbook", "long")
    await page
      .getByText("Paragraph 40.", { exact: true })
      .evaluate((p) => p.scrollIntoView({ block: "start" }))

    await openFind()
    await page.keyboard.type("needle")
    const status = page.getByRole("search").locator(".find-status")
    await expect(status).toHaveText("2 of 4")
    await expect.poll(currentMatchInView).toBe(true)

    for (const current of [3, 4, 1]) {
      await page.keyboard.press("Enter")
      await expect(status).toHaveText(`${current} of 4`)
      await expect.poll(currentMatchInView, { message: `match ${current} in view` }).toBe(true)
    }
  })

  for (const [layout, width] of [
    ["wide", WIDE_WINDOW.width],
    ["narrow", 1024],
  ] as const) {
    test(`keeps each match in view, below Find's row (${layout} layout)`, async ({
      launch,
    }, testInfo) => {
      await launchOn(launch, testInfo, ROWS_RUNBOOK, "Long rows", "rows")
      await resizeMainWindow(app, width, 800)
      await openFind()
      await page.getByText(/^needle needle/).evaluate((p) => p.scrollIntoView({ block: "start" }))
      await page.keyboard.type("needle")
      const status = page.getByRole("search").locator(".find-status")
      await expect(status).toHaveText(`1 of ${NEEDLE_ROWS}`)
      await expect.poll(currentMatchInView).toBe(true)

      for (let current = 2; current <= 30; current++) {
        await page.keyboard.press("Enter")
        await expect(status).toHaveText(`${current} of ${NEEDLE_ROWS}`)
        await expect.poll(currentMatchInView).toBe(true)
      }
    })
  }

  test("searches maximized logs with Find…, where Escape closes the search first", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, LOG_RUNBOOK, "Log search", "logs")
    await trust(page)
    const block = page.locator("#runbook-block-print_lines")
    await block.getByRole("button", { name: "Run", exact: true }).click()
    await expect(block.locator(".block-status")).toHaveText("Done", { timeout: 30_000 })

    await block.getByRole("button", { name: "Maximize logs" }).click()
    const dialog = page.getByRole("dialog")
    await expect(dialog.getByRole("region", { name: "Log output" })).toBeFocused()

    await command("find")
    const input = dialog.getByRole("textbox", { name: "Find in logs" })
    await expect(input).toBeFocused()
    await expect(page.getByRole("textbox", { name: "Find in runbook" })).toHaveCount(0)

    await page.keyboard.type("needle")
    const status = dialog.getByRole("search").getByRole("status")
    await expect(status).toHaveText(new RegExp(`^\\d+ of ${LOG_NEEDLES}$`))
    const start = Number((await status.textContent())!.split(" ")[0])
    expect(start).toBeGreaterThan(LOG_NEEDLES / 2)
    await expect.poll(currentLogMatchInView).toBe(true)

    await command("find-previous")
    await expect(status).toHaveText(`${start - 1} of ${LOG_NEEDLES}`)
    for (let i = 0; i < start - 2; i++) await page.keyboard.press("Shift+Enter")
    await expect(status).toHaveText(`1 of ${LOG_NEEDLES}`)
    await expect.poll(currentLogMatchInView).toBe(true)
    await command("find-previous")
    await expect(status).toHaveText(`${LOG_NEEDLES} of ${LOG_NEEDLES}`)
    await expect.poll(currentLogMatchInView).toBe(true)

    await page.keyboard.press("Escape")
    await expect(dialog.getByRole("search")).toBeHidden()
    await expect(dialog).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
  })

  test("stays the page's Find where closing it left the focus, in a log too, until the log is clicked", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, LOG_RUNBOOK, "Log search", "logs")
    await trust(page)
    const block = page.locator("#runbook-block-print_lines")
    await block.getByRole("button", { name: "Run", exact: true }).click()
    await expect(block.locator(".block-status")).toHaveText("Done", { timeout: 30_000 })
    const log = block.getByRole("region", { name: "Log output" })
    const input = page.getByRole("textbox", { name: "Find in runbook" })
    const logInput = page.getByRole("textbox", { name: "Find in logs" })

    const searchesThePage = async (press: () => Promise<unknown>) => {
      await press()
      await expect(input).toBeFocused()
      await expect(input).toHaveValue("line 190 needle")
      await expect(logInput).toHaveCount(0)
      await page.keyboard.press("Escape")
      await expect(log).toBeFocused()
    }

    await openFind()
    await page.keyboard.type("line 190 needle")
    await expect(page.getByRole("search").locator(".find-status")).toHaveText("1 of 1")
    await page.keyboard.press("Escape")
    await expect(log).toBeFocused()

    await searchesThePage(() => page.keyboard.press("ControlOrMeta+f"))
    await searchesThePage(() => command("find-next"))
    await searchesThePage(() => command("find-previous"))
    await searchesThePage(() => command("find"))

    await log.click()
    await page.keyboard.press("ControlOrMeta+f")
    await expect(logInput).toBeFocused()
    await expect(input).toHaveCount(0)

    await page.keyboard.press("Escape")
    await page.getByRole("heading", { name: "Log search", exact: true }).click()
    await openFind()
    await page.keyboard.press("Escape")
    await expect(log).toBeFocused()
    await log.click()
    await command("find")
    await expect(logInput).toBeFocused()
    await expect(input).toHaveCount(0)
  })

  const findStatus = () => page.getByRole("search").locator(".find-status")

  async function closeOn(text: string, count: string) {
    await page.keyboard.press("ControlOrMeta+f")
    const input = page.getByRole("textbox", { name: "Find in runbook" })
    await expect(input).toBeFocused()
    await input.fill(text)
    await expect(findStatus()).toHaveText(count)
    await page.keyboard.press("Escape")
    await expect(page.getByRole("search")).toHaveCount(0)
  }

  const scrolledTo = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("*")].map((element) => element.scrollTop).filter(Boolean),
    )

  for (const [how, close] of [
    ["Escape", () => page.keyboard.press("Escape")],
    ["its close button", () => page.getByRole("button", { name: "Close find bar" }).click()],
  ] as const) {
    test(`closing with ${how} puts the focus on the match, ringed and in place, and Tab goes on from there`, async ({
      launch,
    }, testInfo) => {
      await launchOn(launch, testInfo, PLACES_RUNBOOK, "Places", "places")
      const item = page.getByRole("listitem").filter({ hasText: "nightly estimate" })

      for (const [key, next] of [
        ["Tab", page.getByRole("button", { name: "Copy code" })],
        ["Shift+Tab", page.getByRole("link", { name: "Top link" })],
      ] as const) {
        await page.keyboard.press("ControlOrMeta+f")
        await expect(page.getByRole("textbox", { name: "Find in runbook" })).toBeFocused()
        await page.getByRole("textbox", { name: "Find in runbook" }).fill("nightly estimate")
        await expect(findStatus()).toHaveText("1 of 1")
        await expect.poll(currentMatchInView).toBe(true)
        expect(Math.max(...(await scrolledTo()))).toBeGreaterThan(0)
        const before = (await item.boundingBox())!.y

        await close()

        await expect(item).toBeFocused()
        expect((await item.boundingBox())!.y).toBeCloseTo(before, 0)
        expect(await item.evaluate((element) => element.matches(":focus-visible"))).toBe(true)
        await expect(item).not.toHaveCSS("outline-style", "none")

        await page.keyboard.press(key)
        await expect(next).toBeFocused()
        await expect(item).not.toHaveAttribute("tabindex")
      }
    })
  }

  test("closing on a match in a code block half out of view doesn't scroll to its start", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, CODE_RUNBOOK, "Code", "code")
    const code = page.locator(".runbook-body pre")
    await page.getByRole("main").evaluate((main) => {
      const block = main.querySelector(".runbook-body pre")!.getBoundingClientRect()
      // Find's row takes the top of what is in view, so the last line is left below it.
      main.scrollTop += block.bottom - main.getBoundingClientRect().top - 120
    })
    // The page hears of a scroll at its next frame, and a person can't open Find before that.
    await nextFrame()
    const before = await scrolledTo()
    expect(Math.max(...before)).toBeGreaterThan(0)
    await closeOn("line 20.", "1 of 1")
    await expect(code).toBeFocused()
    expect(await scrolledTo()).toEqual(before)
  })

  test("Tab and Shift+Tab go to the controls on each side of a match inside a paragraph", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, PLACES_RUNBOOK, "Places", "places")
    await closeOn("middle words", "1 of 1")
    await page.keyboard.press("Tab")
    await expect(page.getByRole("link", { name: "guide link" })).toBeFocused()

    await closeOn("middle words", "1 of 1")
    await page.keyboard.press("Shift+Tab")
    await expect(page.getByRole("link", { name: "first link" })).toBeFocused()
  })

  test("a match's text has the focus again after a dialog opened over it, and Tab goes on after the match", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, PLACES_RUNBOOK, "Places", "places")
    await closeOn("middle words", "1 of 1")
    const paragraph = page.locator(".runbook-body p[tabindex]")
    await expect(paragraph).toBeFocused()
    await page.keyboard.press("ControlOrMeta+k")
    const palette = page.getByRole("dialog", { name: "Command Palette" })
    await expect(palette.getByRole("combobox")).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(palette).toHaveCount(0)
    await expect(paragraph).toBeFocused()
    await page.keyboard.press("Tab")
    await expect(page.getByRole("link", { name: "guide link" })).toBeFocused()
    await expect(page.locator(".runbook-body p[tabindex]")).toHaveCount(0)
  })

  test("closing on a match in a link focuses the link, which Enter follows", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, PLACES_RUNBOOK, "Places", "places")
    await runInMain(
      app,
      ({ shell }) => {
        const opened: string[] = []
        Object.assign(globalThis, { opened })
        shell.openExternal = async (url) => void opened.push(url)
      },
      undefined,
    )
    const opened = () =>
      readFromMain(app, () => [...(Reflect.get(globalThis, "opened") as string[])], undefined)

    await closeOn("guide", "1 of 1")
    await expect(page.getByRole("link", { name: "guide link" })).toBeFocused()
    expect(await opened()).toEqual([])
    await page.keyboard.press("Enter")
    await expect.poll(opened).toEqual(["https://example.com/guide"])
  })

  test("closing with no match, or an empty field, gives the focus back to the button that had it", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, PLACES_RUNBOOK, "Places", "places")
    const copy = page.getByRole("button", { name: "Copy code" })
    await copy.focus()
    await closeOn("zzz", NOT_FOUND)
    await expect(copy).toBeFocused()
    await closeOn("", "")
    await expect(copy).toBeFocused()
  })

  for (const [key, name] of [
    ["Enter", "Enter on its button"],
    [" ", "Space on its button"],
    ["Escape", "Escape"],
  ] as const) {
    test(`a held ${name} closes Find and presses nothing, and a new press does`, async ({
      launch,
    }, testInfo) => {
      await launchOn(launch, testInfo, SAY_RUNBOOK, "Held keys", "held")
      await trust(page)
      const block = page.locator("#runbook-block-say")
      const run = block.getByRole("button", { name: "Run", exact: true })
      const log = block.getByRole("region", { name: "Log output" })
      await openFind()
      await page.keyboard.type("Run")
      await expect(findStatus()).toHaveText("1 of 1")
      if (key !== "Escape") {
        const close = page.getByRole("button", { name: "Close find bar" })
        for (let i = 0; i < 3; i++) await page.keyboard.press("Tab")
        await expect(close).toBeFocused()
      }
      await page.evaluate(() => {
        document.addEventListener(
          "keydown",
          (event) => {
            if (event.repeat) document.body.dataset.repeated = event.key
          },
          true,
        )
      })

      for (let i = 0; i < 3; i++) await page.keyboard.down(key)
      // Space presses a button on its release, so the bar is still there.
      if (key !== " ") await expect(run).toBeFocused()
      await page.keyboard.up(key)
      await expect(page.getByRole("search")).toHaveCount(0)
      await expect(run).toBeFocused()
      // A run that had started would have drawn its log by now.
      await page.waitForTimeout(1_000)
      await expect(log).toHaveCount(0)
      if (key !== " ") await expect(page.locator("body")).not.toHaveAttribute("data-repeated")

      await page.keyboard.press(key === " " ? " " : "Enter")
      await expect(block.locator(".block-status")).toHaveText("Done", { timeout: 30_000 })
      await expect(log).toContainText("ran")
    })
  }

  test("waits behind the command palette, and has the focus again at the same match when it closes", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, RUNBOOK, "Find in page")
    await openFind()
    const input = page.getByRole("textbox", { name: "Find in runbook" })
    await input.fill("needle")
    await page.keyboard.press("Enter")
    await expect(findStatus()).toHaveText("2 of 3")

    const palette = page.getByRole("dialog", { name: "Command Palette" })
    await page.keyboard.press("ControlOrMeta+k")
    await expect(palette.getByRole("combobox")).toBeFocused()
    await expect(page.locator(".find-bar")).toBeVisible()
    expect(await highlightSize("runbooks-find-active")).toBe(1)

    await page.keyboard.press("Escape")
    await expect(palette).toHaveCount(0)
    await expect(input).toBeFocused()
    await expect(input).toHaveValue("needle")
    await expect(findStatus()).toHaveText("2 of 3")
  })

  test("leaves the focus to a dialog that opens over a match", async ({ launch }, testInfo) => {
    await launchOn(launch, testInfo, RUNBOOK, "Find in page")
    await openFind()
    await page.keyboard.type("needle")
    await expect(findStatus()).toHaveText("1 of 3")

    await clickMenuItem(app, ["File", "Open from URL…"])
    const url = page.getByRole("dialog", { name: "Open from URL" }).getByRole("textbox")
    await expect(url).toBeFocused()
    await page.keyboard.type("github.com/org/repo")
    await expect(url).toHaveValue("github.com/org/repo")
    await expect(url).toBeFocused()
    await expect(page.locator(".runbook-body p[tabindex]")).toHaveCount(0)
  })

  test("closing on a match in Files focuses the file's text", async ({ launch }, testInfo) => {
    await launchOn(launch, testInfo, FILES_RUNBOOK, "Files", "files")
    await trust(page)
    await page.getByRole("button", { name: "Generate", exact: true }).click()
    const file = page.getByTestId("code-file-config.txt").locator("pre")
    await expect(file).toContainText("port 8080")
    await openFind()
    await page.keyboard.type("port 8080")
    await expect(findStatus()).toHaveText("1 of 2")
    await page.keyboard.press("Enter")
    await expect(findStatus()).toHaveText("2 of 2 · Files")
    await page.keyboard.press("Escape")
    await expect(file).toBeFocused()
    await page.keyboard.press("Shift+Tab")
    await expect(
      page
        .getByTestId("code-file-config.txt")
        .getByRole("button", { name: "Mark as reviewed: config.txt" }),
    ).toBeFocused()
    await expect(file).not.toHaveAttribute("tabindex")
  })

  const currentLogMatchInView = () =>
    page.evaluate(() => {
      const active = CSS.highlights.get("runbooks-log-active") as Set<Range> | undefined
      const body = document.querySelector('[role="dialog"] [aria-label="Log output"]')
      const range = [...(active ?? [])].find((r) => body?.contains(r.startContainer))
      if (!body || !range) return false
      const rect = range.getBoundingClientRect()
      const box = body.getBoundingClientRect()
      return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1
    })

  test("searches every chapter, its title and the text outside them, not the window's own words", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, CHAPTERS_RUNBOOK, "Chapters", "chapters")
    const bar = page.getByRole("navigation", { name: "Chapters", exact: true })
    await expect(bar).toContainText("Chapter 1 of 2 · Needle one")
    await openFind()
    const input = page.getByRole("textbox", { name: "Find in runbook" })
    const status = page.getByRole("search").locator(".find-status")

    await page.keyboard.type("needle")
    await expect(status).toHaveText("1 of 5")
    await input.fill("runbooks")
    await expect(status).toHaveText(NOT_FOUND)

    await input.fill("second chapter")
    await expect(status).toHaveText("1 of 1 · Needle two")
    await expect(bar).toContainText("Chapter 2 of 2 · Needle two")
    await input.fill("first chapter")
    await expect(status).toHaveText("1 of 1 · Needle one")
    await expect(bar).toContainText("Chapter 1 of 2 · Needle one")
  })

  const row = () => page.getByRole("search")
  const yOf = async (target: Locator) => (await target.boundingBox())!.y

  const nextFrame = () =>
    page.evaluate(
      () =>
        new Promise<void>((done) => {
          requestAnimationFrame(() => requestAnimationFrame(() => done()))
        }),
    )

  const scrollBy = async (by: number) => {
    await page.getByRole("main").evaluate((main, delta) => {
      main.scrollTop += delta
    }, by)
    await nextFrame()
  }

  for (const [width, height] of [
    [1440, 900],
    [1280, 900],
    [1024, 600],
  ] as const) {
    test(`the row moves no text as it comes and goes, but at the very top, at ${width}x${height}`, async ({
      launch,
    }, testInfo) => {
      await launchOn(launch, testInfo, LONG_RUNBOOK, "Long runbook", "long")
      await sizeWindow(app, page, width, height)

      const title = page.getByRole("heading", { name: "Long runbook" })
      const atTop = await yOf(title)
      await openFind()
      const tall = (await row().boundingBox())!.height
      expect(tall).toBeGreaterThan(40)
      expect(await yOf(title)).toBeGreaterThan(atTop + tall)
      await page.keyboard.press("Escape")
      await expect(row()).toHaveCount(0)
      expect(await yOf(title)).toBeCloseTo(atTop, 0)

      for (const by of [700, 100_000]) {
        await scrollBy(by)
        const line = page.getByText("Paragraph 88.", { exact: true })
        const near = by === 700 ? page.getByText("Paragraph 30.", { exact: true }) : line
        const before = await yOf(near)
        await openFind()
        await nextFrame()
        expect(await yOf(near), "as the row comes").toBeCloseTo(before, 0)
        await page.keyboard.press("Escape")
        await expect(row()).toHaveCount(0)
        await nextFrame()
        expect(await yOf(near), "as the row goes").toBeCloseTo(before, 0)
      }

      await openFind()
      await nextFrame()
      await scrollBy(100_000)
      const last = page.getByText("Paragraph 88.", { exact: true })
      const before = await yOf(last)
      await page.keyboard.press("Escape")
      await expect(row()).toHaveCount(0)
      await nextFrame()
      expect(await yOf(last), "as the row goes at the page's end").toBeCloseTo(before, 0)
    })
  }

  test("the row stands above Files where Files covers the runbook", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, LONG_RUNBOOK, "Long runbook", "long")
    await sizeWindow(app, page, 1024, 600)
    await scrollBy(700)
    const line = page.getByText("Paragraph 30.", { exact: true })
    const before = await yOf(line)
    await page.locator(".header-files").click()
    await openFind()
    const files = page.getByRole("complementary", { name: "Files" })
    await expect(files).toBeVisible()
    await expect(page.getByRole("main")).toBeHidden()
    const bar = (await row().boundingBox())!
    expect(bar.y + bar.height).toBeLessThanOrEqual(await yOf(files))
    expect((await files.boundingBox())!.height).toBeGreaterThan(300)

    await page.getByRole("button", { name: "Back to runbook" }).click()
    await expect(line).toBeVisible()
    await nextFrame()
    expect(await yOf(line)).toBeCloseTo(before, 0)
  })

  async function expectWholeRow(counted: string) {
    const bar = (await row().boundingBox())!
    const input = page.getByRole("textbox", { name: "Find in runbook" })
    expect((await input.boundingBox())!.width).toBeGreaterThanOrEqual(95.5)
    for (const name of ["Previous match", "Next match", "Close find bar"]) {
      const button = (await page.getByRole("button", { name }).boundingBox())!
      expect(button.width, name).toBeCloseTo(32, 0)
      expect(button.x + button.width, name).toBeLessThanOrEqual(bar.x + bar.width)
    }
    await expect(findStatus()).toHaveText(counted)
    expect(await findStatus().evaluate((s) => s.scrollWidth <= s.clientWidth)).toBe(true)
  }

  /** The row is above the page, and the chapter bar, stuck or not, is below it. */
  async function expectNothingCovered() {
    const bar = (await row().boundingBox())!
    for (const under of [
      page.getByRole("main"),
      page.getByRole("navigation", { name: "Chapters", exact: true }),
    ])
      expect(await yOf(under)).toBeGreaterThanOrEqual(bar.y + bar.height - 0.5)
  }

  test("the row is as wide as the runbook and keeps its parts whole, beside Files and at 200%", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, CHAPTERS_RUNBOOK, "Chapters", "chapters")
    const article = page.getByRole("article")
    const sameEdges = async () => {
      const [bar, runbook] = [(await row().boundingBox())!, (await article.boundingBox())!]
      expect(bar.x).toBeCloseTo(runbook.x, 0)
      expect(bar.width).toBeCloseTo(runbook.width, 0)
    }
    await openFind()
    await page.keyboard.type("needle")
    await sameEdges()
    await expectWholeRow("1 of 5")
    await expectNothingCovered()
    const second = page.locator(".find-none-more")
    await page.getByRole("textbox", { name: "Find in runbook" }).fill("zzz")
    expect((await second.boundingBox())!.width).toBeGreaterThan(100)
    await expectWholeRow(NOT_FOUND)
    await page.getByRole("textbox", { name: "Find in runbook" }).fill("needle")

    await page.locator(".header-files").click()
    await page.getByRole("separator", { name: "Resize the runbook" }).press("Home")
    await sameEdges()
    await expectWholeRow("1 of 5")
    await page.getByRole("textbox", { name: "Find in runbook" }).fill("zzz")
    expect((await second.boundingBox())!.width, "a narrow row's second sentence").toBeLessThan(2)
    await expectWholeRow(NOT_FOUND)
    await page.getByRole("textbox", { name: "Find in runbook" }).fill("needle")

    await sizeWindow(app, page, 1024, 600)
    await zoomTo200(app, page)
    await sameEdges()
    await expectWholeRow("1 of 5")
    await page.getByRole("main").evaluate((main) => {
      main.scrollTop = main.scrollHeight
    })
    await nextFrame()
    await expectNothingCovered()
    await page.getByRole("textbox", { name: "Find in runbook" }).fill("zzz")
    await expectWholeRow(NOT_FOUND)
  })

  test("is closed by another session, and opens again there with the same words, selected", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, RUNBOOK, "Find in page")
    const session = page.getByTestId("session-name")
    await expect(session).toHaveText(/^[a-z]+-[a-z]+$/)
    const first = await session.innerText()
    await clickMenuItem(app, ["File", "Start New Session"])
    await expect(session).not.toHaveText(first)
    await openFind()
    await page.keyboard.type("needle")
    await expect(findStatus()).toHaveText("1 of 3")

    await clickMenuItem(app, ["File", "Switch Session…"])
    const dialog = page.getByRole("dialog", { name: "Sessions" })
    await dialog.getByRole("button", { name: new RegExp(`^${first}`) }).click()
    await expect(session).toHaveText(first)
    await expect(row()).toHaveCount(0)

    await openFind()
    const input = page.getByRole("textbox", { name: "Find in runbook" })
    await expect(input).toHaveValue("needle")
    expect(
      await input.evaluate((i: HTMLInputElement) => [i.selectionStart, i.selectionEnd]),
    ).toEqual([0, 6])
  })

  test("opens while a runbook that is opening isn't drawn yet, with the words looked for before", async ({
    launch,
  }, testInfo) => {
    await launchOn(launch, testInfo, RUNBOOK, "Find in page")
    await openFind()
    await page.keyboard.type("needle")
    await expect(findStatus()).toHaveText("1 of 3")

    await page.evaluate((mac) => {
      const seen = new MutationObserver(() => {
        if (document.querySelector(".runbook-column[data-opening]") === null) return
        seen.disconnect()
        document.body.dataset["asked"] = ""
        const keys = { key: "f", code: "KeyF", metaKey: mac, ctrlKey: !mac }
        setTimeout(() => window.dispatchEvent(new KeyboardEvent("keydown", keys)))
      })
      seen.observe(document.body, { childList: true, subtree: true })
    }, process.platform === "darwin")
    await clickMenuItem(app, ["File", "Start New Session"])

    await expect(page.locator("body[data-asked]")).toHaveCount(1)
    await expect(page.getByRole("textbox", { name: "Find in runbook" })).toBeFocused()
    await expect(findStatus()).toHaveText("1 of 3")
  })
})
