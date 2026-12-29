import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  type Launched,
  sizeWindow,
  test,
  trust,
  zoomTo200,
} from "./fixtures.ts"

const MOD = process.platform === "darwin" ? "Meta" : "Control"

const lines = (count: number) =>
  Array.from({ length: count }, (_, at) => `Line ${at + 1}.`).join("\n\n")

const command = (id: string, title: string) =>
  `<Command id="${id}" title="${title}" command="true" />`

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

const LONGER = [
  PLANNED,
  chapter(
    "Later",
    ...Array.from({ length: 16 }, (_, at) => command(`later_${at}`, `Later step ${at + 1}`)),
  ),
].join("\n\n")

async function opened(
  launch: (options: { args: ReadonlyArray<string> }) => Promise<Launched>,
  testInfo: TestInfo,
  content: string,
  { trusted = true } = {},
) {
  const folder = testInfo.outputPath("contents")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), content)
  const launched = await launch({ args: [folder] })
  await expectCleanRunbook(launched.page)
  if (trusted) await trust(launched.page)
  // No room for the panel beside the runbook, so it opens over it.
  await sizeWindow(launched.app, launched.page, 1240, 900)
  return launched
}

const listOf = (page: Page) => page.getByRole("navigation", { name: "Contents", exact: true })
const rows = (page: Page) => listOf(page).locator("[data-key]")
const row = (page: Page, name: string | RegExp) =>
  listOf(page).getByRole("button", { name, exact: typeof name === "string" })
const focusedRow = (page: Page) => listOf(page).locator("[data-key]:focus")
const bar = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const count = (page: Page) =>
  page.getByRole("banner").getByRole("button", { name: /steps? done.*contents$/ })
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true })

const shortcut = (page: Page) => page.keyboard.press(`${MOD}+b`)

const closed = (page: Page) => expect(listOf(page)).toHaveCount(0)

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

test.describe("Contents over the page", () => {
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
    await expect(listOf(page).getByText("Next", { exact: true })).toHaveCount(0)
    await expect(row(page, "Tools on this machine, waiting")).toHaveAttribute(
      "aria-description",
      "Waits until you trust this runbook",
    )
    const title = row(page, `${LONG}, waiting`).locator(".contents-title")
    expect(await title.evaluate((each) => each.getBoundingClientRect().height)).toBeCloseTo(36, 1)
    expect((await listOf(page).boundingBox())?.width).toBeCloseTo(256, 0)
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

  test("opens on the row the reader is at, in view, after a scroll and after Next step", async ({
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
          const list = each.closest(".contents-list")!
          const box = each.getBoundingClientRect()
          const around = list.getBoundingClientRect()
          const scrolls = list.scrollHeight > list.clientHeight
          const shown = box.top >= around.top && box.bottom <= around.bottom
          return [scrolls, shown]
        }),
      )
      .toEqual([true, true])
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

  test("stands in the header without steps, opens without its button and from the palette, and stays in a zoomed window", async ({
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
    const icon = page.getByRole("button", { name: "Show contents", exact: true })
    await expect(focusedRow(page)).toHaveCount(1)
    expect((await listOf(page).boundingBox())?.x).toBe(0)
    await page.keyboard.press("Escape")
    await closed(page)
    await expect(icon).toBeFocused()

    await zoomTo200(app, page)
    await page.locator(".header-contents").evaluate((each) => (each.style.display = ""))
    await expect(button).toBeVisible()
    await expect(page.locator(".header-contents-word")).toBeHidden()
    await shortcut(page)
    await expect
      .poll(() =>
        listOf(page).evaluate((each) => {
          const box = each.getBoundingClientRect()
          return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
        }),
      )
      .toBe(true)
  })
})
