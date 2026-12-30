import fs from "node:fs"
import path from "node:path"
import type { Locator, Page, TestInfo } from "@playwright/test"
import { expect, type Launched, type LaunchOptions, sizeWindow, test, trust } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const MOD = process.platform === "darwin" ? "Meta" : "Control"

const chapter = (attributes: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter ${attributes}>`, ...parts, "</Chapter>"].join("\n\n")

const command = (id: string, title: string, script = "true") =>
  `<Command id="${id}" title="${title}" command="${script}" />`

const lines = (count: number) =>
  Array.from({ length: count }, (_, at) => `Line ${at + 1}.`).join("\n\n")

const CASES = [
  "# Cases for links",
  "Links inside a runbook, with the odd cases. See [What each should do](#what-each-should-do).",
  chapter(
    'id="links" title="The links"',
    "## What each should do",
    [
      "- A heading in this chapter: [Check it](#check-it).",
      "- A heading in another chapter: [Rollback plan](#rollback-plan).",
      "- A step, by its id: [the change](#open-change). The same id with an underscore: [the change](#open_change).",
      "- A chapter, by its id: [Going back](#third). A chapter without an id, by its title: [Hand over](#hand-over).",
      '- The second "Check it", in chapter 2: [link](#check-it-1).',
      "- The third, in a part that is hidden: [Check it](#check-it-2).",
      "- The fourth, in chapter 3: [link](#check-it-3).",
      "- A heading and a step with the same name. The heading: [Deploy](#deploy). The step: [Deploy](#runbook-block-deploy).",
      "- A step, by the app's own id: [the change](#runbook-block-open-change).",
      "- A heading inside a step that isn't done: [What to do next](#what-to-do-next).",
      "- A heading in a closed part: [link](#in-a-closed-part).",
      "- A heading in a note: [link](#in-a-note).",
      "- A step that can't run: [link](#broken). A heading inside it: [link](#inside-a-broken-step).",
      "- A step in a part that is hidden: [the right step](#right-step).",
      "- Nothing: [Rollback plan](#rollbck-plan).",
      "- The top: [link](#top), [link](#).",
      "- Capitals and spaces: [link](#Rollback-Plan), [link](<#Rollback plan>).",
      "- Punctuation: [link](#whats-new--why).",
      "- Other alphabets: [link](#überprüfung), [link](#部署), [link](#%E9%83%A8%E7%BD%B2).",
      "- An emoji at the start: [link](#-go).",
      '- As HTML: <a href="#rollback-plan">link</a>. As a reference: [link][plan].',
      "- A footnote[^1].",
    ].join("\n"),
    "[plan]: #rollback-plan",
    "[^1]: The footnote. It has [a link](#rollback-plan) too.",
    "## Check it",
    '<Check id="first_check" title="The first check" command="true" />',
    '<Admonition type="note" title="A link in a note" closable>',
    "Go to the [Rollback plan](#rollback-plan).",
    "### In a note",
    "Text.",
    "</Admonition>",
  ),
  chapter(
    'id="second" title="The change"',
    "## Check it",
    [
      '<Inputs id="pick">',
      "```yaml",
      "variables:",
      "  - name: Side",
      '    description: "See the [Rollback plan](#rollback-plan) first.[^1]\\n\\n[^1]: The field\'s own footnote."',
      "    type: enum",
      "    options: [left, right]",
      "    default: left",
      "```",
      "</Inputs>",
    ].join("\n"),
    `<Command id="choose" title="Choose a side" inputsId="pick" outputs={["SIDE"]} env={{ SIDE: "{{ .inputs.Side }}" }} command='echo "SIDE=$SIDE" >> "$RUNBOOK_OUTPUT"' />`,
    '<ShowWhen output="choose.SIDE" equals="right" whenUnknown="hide">',
    "## Check it",
    command("right-step", "The right step"),
    "</ShowWhen>",
    command("open-change", "Open the change"),
    "## Deploy",
    "Text between the heading and the step.",
    command("deploy", "Deploy"),
    '<Check id="broken" title="Cannot run" path="scripts/nothing-here.sh">',
    "### Inside a broken step",
    "Text.",
    "</Check>",
  ),
  chapter(
    'id="third" title="Going back"',
    "## Check it",
    lines(20),
    "## What's new & why?",
    "Text.",
    "## Überprüfung",
    "Text.",
    "## 部署",
    "Text.",
    "## 🚀 Go",
    "Text.",
    "<details>\n<summary>More</summary>",
    "## In a closed part",
    "Text.",
    "</details>",
    "## Rollback plan",
    lines(20),
    '<Finish id="end" title="Finish it">',
    "## What to do next",
    "Text.",
    "</Finish>",
    "Back to [the introduction](#cases-for-links), or to [this chapter's start](#third).",
    lines(20),
  ),
  chapter('title="Hand over"', "Only text in this one, and no `id`."),
].join("\n\n")

const LAUNCH = [
  "# Launch",
  chapter('title="Plan"', lines(8), command("plan", "Plan it")),
  chapter(
    'title="Release"',
    lines(20),
    "## Rollback plan",
    "```bash\necho roll back\n```",
    lines(40),
  ),
  chapter('title="Watch"', "Keep the [rollback plan](#rollback-plan) open.", lines(3)),
].join("\n\n")

const ONE = [
  "# One chapter",
  "Go to [the work](#work).",
  lines(10),
  chapter('id="work" title="The work"', lines(60)),
].join("\n\n")

async function opened(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  testInfo: TestInfo,
  content: string,
  { trusted = true } = {},
) {
  const folder = testInfo.outputPath("links")
  fs.mkdirSync(folder, { recursive: true })
  const file = path.join(folder, "runbook.mdx")
  fs.writeFileSync(file, content)
  const launched = await launch({ args: [folder] })
  await expect(launched.page.locator("article.runbook")).toBeVisible()
  if (trusted) await trust(launched.page)
  return launched
}

const line = (page: Page, text: string) =>
  page.locator(".runbook-body li").filter({ hasText: text }).first()

const link = (page: Page, text: string) => line(page, text).getByRole("link").first()

const bar = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })

const position = (page: Page) => bar(page).locator(".page-position")

async function toFirstChapter(page: Page) {
  const previous = bar(page).getByRole("button", { name: /^Previous chapter/ })
  while (await previous.isEnabled()) await previous.click()
  await expect(position(page)).toContainText("Chapter 1 of")
}

/** What has the focus: a heading by its text and its turn among those, a block by its id. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement
    if (element === null || element === document.body) return "body"
    if (/^H[1-6]$/.test(element.tagName)) {
      const same = [
        ...document.querySelectorAll(".runbook-body :is(h1, h2, h3, h4, h5, h6)"),
      ].filter((each) => each.textContent === element.textContent)
      return `${element.textContent} #${same.indexOf(element)}`
    }
    if (element.matches("section")) return element.id
    return element.getAttribute("aria-label") ?? element.className
  })

/** How far below the bar, or below the page's top where there is none, the focused element is. */
const below = (page: Page) =>
  page.evaluate(() => {
    const top = (
      document.querySelector(".page-bar")?.getBoundingClientRect() ?? {
        bottom: document.querySelector(".app-main")!.getBoundingClientRect().top,
      }
    ).bottom
    return Math.round(document.activeElement!.getBoundingClientRect().top - top)
  })

/** The page hears of a scroll a frame after it, and a press sent sooner would come first. */
const nextFrame = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
      }),
  )

async function focusOn(target: Locator) {
  await target.focus()
  await nextFrame(target.page())
}

test.describe("links inside a runbook", () => {
  test("go by keyboard and by mouse to a heading in another chapter, before trust", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await opened(launch, testInfo, LAUNCH, { trusted: false })
    await sizeWindow(app, page, 1240, 900)
    const next = bar(page).getByRole("button", { name: /^Next chapter/ })
    await next.click()
    await next.click()
    const rollback = page.getByRole("link", { name: "rollback plan", exact: true })
    await focusOn(rollback)
    await page.keyboard.press("Enter")
    const heading = page.getByRole("heading", { name: "Rollback plan", exact: true })
    await expect(position(page)).toContainText("Chapter 2 of 3")
    await expect(heading).toBeFocused()
    await expect.poll(() => below(page)).toBe(8)
    expect(await heading.evaluate((each) => each.matches(":focus-visible"))).toBe(true)
    // By role and name, as a screen reader gets the link, the heading and then the place.
    await expect(page.getByRole("status").filter({ hasText: /step/ })).toHaveText(
      "After step 1 of 1",
    )
    await page.keyboard.press("Tab")
    await expect(page.getByRole("button", { name: "Copy code" })).toBeFocused()

    await page.keyboard.press(`${MOD}+b`)
    await expect(
      page.getByRole("navigation", { name: "Contents", exact: true }).locator("[data-key]:focus"),
    ).toHaveText("Rollback plan")
    await page.keyboard.press("Escape")

    await sizeWindow(app, page, 1024, 600)
    await next.click()
    await rollback.click()
    await expect(heading).toBeFocused()
    await expect.poll(() => below(page)).toBe(8)
    expect(await heading.evaluate((each) => each.matches(":focus-visible"))).toBe(false)
  })

  test("follow the parts as they show and hide", async ({ launch }, testInfo) => {
    const { page } = await opened(launch, testInfo, CASES)
    const next = bar(page).getByRole("button", { name: /^Next chapter/ })
    const choose = async (side: string) => {
      await toFirstChapter(page)
      await next.click()
      const form = page.locator("#runbook-block-pick")
      await form.getByRole("combobox").selectOption(side)
      await form.getByRole("button", seenAs("Submit")).click()
    }
    const run = async () => {
      const button = page
        .locator("#runbook-block-choose")
        .getByRole("button", { name: /^(Run|Re-run)/, includeHidden: true })
      await expect(button).toBeEnabled()
      await button.evaluate((each: HTMLElement) => each.click())
    }

    await choose("right")
    await run()
    await toFirstChapter(page)
    await expect(link(page, "A step in a part")).toHaveText("the right step")
    await link(page, "A step in a part").click()
    await expect.poll(() => focused(page)).toBe("runbook-block-right_step")
    await toFirstChapter(page)
    await link(page, "The third").click()
    await expect.poll(() => focused(page)).toBe("Check it #2")

    await choose("left")
    await toFirstChapter(page)
    await focusOn(link(page, "The third"))
    await run()
    await expect(line(page, "The third")).toContainText("(not shown right now)")
    await page.keyboard.press("Tab")
    await expect(link(page, "The fourth")).toBeFocused()
  })

  test("goes to the start of a runbook's one chapter", async ({ launch }, testInfo) => {
    const { app, page } = await opened(launch, testInfo, ONE, { trusted: false })
    await sizeWindow(app, page, 1280, 900)
    await page.getByRole("link", { name: "the work" }).click()
    await expect(page.locator("#runbook-block-work")).toBeFocused()
    await expect.poll(() => below(page)).toBe(8)
  })
})
