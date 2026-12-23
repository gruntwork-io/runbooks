import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  type Launched,
  pointAt,
  sizeWindow,
  test,
  trust,
  zoomTo200,
} from "./fixtures.ts"

const MOD = process.platform === "darwin" ? "Meta" : "Control"

const lines = (count: number) =>
  Array.from({ length: count }, (_, at) => `Line ${at + 1}.`).join("\n\n")

const command = (id: string, title: string, script = "true") =>
  `<Command id="${id}" title="${title}" command="${script}" />`

const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

const LONG =
  "A step with a title that goes on for much longer than anyone would want it to, and then more"

const PLANNED = [
  "# Launch it",
  "## Before you start",
  "Read this.",
  chapter("Plan", "## Tools", lines(8), command("tools", "Tools on this machine")),
  chapter("Build", lines(20), command("build", "Build it"), lines(20)),
  chapter(
    "Release",
    lines(12),
    "## Rollback plan",
    "```bash\necho roll back\n```",
    lines(30),
    "## Change record",
    lines(30),
    "<details>\n<summary>More</summary>",
    "## A heading in a closed part",
    "Text.",
    "</details>",
    lines(30),
  ),
  chapter(
    "Watch",
    '<Admonition type="note" title="A note" closable>',
    "### A heading in a note",
    "Text.",
    "</Admonition>",
    command("long", LONG),
    "## Same words",
    command("same", "Same words"),
  ),
].join("\n\n")

/** The run that chooses a side ends once `go`, with the side after it, is there. */
const changing = (go: string) =>
  [
    "# Changing",
    '<Inputs id="pick">\n```yaml\nvariables:\n  - name: Side\n    type: enum\n    options: [left, right]\n    default: left\n```\n</Inputs>',
    `<Command id="choose" title="Choose a side" inputsId="pick" outputs={["SIDE"]} env={{ SIDE: "{{ .inputs.Side }}" }} command='until [ -e "${go}-$SIDE" ]; do sleep 0.1; done; echo "SIDE=$SIDE" >> "$RUNBOOK_OUTPUT"' />`,
    '<ShowWhen output="choose.SIDE" equals="left" whenUnknown="hide">',
    "## Only on the left",
    command("left_step", "A step on the left"),
    "</ShowWhen>",
    '<ShowWhen output="choose.SIDE" notEquals="right">',
    command("unless_right", "A step that can go away"),
    "</ShowWhen>",
    command("last", "The last step"),
  ].join("\n\n")

const LONGER = [
  PLANNED,
  chapter(
    "Later",
    ...Array.from({ length: 16 }, (_, at) => command(`later_${at}`, `Later step ${at + 1}`)),
  ),
].join("\n\n")

const STATES = [
  "# States",
  command("ok", "Ends well"),
  '<Check id="warns" title="Ends with a warning" command="exit 2" />',
  command("fails", "Fails", "exit 1"),
  `<Command id="slow" title="Runs for a minute" command="sleep 60" outputs={["never"]} />`,
  `<Command id="waits" title="Waits for the slow one" env={{ X: "{{ .outputs.slow.never }}" }} command='echo "$X"' />`,
  '<Command id="broken" title="Cannot run" path="scripts/nothing-here.sh" />',
].join("\n\n")

async function opened(
  launch: (options: {
    args: ReadonlyArray<string>
    settings?: Record<string, unknown>
  }) => Promise<Launched>,
  testInfo: TestInfo,
  content: string,
  { trusted = true, broken = false, settings = {} } = {},
) {
  const folder = testInfo.outputPath("contents")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), content)
  const launched = await launch({ args: [folder], settings })
  if (broken) await expect(launched.page.locator("article.runbook")).toBeVisible()
  else await expectCleanRunbook(launched.page)
  if (trusted) await trust(launched.page)
  // At the window's own width these runbooks would have the contents panel.
  await sizeWindow(launched.app, launched.page, 1240, 900)
  return launched
}

const menuOf = (page: Page) => page.getByRole("menu", { name: "Contents" })
const rows = (page: Page) => menuOf(page).getByRole("menuitem")
const row = (page: Page, name: string | RegExp) =>
  menuOf(page).getByRole("menuitem", { name, exact: typeof name === "string" })
const focusedRow = (page: Page) => menuOf(page).locator('[role="menuitem"]:focus')
const bar = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const count = (page: Page) =>
  page.getByRole("banner").getByRole("button", { name: /steps? done.*contents$/ })
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true })

const shortcut = (page: Page) => page.keyboard.press(`${MOD}+b`)

const closed = (page: Page) => expect(page.getByRole("menu")).toHaveCount(0)

const belowBar = (page: Page, name: string) =>
  heading(page, name).evaluate((element) => {
    const bottom = element.ownerDocument.querySelector(".page-bar")!.getBoundingClientRect().bottom
    return Math.round(element.getBoundingClientRect().top - bottom)
  })

/** Scrolls as a reader does, until the heading is near the top of the page. */
async function scrollNear(page: Page, name: string) {
  const top = () =>
    heading(page, name).evaluate(
      (element) =>
        element.getBoundingClientRect().top -
        element.closest(".app-main")!.getBoundingClientRect().top,
    )
  await page.locator(".app-main").hover()
  await page.mouse.wheel(0, (await top()) - 100)
  await expect.poll(async () => Math.abs((await top()) - 100)).toBeLessThan(10)
}

async function held(page: Page, key: string) {
  for (let repeat = 0; repeat < 8; repeat++) await page.keyboard.down(key)
}

test.describe("Contents", () => {
  test("lists the runbook in its order before trust, and goes to a typed heading, to below the chapter bar", async ({
    launch,
  }, testInfo) => {
    const { page } = await opened(launch, testInfo, PLANNED, { trusted: false })
    await count(page).click()
    await expect(rows(page)).toHaveText([
      /^Before you start$/,
      /Plan\s*0\/1$/,
      /^Tools$/,
      /^Tools on this machine$/,
      /Build\s*0\/1$/,
      /^Build it$/,
      /Release\s*$/,
      /^Rollback plan$/,
      /^Change record$/,
      /^A heading in a closed part$/,
      /Watch\s*0\/2$/,
      /^A heading in a note$/,
      /^A step with a title/,
      /^Same words$/,
    ])
    for (const each of await rows(page).all()) await expect(each).toBeInViewport({ ratio: 1 })
    await expect(menuOf(page).getByText("Next", { exact: true })).toHaveCount(0)
    await expect(row(page, "Tools on this machine, waiting")).toHaveAttribute(
      "aria-description",
      "Waits until you trust this runbook",
    )
    const title = row(page, `${LONG}, waiting`).locator(".contents-title")
    expect(await title.evaluate((each) => each.getBoundingClientRect().height)).toBeCloseTo(36, 1)
    expect((await menuOf(page).boundingBox())?.width).toBeCloseTo(340, 0)
    await page.keyboard.press("Escape")
    await closed(page)
    await expect(count(page)).toBeFocused()

    await shortcut(page)
    await expect(focusedRow(page)).toHaveCount(1)
    await page.keyboard.type("roll")
    await expect(focusedRow(page)).toHaveText("Rollback plan")
    await page.keyboard.press("Enter")
    await closed(page)
    await expect(heading(page, "Rollback plan")).toBeFocused()
    await expect.poll(() => belowBar(page, "Rollback plan")).toBe(8)
    expect(
      await heading(page, "Rollback plan").evaluate((each) => [
        each.matches(":focus-visible"),
        getComputedStyle(each).outlineStyle,
      ]),
    ).toEqual([true, "solid"])

    await page.keyboard.press("Tab")
    const next = page.locator(":focus")
    await expect(next).toHaveRole("button")
    await shortcut(page)
    await expect(focusedRow(page)).toHaveText("Rollback plan")
    await expect(focusedRow(page)).toHaveAttribute("aria-current", "location")
    await expect(row(page, /^Chapter 3: Release/)).toHaveAttribute("aria-current", "page")
    await shortcut(page)
    await closed(page)
    await expect(next).toHaveRole("button")
    await expect(next).toHaveAccessibleName(/copy/i)
  })

  test("opens on the row the reader is at, in the middle of the list, after a scroll and after Next step", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await opened(launch, testInfo, LONGER)
    await sizeWindow(app, page, 1024, 600)

    await bar(page).getByRole("button", { name: "Next chapter: Build" }).click()
    await bar(page).getByRole("button", { name: "Next chapter: Release" }).click()
    await scrollNear(page, "Change record")
    await shortcut(page)
    await expect(focusedRow(page)).toHaveText("Change record")
    await expect
      .poll(() =>
        focusedRow(page).evaluate((each) => {
          const menu = each.closest('[role="menu"]')!
          const box = each.getBoundingClientRect()
          const around = menu.getBoundingClientRect()
          const scrolls = menu.scrollHeight > menu.clientHeight
          const off = box.top + box.height / 2 - (around.top + around.height / 2)
          return [scrolls, Math.abs(off) <= box.height, around.bottom <= innerHeight - 8]
        }),
      )
      .toEqual([true, true, true])
    await shortcut(page)
    await closed(page)

    await page.keyboard.press(`${MOD}+j`)
    await expect(page.locator("#runbook-block-tools")).toBeFocused()
    await shortcut(page)
    await expect(focusedRow(page)).toHaveAccessibleName(
      "Tools on this machine, not done, next step",
    )
    await expect(focusedRow(page).getByText("Next", { exact: true })).toBeVisible()
    await page.keyboard.press("Escape")
    await closed(page)

    // The Files panel covers the runbook at this width.
    await page.locator(".header-files").click()
    await expect(page.locator(".runbook")).toBeHidden()
    await shortcut(page)
    await row(page, "Change record").click()
    await closed(page)
    await expect(heading(page, "Change record")).toBeFocused()
    await expect.poll(() => belowBar(page, "Change record")).toBe(8)

    await shortcut(page)
    await row(page, "A heading in a closed part").click()
    await expect(heading(page, "A heading in a closed part")).toBeFocused()

    await shortcut(page)
    await row(page, /^Chapter 4: Watch/).click()
    await page.getByRole("button", { name: "Close" }).click()
    await expect(heading(page, "A heading in a note")).toHaveCount(0)
    await scrollNear(page, "Same words")
    await shortcut(page)
    await row(page, "A heading in a note").click()
    await closed(page)
    await expect(page.locator(".runbook-page:not([hidden])")).toBeFocused()
  })

  test("opens on the step whose text Find went to, after another one was gone to", async ({
    launch,
  }, testInfo) => {
    const { page } = await opened(
      launch,
      testInfo,
      chapter(
        "Build",
        command("first", "First step"),
        command("second", "Second step", "echo needle"),
        command("third", "Third step"),
        lines(60),
      ),
    )
    await page.keyboard.press(`${MOD}+j`)
    await expect(page.locator("#runbook-block-first")).toBeFocused()
    await shortcut(page)
    await expect(focusedRow(page)).toHaveAccessibleName(/^First step/)
    await page.keyboard.press("Escape")
    await closed(page)

    await page.keyboard.press(`${MOD}+f`)
    await page.keyboard.type("needle")
    await expect(page.getByRole("search")).toContainText("1 of 1")
    await page.keyboard.press("Escape")
    await expect(page.getByRole("search")).toHaveCount(0)
    await shortcut(page)
    await expect(focusedRow(page)).toHaveAccessibleName(/^Second step/)
  })

  test("shows how each step stands, and why one waits", async ({ launch }, testInfo) => {
    const { page } = await opened(launch, testInfo, STATES, { broken: true })
    const run = async (id: string, button = "Run") => {
      const block = page.locator(`#runbook-block-${id}`)
      await block.getByRole("button", { name: button, exact: true }).click()
    }
    await run("ok")
    await run("warns", "Check")
    await run("fails")
    await run("slow")
    await count(page).click()
    await expect(row(page, "Ends well, done")).toBeVisible()
    await expect(row(page, "Ends with a warning, done, with warnings")).toBeVisible()
    await expect(row(page, /^Fails, failed/)).toBeVisible()
    await expect(row(page, "Runs for a minute, running")).toBeVisible()
    await expect(row(page, "Cannot run, can't run")).toBeVisible()
    const waits = row(page, "Waits for the slow one, waiting")
    await waits.hover()
    await expect(waits).toHaveAttribute("title", "Waits for Runs for a minute")
    await page.keyboard.press("Escape")
    await closed(page)

    await page.locator("#runbook-block-slow").getByRole("button", { name: "Stop" }).click()
    await shortcut(page)
    await expect(row(page, "Runs for a minute, cancelled")).toBeVisible()
  })

  test("keeps up while it is open, and keeps the focus on its row or the one above", async ({
    launch,
  }, testInfo) => {
    const go = testInfo.outputPath("go")
    const { page } = await opened(launch, testInfo, changing(go))
    await page.getByRole("button", { name: "Submit" }).click()
    const choose = page.locator("#runbook-block-choose").getByRole("button", { name: /^Run/ })

    await choose.click()
    await shortcut(page)
    await pointAt(row(page, "The last step, not done"))
    await expect(focusedRow(page)).toHaveText(/^The last step/)
    fs.writeFileSync(`${go}-left`, "")
    await expect(row(page, "Only on the left")).toBeVisible()
    await expect(row(page, "Choose a side, done")).toBeVisible()
    await expect(focusedRow(page)).toHaveText(/^The last step/)
    await page.keyboard.press("Escape")
    await closed(page)

    await closed(page)
    await page.getByRole("combobox", { name: "Side" }).selectOption("right")
    await page.getByRole("button", { name: /^(Submit|Resubmit|Update)/ }).click()
    await choose.click()
    await shortcut(page)
    await expect(focusedRow(page)).toHaveCount(1)
    await page.keyboard.press("End")
    await expect(focusedRow(page)).toHaveText(/^The last step/)
    await page.keyboard.press("ArrowUp")
    await expect(focusedRow(page)).toHaveText("A step that can go away")
    fs.writeFileSync(`${go}-right`, "")
    await expect(row(page, /^A step that can go away/)).toHaveCount(0)
    await expect(focusedRow(page)).toHaveCount(1)
    await page.keyboard.press("ArrowDown")
    await expect(focusedRow(page)).toHaveText(/^The last step/)
  })

  test("doesn't choose with the key that opened it, however long it is held", async ({
    launch,
  }, testInfo) => {
    const { page } = await opened(launch, testInfo, PLANNED)
    const button = bar(page).getByRole("button", { name: "Contents" })
    for (const key of ["Enter", "Space"]) {
      await button.focus()
      await page.keyboard.down(key)
      await expect(focusedRow(page)).toHaveCount(1)
      await held(page, key)
      await page.keyboard.up(key)
      await expect(menuOf(page)).toBeVisible()
      await expect(bar(page)).toContainText("Chapter 1 of 4")
      await page.keyboard.press("Escape")
      await closed(page)
      await closed(page)
      await expect(button).toBeFocused()
    }
    await page.keyboard.down(MOD)
    await page.keyboard.down("b")
    await expect(focusedRow(page)).toHaveCount(1)
    await held(page, "b")
    await page.keyboard.up("b")
    await page.keyboard.up(MOD)
    await expect(menuOf(page)).toBeVisible()
  })

  test("stands in the header without steps, opens under the Menu and from the palette, and stays in a zoomed window", async ({
    launch,
  }, testInfo) => {
    const read = ["# Read it", "## One", lines(40), "## Two", lines(40)].join("\n\n")
    const { app, page } = await opened(launch, testInfo, read, { trusted: false })
    await sizeWindow(app, page, 1024, 600)
    const button = page.getByRole("banner").getByRole("button", { name: "Contents" })
    await button.click()
    await expect(rows(page)).toHaveText(["One", "Two"])
    await page.keyboard.press("Escape")
    await closed(page)

    await page.keyboard.press(`${MOD}+k`)
    await page.getByRole("dialog").getByRole("combobox").fill("show contents")
    await page.keyboard.press("Enter")
    await expect(focusedRow(page)).toHaveCount(1)
    await page.keyboard.press("Escape")
    await closed(page)

    await button.evaluate((each) => (each.style.display = "none"))
    await shortcut(page)
    const menu = page.getByRole("banner").getByRole("button", { name: "Menu" })
    const under = async () => {
      const list = (await menuOf(page).boundingBox())!
      const above = (await menu.boundingBox())!
      return [
        list.y >= above.y + above.height,
        Math.abs(list.x + list.width - (above.x + above.width)) < 24,
      ]
    }
    await expect.poll(under).toEqual([true, true])
    await page.keyboard.press("Escape")
    await closed(page)
    await expect(menu).toBeFocused()

    await zoomTo200(app, page)
    await page.locator(".header-contents").evaluate((each) => (each.style.display = ""))
    await expect(button).toBeVisible()
    await expect(page.locator(".header-contents-word")).toBeHidden()
    await shortcut(page)
    await expect
      .poll(() =>
        menuOf(page).evaluate((each) => {
          const box = each.getBoundingClientRect()
          return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight - 8
        }),
      )
      .toBe(true)
  })

  test("lists what hides and waits for nothing in instruction mode", async ({
    launch,
  }, testInfo) => {
    const { page } = await opened(launch, testInfo, changing(testInfo.outputPath("go")), {
      trusted: false,
      settings: { instructionMode: true },
    })
    await shortcut(page)
    await expect(row(page, "Only on the left")).toBeVisible()
    await expect(row(page, /, waiting/)).toHaveCount(0)
  })
})
