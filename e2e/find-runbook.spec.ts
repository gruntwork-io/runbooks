import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { resizeMainWindow, runInMain } from "./main-process.ts"
import {
  expect,
  type Launched,
  type LaunchOptions,
  sizeWindow,
  test,
  trust,
  zoomTo200,
} from "./fixtures.ts"

const lines = (about: string, count: number) =>
  Array.from({ length: count }, (_, at) => `Line ${at + 1} about ${about}.`).join("\n\n")

const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

const LAUNCH = [
  "# Launch a service",
  "Steps to put the service in production.",
  chapter(
    "Before you start",
    lines("the laptop", 40),
    '<Command id="ticks" title="Ticks" command="for i in $(seq 10); do echo tick $i; sleep 1; done" />',
    lines("access", 10),
  ),
  chapter(
    "Build",
    "The staging build.",
    "<details><summary>More</summary>\n\nIn a closed part: the spare key.\n\n</details>",
    lines("building", 20),
  ),
  chapter("Test", "A kettle of tests.", lines("testing", 30), "Then staging again."),
  chapter(
    "Prepare for production",
    lines("preparing", 30),
    "## Rollback plan",
    "Review the plan. Roll back with the old image, or roll forward. The rollout stops here.",
    lines("the plan", 30),
  ),
  chapter("Launch in production", lines("launching", 30), "Note: do not roll twice."),
  chapter("Hand over", "Tell the next owner.", lines("the owner", 30)),
].join("\n\n")

const LONG_TITLE =
  "Prepare every production account and region for the needle before anyone is allowed to launch anything at all"

const TITLED = [
  "# Titles",
  chapter(LONG_TITLE, "One needle.", lines("waiting", 30)),
  chapter("Two", "Words."),
].join("\n\n")

test.describe("Find over the whole runbook", () => {
  let page: Page
  let app: ElectronApplication

  async function open(
    launch: (options?: LaunchOptions) => Promise<Launched>,
    testInfo: TestInfo,
    markdown = LAUNCH,
    heading = "Launch a service",
  ) {
    const folder = testInfo.outputPath("runbook")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, "runbook.mdx"), markdown)
    const launched = await launch({ args: [folder] })
    page = launched.page
    app = launched.app
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible({
      timeout: 60_000,
    })
  }

  const field = () => page.getByRole("textbox", { name: "Find in runbook" })
  const count = () => page.getByRole("search").locator(".find-status")
  const chapters = () => page.getByRole("navigation", { name: "Chapters", exact: true })
  const onChapter = (title: string) =>
    expect(chapters().locator(".page-position-name")).toHaveText(title)

  async function find(text?: string) {
    await page.keyboard.press("ControlOrMeta+f")
    await expect(field()).toBeFocused()
    if (text !== undefined) await page.keyboard.type(text)
  }

  async function goToChapter(title: string) {
    const button = chapters().getByRole("button", { name: "Contents" })
    const listed = page.locator('.contents-panel [data-kind="chapter"]')
    await expect(button.or(listed).first()).toBeVisible()
    if (await button.isVisible()) {
      await button.click()
      await page.getByRole("menuitem").filter({ hasText: title }).click()
    } else await listed.filter({ hasText: title }).click()
    await expect(page.getByRole("menu")).toHaveCount(0)
    await onChapter(title)
  }

  const scrollBy = (by: number) =>
    page.getByRole("main").evaluate(async (main, delta) => {
      main.scrollTop += delta
      await new Promise((done) => {
        requestAnimationFrame(() => requestAnimationFrame(done))
      })
    }, by)

  const yOf = async (text: string) => (await page.getByText(text, { exact: true }).boundingBox())!.y

  /** The text of the match Find is at, and whether it is on screen below the chapter bar. */
  const current = () =>
    page.evaluate(() => {
      const range = [...((CSS.highlights.get("runbooks-find-active") as Highlight) ?? [])][0] as
        | Range
        | undefined
      if (range === undefined) return undefined
      const box = range.getBoundingClientRect()
      const bar = document.querySelector(".page-bar")?.getBoundingClientRect()
      const main = document.querySelector(".app-main")!.getBoundingClientRect()
      const inBar = range.startContainer.parentElement!.closest(".page-bar") !== null
      return {
        in: range.startContainer.textContent!,
        shown:
          box.height > 0 &&
          (inBar || box.top >= Math.max(main.top, bar?.bottom ?? 0) - 1) &&
          box.bottom <= main.bottom + 1,
      }
    })

  const expectAt = (text: string) =>
    expect.poll(current).toEqual({ in: expect.stringContaining(text), shown: true })

  test("opened over the palette, takes what is typed, and leaves a form's field as it was", async ({
    launch,
  }, testInfo) => {
    const FORM = `# Fill it in

<Inputs id="where">
\`\`\`yaml
variables:
  - name: Region
    type: string
\`\`\`
</Inputs>`
    await open(launch, testInfo, FORM, "Fill it in")
    await trust(page)
    const region = page.locator("#runbook-block-where").getByRole("textbox", { name: "Region" })
    await region.click()
    await page.keyboard.type("staging")

    await page.keyboard.press("ControlOrMeta+k")
    const palette = page.getByRole("dialog", { name: "Command Palette" })
    await expect(palette.getByRole("combobox")).toBeFocused()
    await find()
    await expect(palette).toHaveCount(0)
    await page.keyboard.type("nowhere")
    await expect(field()).toHaveValue("nowhere")
    await expect(region).toHaveValue("staging")

    await page.keyboard.press("Escape")
    await expect(region).toBeFocused()
    await page.keyboard.type("!")
    await expect(region).toHaveValue("staging!")
  })

  test("counts from where the person is through every chapter, and Enter goes on, back and round", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await find("roll")
    await expect(count()).toHaveText("1 of 5 · Prepare for production")
    await onChapter("Prepare for production")
    await expectAt("Rollback plan")
    await expect(field()).toBeFocused()

    for (const at of [2, 3, 4]) {
      await page.keyboard.press("Enter")
      await expect(count()).toHaveText(`${at} of 5 · Prepare for production`)
      await expectAt("Review the plan")
    }
    await page.keyboard.press("Enter")
    await expect(count()).toHaveText("5 of 5 · Launch in production")
    await onChapter("Launch in production")
    await expectAt("do not roll twice")

    await page.keyboard.press("Enter")
    await expect(count()).toHaveText("1 of 5 · Prepare for production")
    await expectAt("Rollback plan")
    await page.keyboard.press("Shift+Enter")
    await expect(count()).toHaveText("5 of 5 · Launch in production")
    await expectAt("do not roll twice")

    await page.keyboard.press("Escape")
    const note = page.getByText("Note: do not roll twice.")
    await expect(note).toBeFocused()
    const before = (await note.boundingBox())!.y
    await find()
    await expect(count()).toHaveText("5 of 5 · Launch in production")
    expect((await note.boundingBox())!.y).toBeCloseTo(before, 0)
    await page.keyboard.press("Enter")
    await expect(count()).toHaveText("1 of 5 · Prepare for production")
    await expectAt("Rollback plan")
  })

  test("goes to the match in the count, not past it, on an Enter pressed at once", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await find("roll")
    await page.keyboard.press("Enter")
    await expect(count()).toHaveText("1 of 5 · Prepare for production")
    await expectAt("Rollback plan")
  })

  test("goes back to the chapter and the line the person was at when nothing matches", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await scrollBy(600)
    const line = "Line 25 about the laptop."
    const before = await yOf(line)
    await find()
    expect(await yOf(line)).toBeCloseTo(before, 0)
    await page.keyboard.type("rev", { delay: 500 })
    await onChapter("Prepare for production")
    await expectAt("Review the plan")
    await page.keyboard.type("e")
    await expect(count()).toContainText("Not found in this runbook")
    await onChapter("Before you start")
    expect(await yOf(line)).toBeCloseTo(before, 0)
    await expect(field()).toBeFocused()

    await field().fill("review")
    await onChapter("Prepare for production")
    await field().fill("")
    await onChapter("Before you start")
    expect(await yOf(line)).toBeCloseTo(before, 0)
  })

  test("brings a reload of the window back to the chapter Find went to, with Find closed and empty", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await find("line 25 about the plan")
    await expectAt("Line 25 about the plan")
    await page.reload()
    await onChapter("Prepare for production")
    await expect(page.getByRole("search")).toHaveCount(0)
    await find()
    await expect(field()).toHaveValue("")
  })

  test("counts a chapter's title once, goes to the chapter's start and paints the title in the bar", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await find("hand over")
    await expect(count()).toHaveText("1 of 1 · Hand over")
    await onChapter("Hand over")
    await expectAt("Hand over")
    expect(
      await page.evaluate(() =>
        [...(CSS.highlights.get("runbooks-find-active") as Highlight)].map(
          (range) => (range as Range).startContainer.parentElement!.closest(".page-bar") !== null,
        ),
      ),
    ).toEqual([true])
    const start = async () =>
      (await page.locator(".runbook-page:not([hidden])").boundingBox())!.y -
      (await chapters().boundingBox())!.y
    const atStart = await start()

    await scrollBy(500)
    await page.keyboard.press("Enter")
    await expect.poll(start).toBeCloseTo(atStart, 0)
    await page.keyboard.press("Escape")
    await expect(page.locator(".runbook-page:not([hidden])")).toBeFocused()
  })

  test("opens a closed part of the runbook's text to go to a match in it, and not before", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await goToChapter("Test")
    await find("kettle")
    await expect(count()).toHaveText("1 of 1 · Test")
    await field().fill("spare key")
    await expect(count()).toHaveText("1 of 1 · Build")
    await expect(page.locator("details")).not.toHaveAttribute("open")
    await onChapter("Build")
    await expectAt("spare key")
    await expect(page.locator("details")).toHaveAttribute("open")
  })

  test("leaves the page where it is as the person goes to another chapter, and Find Next goes on from there", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await find("staging")
    await expect(count()).toHaveText("1 of 2 · Build")
    await onChapter("Build")
    await page.keyboard.press("Escape")
    await goToChapter("Before you start")
    await find()
    await onChapter("Before you start")
    await chapters().getByRole("button", { name: "Next chapter: Build" }).click()
    await chapters().getByRole("button", { name: "Next chapter: Test" }).click()
    await expect(count()).toHaveText("2 of 2 · Test")
    const line = "Line 1 about testing."
    const before = await yOf(line)
    await page.waitForTimeout(600)
    expect(await yOf(line)).toBeCloseTo(before, 0)
    await page.keyboard.press("ControlOrMeta+g")
    await expectAt("staging again")
  })

  for (const [width, height] of [
    [1440, 900],
    [1280, 900],
    [1024, 600],
  ] as const) {
    test(`opens with its last words and closes without moving the text, at ${width}x${height}`, async ({
      launch,
    }, testInfo) => {
      await open(launch, testInfo)
      await sizeWindow(app, page, width, height)
      await find("roll")
      await expectAt("Rollback plan")
      await page.keyboard.press("Escape")
      await goToChapter("Before you start")
      await scrollBy(600)
      const line = "Line 25 about the laptop."
      const before = await yOf(line)
      await find()
      await expect(count()).toHaveText("1 of 5 · Prepare for production")
      await page.waitForTimeout(600)
      expect(await yOf(line)).toBeCloseTo(before, 0)
      await page.keyboard.press("Escape")
      await expect(page.getByRole("search")).toHaveCount(0)
      expect(await yOf(line)).toBeCloseTo(before, 0)
      await onChapter("Before you start")
    })
  }

  test("brings the runbook back from under Files for a match, and Files back when nothing matches", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await sizeWindow(app, page, 1024, 600)
    await scrollBy(600)
    const line = "Line 25 about the laptop."
    const before = await yOf(line)
    await page.locator(".header-files").click()
    const files = page.getByRole("complementary", { name: "Files" })
    await find()
    const row = (await page.getByRole("search").boundingBox())!
    expect(row.y + row.height).toBeLessThanOrEqual((await files.boundingBox())!.y)

    await page.keyboard.type("roll")
    await expect(files).toBeHidden()
    await onChapter("Prepare for production")
    await expectAt("Rollback plan")

    await page.keyboard.type("z")
    await expect(count()).toContainText("Not found in this runbook")
    await expect(files).toBeVisible()
    await expect(page.getByRole("main")).toBeHidden()
    await page.getByRole("button", { name: "Back to runbook" }).click()
    await onChapter("Before you start")
    expect(await yOf(line)).toBeCloseTo(before, 0)
  })

  test("counts a step's question once, as its words for a screen reader aren't searched", async ({
    launch,
  }) => {
    const testdata = fs.realpathSync(
      path.join(import.meta.dirname, "..", "blocks", "git-clone", "testdata", "existing-folder"),
    )
    ;({ app, page } = await launch({ args: [testdata] }))
    await trust(page)
    for (const [id, run] of [
      ["origin", "Run"],
      ["clone", "Clone"],
      ["again", "Clone"],
    ] as const) {
      const block = page.locator(`#runbook-block-${id}`)
      await block.getByRole("button", { name: run, exact: true }).click()
      if (id !== "again") await expect(block).toHaveAttribute("data-status", "Done")
    }
    await expect(page.getByRole("region", { name: "Local path already exists" })).toBeVisible()
    await find("will be lost")
    await expect(count()).toHaveText("1 of 1")
  })

  test("stays put while a step prints, and an Enter held on the palette's last row only opens it", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await trust(page)
    const ticks = page.locator("#runbook-block-ticks")
    await ticks.getByRole("button", { name: "Run", exact: true }).click()
    await expect(ticks.getByRole("region", { name: "Log output" })).toContainText("tick 1")
    await goToChapter("Test")
    await find("kettle")
    await expect(count()).toHaveText("1 of 1 · Test")
    const before = await yOf("A kettle of tests.")
    await page.waitForTimeout(3_000)
    expect(await yOf("A kettle of tests.")).toBeCloseTo(before, 0)
    await expect(count()).toHaveText("1 of 1 · Test")
    await page.keyboard.press("Escape")

    await page.keyboard.press("ControlOrMeta+k")
    const palette = page.getByRole("dialog", { name: "Command Palette" })
    await palette.getByRole("combobox").fill("roll")
    await page.keyboard.press("End")
    await expect(palette.getByRole("option", { selected: true })).toHaveText(/Find "roll"/)
    for (let i = 0; i < 4; i++) await page.keyboard.down("Enter")
    await expect(field()).toBeFocused()
    await expect(count()).toHaveText("1 of 5 · Prepare for production")
    await expectAt("Rollback plan")
    await page.keyboard.up("Enter")
    await page.keyboard.press("Enter")
    await expect(count()).toHaveText("2 of 5 · Prepare for production")

    for (let i = 0; i < 3; i++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await expect(count()).toHaveText("5 of 5 · Launch in production")
  })

  test("is off on the start screen: no keys, nothing in the Menu or the palette, nothing from Edit", async ({
    launch,
  }) => {
    ;({ app, page } = await launch())
    await expect(page.getByRole("button", { name: "Menu" })).toBeVisible()
    await page.keyboard.press("ControlOrMeta+f")
    await page.keyboard.press("ControlOrMeta+g")
    for (const id of ["find", "find-next", "find-previous"])
      await runInMain(
        app,
        ({ Menu }, itemId) => Menu.getApplicationMenu()?.getMenuItemById(itemId)?.click(),
        id,
      )
    await page.getByRole("button", { name: "Menu" }).click()
    await expect(page.getByRole("menuitem", { name: /Find in Runbook/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    )
    await page.keyboard.press("Escape")
    await page.keyboard.press("ControlOrMeta+k")
    const palette = page.getByRole("dialog", { name: "Command Palette" })
    await palette.getByRole("combobox").fill("find")
    await expect(palette.getByRole("option", { name: /Find/ })).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(palette).toHaveCount(0)
    await expect(page.getByRole("search")).toHaveCount(0)
  })

  test("keeps the numbers and buttons whole and cuts a long title, at Files' widest and at 200%", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo, TITLED, "Titles")
    const whole = async () => {
      await expect(count()).toHaveText(`1 of 2 · ${LONG_TITLE}`)
      const row = (await page.getByRole("search").boundingBox())!
      const where = count().locator(".find-where")
      expect(await where.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true)
      await expect(where).toHaveAttribute("title", LONG_TITLE)
      const numbers = count().locator(".find-count")
      expect(await numbers.evaluate((e) => (e as HTMLElement).offsetWidth)).toBeGreaterThan(20)
      for (const part of [
        numbers,
        ...["Previous match", "Next match", "Close find bar"].map((name) =>
          page.getByRole("button", { name }),
        ),
      ]) {
        const box = (await part.boundingBox())!
        expect(box.x + box.width).toBeLessThanOrEqual(row.x + row.width)
      }
      expect((await field().boundingBox())!.width).toBeGreaterThanOrEqual(95.5)
    }
    await resizeMainWindow(app, 1440, 900)
    await find("needle")
    await page.locator(".header-files").click()
    await page.getByRole("separator", { name: "Resize the runbook" }).press("Home")
    await whole()

    await sizeWindow(app, page, 1024, 600)
    await zoomTo200(app, page)
    await whole()
  })

  test("tells a screen reader the count and the chapter once for each change the person makes", async ({
    launch,
  }, testInfo) => {
    await open(launch, testInfo)
    await trust(page)
    await find()
    const region = page.getByRole("search").getByRole("status")
    await region.evaluate((element) => {
      const heard: string[] = []
      Object.assign(window, { heard })
      new MutationObserver(() => {
        if (element.textContent !== "") heard.push(element.textContent!)
      }).observe(element, { childList: true, characterData: true, subtree: true })
    })
    const heard = () => page.evaluate(() => Reflect.get(window, "heard") as string[])
    const session = await page.context().newCDPSession(page)
    /** What the accessibility tree holds in each live region that has words. */
    const live = async () => {
      const { nodes } = await session.send("Accessibility.getFullAXTree")
      const byId = new Map(nodes.map((node) => [node.nodeId, node]))
      const textOf = (id: string): string => {
        const node = byId.get(id)!
        if (node.role?.value === "StaticText") return String(node.name?.value)
        return (node.childIds ?? []).map(textOf).join("")
      }
      return nodes
        .filter((node) => node.role?.value === "status")
        .map((node) => textOf(node.nodeId))
        .filter((words) => words !== "")
    }

    await page.keyboard.type("roll", { delay: 80 })
    await expect.poll(heard).toEqual(["1 of 5, Prepare for production"])
    expect(await live()).toContain("1 of 5, Prepare for production")
    expect((await live()).filter((words) => words.startsWith("1 of 5"))).toHaveLength(1)
    await page.keyboard.press("Enter")
    await expect
      .poll(heard)
      .toEqual(["1 of 5, Prepare for production", "2 of 5, Prepare for production"])

    await field().fill("tick")
    await goToChapter("Before you start")
    const ticks = page.locator("#runbook-block-ticks")
    await ticks.getByRole("button", { name: "Run", exact: true }).click()
    await expect(ticks.getByRole("region", { name: "Log output" })).toContainText("tick 2")
    const words = await heard()
    const counted = await count().innerText()
    await expect(ticks.getByRole("region", { name: "Log output" })).toContainText("tick 6")
    expect(await count().innerText()).not.toBe(counted)
    expect(await heard()).toEqual(words)
  })
})
