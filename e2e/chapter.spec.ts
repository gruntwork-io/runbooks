import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page } from "@playwright/test"
import { resizeMainWindow, runInMain } from "./main-process.ts"
import {
  contentsPanel,
  clickMenuItem,
  expect,
  expectCleanRunbook,
  runbookHeading,
  test,
  trust,
  sizeWindow,
} from "./fixtures.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "chapter", "testdata", name))

const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

const run = async (page: Page, id: string, button = "Run") => {
  const block = frameOf(page, id)
  await block.getByRole("button", { name: button, exact: true }).click()
  await expect(block).toHaveAttribute("data-status", "Done")
  await expect(block).toHaveAttribute("data-outcome", "success")
}

const barOf = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })

const paneOf = (page: Page) => page.locator(".app-main")

const shownChapter = (page: Page) => page.locator(".runbook-page:not([hidden])")

const boxOf = async (target: Locator) => {
  const box = await target.boundingBox()
  if (box === null) throw new Error("the element has no box")
  return box
}

const belowBar = async (page: Page, target: Locator) => {
  const bar = await boxOf(barOf(page))
  return Math.round((await boxOf(target)).y - (bar.y + bar.height))
}

const scrolled = (page: Page) => paneOf(page).evaluate((pane) => Math.round(pane.scrollTop))

const scrollTo = (page: Page, top: number) =>
  paneOf(page).evaluate((pane, to) => {
    pane.scrollTop = to
  }, top)

const lines = (about: string, count: number) =>
  Array.from({ length: count }, (_, at) => `Line ${at + 1} about ${about}.`).join("\n\n")

const step = (id: string, command = `echo ${id}`) =>
  `<Command id="${id}" title="The ${id} step" command="${command}" />`

const chapterOf = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

const INTRODUCED = [
  "---\ntitle: Launch it\n---",
  "# Launch it",
  "The needle of odd cases is here.",
  lines("the introduction", 3),
  "- [ ] I have read the notes",
  "## Who to ask",
  lines("asking", 6),
  '<Check id="before" title="The check before" command="true" />',
  "Text after the check.",
  chapterOf("Plan", "Planning."),
  chapterOf("Build", lines("building", 30)),
  chapterOf(
    "Operate",
    lines("operating", 30),
    "<details>\n<summary>More</summary>",
    "A closed part.",
    "</details>",
  ),
].join("\n\n")

const FOUND = [
  "# Cases",
  "The odd cases are told here.",
  "<details>\n<summary>More</summary>",
  "A part that is shut.",
  "</details>",
  chapterOf("Links", "A heading in a closed part.", lines("links", 30)),
  chapterOf("Change", lines("changing", 30)),
  chapterOf(
    "Going back",
    lines("going back", 30),
    "<details>\n<summary>Last</summary>",
    "In a closed part.",
    "</details>",
  ),
].join("\n\n")

const introButton = (page: Page) => page.getByRole("button", { name: "Introduction", exact: true })

const introLine = (page: Page) => page.locator(".runbook-intro-line")

const onTo = (page: Page, to: string) =>
  barOf(page)
    .getByRole("button", { name: `Next chapter: ${to}` })
    .click()

const FORM = [
  '<Inputs id="who">',
  "```yaml",
  "variables:",
  ...Array.from({ length: 12 }, (_, at) => `  - name: field${at}\n    type: string`),
  "```",
  "</Inputs>",
].join("\n")

const PHASES = [
  "# A long runbook",
  "Start with [the sign-off](#runbook-block-signoff).",
  lines("the introduction", 5),
  chapterOf("Plan", lines("planning", 4), step("outline")),
  "Between the first two chapters.",
  chapterOf("Build", "## Notes", "The zeppelin is here.", lines("building", 30), step("compile")),
  chapterOf(
    "Operate",
    "See [the sign-off](#runbook-block-signoff) first.",
    lines("operating", 8),
    "## Rollback plan",
    lines("rolling back", 4),
    FORM,
    step("broken", "exit 1"),
    lines("watching", 12),
    step("signoff"),
    lines("after the sign-off", 20),
  ),
  chapterOf("Retire", "One line."),
  lines("what follows the chapters", 30),
].join("\n\n")

async function reload(app: ElectronApplication, page: Page) {
  const loaded = page.waitForEvent("domcontentloaded")
  await clickMenuItem(app, ["View", "Reload"])
  await loaded
}

function writtenIn(folder: string, ...parts: ReadonlyArray<string>): string {
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), parts.join("\n\n"))
  return folder
}

async function goToChapter(page: Page, title: string) {
  await (await contents(page)).filter({ hasText: title }).click()
  await expect(page.locator(".contents-panel[data-over]")).toHaveCount(0)
  await expect(barOf(page)).toContainText(title)
}

const goToFromPalette = async (page: Page, command: string, choice: string) => {
  const palette = page.getByRole("dialog")
  await page.keyboard.press("ControlOrMeta+k")
  await palette.getByRole("combobox").fill(command)
  await page.keyboard.press("Enter")
  await palette.getByRole("combobox").fill(choice)
  await page.keyboard.press("Enter")
  await expect(palette).toHaveCount(0)
}

/** Whether the focus is on something below the bar, or in it. */
const focusClearOfBar = (page: Page) =>
  page.evaluate(() => {
    const bar = document.querySelector(".page-bar")!
    const focused = document.activeElement!
    if (bar.contains(focused)) return "in the bar"
    const gap = focused.getBoundingClientRect().top - bar.getBoundingClientRect().bottom
    return gap >= -0.5 ? "below" : `behind: ${focused.outerHTML.slice(0, 120)}`
  })

/** The buttons of the bar that a click at their middle wouldn't reach. */
const unreachable = (page: Page) =>
  barOf(page).evaluate((bar) => {
    const pane = bar.closest(".app-main")!
    pane.scrollTop += bar.getBoundingClientRect().top - pane.getBoundingClientRect().top
    return [...bar.querySelectorAll("button")].flatMap((button) => {
      const box = button.getBoundingClientRect()
      const x = box.x + box.width / 2
      const hit = bar.ownerDocument.elementFromPoint(x, box.y + box.height / 2)
      const own = button.disabled ? bar : button
      return box.width > 0 && own.contains(hit) ? [] : [button.ariaLabel ?? button.textContent]
    })
  })

const zoom = (app: ElectronApplication, factor: number) =>
  runInMain(
    app,
    ({ BrowserWindow }, to) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(to),
    factor,
  )

const contents = async (page: Page) => (await contentsPanel(page)).locator('[data-kind="chapter"]')

test.describe("Chapter in the window", () => {
  test("chapters: one chapter at a time, with the chapter bar, Contents and links, whose blocks use each other's outputs", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("chapters")] })
    await expectCleanRunbook(page)
    await sizeWindow(app, page, 1240, 900)
    await trust(page)
    const bar = barOf(page)

    await expect(bar).toContainText("Chapter 1 of 3 · Set up")
    const setUp = page.getByRole("region", { name: "Set up", exact: true })
    await expect(setUp.getByRole("heading", { name: "Name the app" })).toBeVisible()
    await expect(page.getByRole("heading", { name: "Deploy the app" })).toBeHidden()
    const intro = page.getByText("Content outside every chapter, like this introduction")
    await expect(intro).toBeVisible()

    await expect(frameOf(page, "set_up").locator(":scope > .block-header")).toHaveCount(0)
    await expect(
      frameOf(page, "set_up").getByRole("region", { name: "<Inputs> block" }),
    ).toBeVisible()

    await bar.getByRole("button", { name: "Next chapter: Deploy hello-world" }).click()
    await expect(bar).toContainText("Chapter 2 of 3 · Deploy hello-world")
    await expect(page.locator(".runbook-page:not([hidden])")).toBeFocused()
    await frameOf(page, "deploy")
      .locator(".block-blockers")
      .getByRole("link", { name: "prepare" })
      .click()
    await expect(bar).toContainText("Chapter 1 of 3 · Set up")
    await expect(frameOf(page, "prepare")).toBeInViewport()

    await frameOf(page, "app").getByRole("button", { name: "Submit" }).click()
    await expect(frameOf(page, "app")).toHaveAttribute("data-status", "Done")
    await run(page, "prepare")
    await expect(frameOf(page, "prepare")).toHaveAttribute("data-status", "Done")
    await expect(await contents(page)).toHaveText([
      /Set up\s*2\/2/,
      /Deploy hello-world\s*0\/1/,
      /Verify\s*0\/2/,
    ])
    await expect(
      (await contents(page)).filter({ hasText: "Set up" }).locator(".contents-tick"),
    ).toBeVisible()
    await page.keyboard.press("Escape")

    await page
      .getByRole("navigation", { name: "Previous and next chapter" })
      .getByRole("button", { name: /Deploy/ })
      .click()
    await expect(bar).toContainText("Chapter 2 of 3 · Deploy hello-world")
    await expect(page.getByRole("heading", { name: "Name the app" })).toBeHidden()
    await expect(intro).toBeHidden()
    await expect(page.getByRole("button", { name: "Introduction", exact: true })).toBeVisible()

    await expect(
      frameOf(page, "deploy").getByRole("region", { name: "Environment variables" }).locator("dd"),
    ).toHaveText(["hello-world", "/tmp/hello-world"])
    await run(page, "deploy")
    await expect(
      frameOf(page, "deploy").getByLabel("Outputs", { exact: true }).locator("dd"),
    ).toHaveText(["/tmp/hello-world"])
    await bar.getByRole("button", { name: "Next chapter: Verify" }).click()
    await expect(frameOf(page, "verify").getByRole("button", { name: "Run" })).toHaveCount(0)
    await run(page, "verify", "Check")
    await expect(
      frameOf(page, "verify").getByLabel("Outputs", { exact: true }).locator("dd"),
    ).toHaveText(["up from /tmp/hello-world"])

    await (await contents(page)).filter({ hasText: "Set up" }).click()
    await expect(bar).toContainText("Chapter 1 of 3 · Set up")

    await resizeMainWindow(app, 1024, 600)
    const pane = page.locator(".app-main")
    await pane.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await expect.poll(() => pane.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    const paneBox = await pane.boundingBox()
    const barBox = await bar.boundingBox()
    if (paneBox === null || barBox === null) throw new Error("the pane or the bar has no box")
    expect(Math.abs(barBox.y - paneBox.y)).toBeLessThanOrEqual(1)
    for (const name of ["Contents", "Previous chapter", "Next chapter: Deploy hello-world"])
      expect(
        await bar.getByRole("button", { name }).evaluate((button) => {
          const box = button.getBoundingClientRect()
          const hit = button.ownerDocument.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          )
          const own = button.hasAttribute("disabled") ? button.closest("nav") : button
          return hit !== null && own !== null && own.contains(hit)
        }),
        name,
      ).toBe(true)

    await bar.getByRole("button", { name: "Next chapter: Deploy hello-world" }).click()
    const shown = page.locator(".runbook-page:not([hidden])")
    await expect(shown.getByRole("heading", { name: "Deploy the app" })).toBeVisible()
    await expect.poll(() => scrolled(page)).toBe(0)
  })

  test("sign-in: credential blocks sign in for the commands of the next chapter, one of which shows once a login's project is known", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("sign-in")],
      env: {
        RUNBOOKS_FAKE_CREDENTIALS: "1",
        PROD_AWS_ACCESS_KEY_ID: "ASIAFAKE0001",
        PROD_AWS_SECRET_ACCESS_KEY: "fake-aws-role-0001",
        CI_ARM_CLIENT_ID: "00000000-0000-0000-0000-0000000a9901",
        CI_ARM_TENANT_ID: "00000000-0000-0000-0000-0000000c0501",
        CI_ARM_CLIENT_SECRET: "fake-azure-secret-0001",
        PROD_GOOGLE_CREDENTIALS: "fake-google-key-0001",
        BOT_GITHUB_TOKEN: "fake-bot-token-0001",
        APP_GITHUB_TOKEN: "fake-github-token-0001",
        APP_GITLAB_TOKEN: "fake-gitlab-token-0001",
      },
    })
    await expectCleanRunbook(page)
    const bar = barOf(page)

    await bar.getByRole("button", { name: "Next chapter: Deploy" }).click()
    await expect(bar).toContainText("Chapter 2 of 2 · Deploy")
    await expect(frameOf(page, "on_aws")).toBeVisible()
    await expect(frameOf(page, "in_project")).toBeHidden()
    await bar.getByRole("button", { name: "Previous chapter: Sign in" }).click()

    await trust(page)
    await expect(bar).toContainText("Chapter 1 of 2 · Sign in")

    for (const id of ["aws", "azure", "google", "git", "github", "gitlab"]) {
      const frame = frameOf(page, id)
      const signedIn = frame.getByText("Signed in.", { exact: true })
      const useIt = frame.getByRole("button", { name: "Use this login" })
      await expect(signedIn.or(useIt)).toBeVisible()
      if (await useIt.isVisible()) await useIt.click()
      await expect(signedIn).toBeVisible()
    }

    await bar.getByRole("button", { name: "Next chapter: Deploy" }).click()
    await expect(bar).toContainText("Chapter 2 of 2 · Deploy")
    await expect(frameOf(page, "aws")).toBeHidden()
    for (const id of ["on_aws", "on_azure", "on_google", "on_git", "on_github", "on_gitlab"])
      await run(page, id)
    await expect(frameOf(page, "in_project")).toBeVisible()
    await run(page, "in_project")
  })

  test("keeps a block after the last chapter as far below the chapter's page links as they are below the chapter", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("after-chapters")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      [
        "# After the chapters",
        '<Chapter id="one" title="One">\n\n<Command id="first" title="First" command="echo one" />\n\n</Chapter>',
        '<Chapter id="two" title="Two">\n\n<Command id="second" title="Second" command="echo two" />\n\n</Chapter>',
        '<Command id="after" title="After every chapter" command="echo after" />',
      ].join("\n\n"),
    )
    const { page } = await launch({ args: [folder] })
    await expectCleanRunbook(page)
    const links = page.getByRole("navigation", { name: "Previous and next chapter" })
    const after = frameOf(page, "after")
    for (const chapter of ["One", "Two"]) {
      await expect(barOf(page)).toContainText(chapter)
      await expect(links).toBeVisible()
      await expect(after).toBeVisible()
      const above = await links.evaluate((nav) =>
        Number.parseFloat(getComputedStyle(nav).marginTop),
      )
      const linksBox = await links.boundingBox()
      const afterBox = await after.boundingBox()
      if (linksBox === null || afterBox === null)
        throw new Error("the links or the block have no box")
      expect(above).toBeGreaterThan(0)
      expect(afterBox.y - (linksBox.y + linksBox.height), chapter).toBeGreaterThanOrEqual(
        above - 0.5,
      )
      if (chapter === "One") await links.getByRole("button", { name: /Two/ }).click()
    }
  })

  test("misconfigured: each error with its line, and its content under it, in a chapter of its own", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("misconfigured")] })
    await sizeWindow(app, page, 1240, 900)
    const bar = barOf(page)
    const next = bar.getByRole("button", { name: /^Next chapter/ })

    await expect(bar).toContainText("Chapter 1 of 4 · Chapter 1")
    await expect(frameOf(page, "untitled")).toHaveAttribute("aria-label", "<Chapter> block")
    await expect(
      frameOf(page, "untitled").getByLabel("Configuration errors", { exact: true }),
    ).toHaveText("Line 7: <Chapter> needs the `title` prop.")
    await expect(page.getByText("This chapter has no title.")).toBeVisible()

    await next.click()
    await expect(bar).toContainText("Chapter 2 of 4 · Chapter 2")
    await expect(
      frameOf(page, "blank").getByLabel("Configuration errors", { exact: true }),
    ).toHaveText(
      'Line 13: the `title` prop of <Chapter>: it holds no text: name the chapter, such as title="Deploy"',
    )
    await expect(page.getByText("This chapter's title holds no text.")).toBeVisible()

    await next.click()
    await expect(bar).toContainText("Chapter 3 of 4 · Chapter 3")
    await expect(
      frameOf(page, "numbered").getByLabel("Configuration errors", { exact: true }),
    ).toContainText("Line 19: the `title` prop of <Chapter>: Expected string")
    await expect(page.getByText("This chapter's title is a number, not text.")).toBeVisible()

    await next.click()
    await expect(bar).toContainText("Chapter 4 of 4 · Fine")
    await expect(page.getByRole("region", { name: "Fine", exact: true })).toContainText(
      "The runbook's other chapters still work.",
    )
    await expect(frameOf(page, "still_runs")).toBeVisible()
    await expect(
      frameOf(page, "nested").getByLabel("Configuration errors", { exact: true }),
    ).toHaveText(
      "Line 31: A <Chapter> must be at the top level of the runbook, not inside another block or chapter.",
    )
    await expect(page.getByText("A chapter inside another chapter.")).toBeVisible()
    await expect(await contents(page)).toHaveText([
      /Chapter 1$/,
      /Chapter 2$/,
      /Chapter 3$/,
      /Fine\s*0\/1$/,
    ])
  })

  test("the chapter bar is first on the page, and chapter 1 opens at the page's top and a later one just below the bar", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch({ args: [writtenIn(testInfo.outputPath("phases"), PHASES)] })
    await resizeMainWindow(app, 1024, 600)
    await expectCleanRunbook(page)
    const bar = barOf(page)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    const start = page.locator(".page-start")

    await expect(page.locator("article.runbook > :first-child")).toHaveClass("page-bar")
    await expect.poll(() => belowBar(page, prompt)).toBeGreaterThanOrEqual(0)
    expect(await belowBar(page, prompt)).toBeLessThanOrEqual(32)

    await bar.getByRole("button", { name: "Next chapter: Build" }).click()
    await expect.poll(() => belowBar(page, shownChapter(page))).toBe(8)
    await expect(shownChapter(page)).toBeFocused()
    await expect(shownChapter(page)).toHaveAccessibleName("Chapter 2 of 4 · Build")
    await expect(page.getByText("Between the first two chapters.")).toBeAttached()

    await bar.getByRole("button", { name: "Previous chapter: Plan" }).click()
    await expect(start).toBeFocused()
    await expect(start).toHaveAccessibleName("Chapter 1 of 4 · Plan")
    expect(await scrolled(page)).toBe(0)
    await expect(prompt).toBeInViewport()
    await page.keyboard.press("Tab")
    expect(
      await prompt.evaluate((notice) => notice.contains(notice.ownerDocument.activeElement)),
    ).toBe(true)
  })

  test("every way to a chapter or a place in it stops below the bar, and the focus goes there", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch({ args: [writtenIn(testInfo.outputPath("phases"), PHASES)] })
    await sizeWindow(app, page, 1024, 600)
    await expectCleanRunbook(page)
    await trust(page)
    const bar = barOf(page)
    const shown = shownChapter(page)
    const opened = async (position: string) => {
      await expect(bar).toContainText(position)
      await expect.poll(() => belowBar(page, shown)).toBe(8)
      await expect(shown).toBeFocused()
    }

    await goToChapter(page, "Operate")
    await opened("Chapter 3 of 4 · Operate")
    await page
      .getByRole("navigation", { name: "Previous and next chapter" })
      .getByRole("button", { name: /Build/ })
      .click()
    await opened("Chapter 2 of 4 · Build")
    await goToFromPalette(page, "go to chapter", "operate")
    await opened("Chapter 3 of 4 · Operate")

    await goToFromPalette(page, "jump to section or step", "rollback")
    const heading = page.getByRole("heading", { name: "Rollback plan" })
    await expect.poll(() => belowBar(page, heading)).toBe(8)

    await goToChapter(page, "Operate")
    await shown.getByRole("link", { name: "the sign-off" }).click()
    const signoff = frameOf(page, "signoff")
    await expect(signoff).toBeFocused()
    // A step lands in the middle of what is left 8 px under the bar.
    const offCentre = async () => {
      const framed = await boxOf(signoff)
      const pane = await boxOf(paneOf(page))
      const after = pane.y + pane.height - (framed.y + framed.height)
      return Math.abs(Math.round((await belowBar(page, signoff)) - 8 - after))
    }
    await expect.poll(offCentre).toBeLessThanOrEqual(2)

    await test.step("Shift+Tab back to the bar leaves nothing focused behind it", async () => {
      await frameOf(page, "signoff").getByRole("button", { name: "Run", exact: true }).focus()
      const seen: string[] = []
      while (seen.at(-1) !== "in the bar" && seen.length < 60) {
        await page.keyboard.press("Shift+Tab")
        seen.push(await focusClearOfBar(page))
      }
      expect(seen.length).toBeGreaterThan(12)
      expect(seen.filter((each) => each !== "below")).toEqual(["in the bar"])
    })

    await test.step("Find scrolls a match behind the bar out from under it", async () => {
      await goToChapter(page, "Build")
      const match = page.getByText("The zeppelin is here.")
      const top = (await boxOf(match)).y - (await boxOf(paneOf(page))).y
      await scrollTo(page, (await scrolled(page)) + top - 10)
      expect(await belowBar(page, match)).toBeLessThan(0)
      await page.keyboard.press("ControlOrMeta+f")
      await page.getByRole("textbox", { name: "Find in runbook" }).fill("zeppelin")
      await expect.poll(() => belowBar(page, match)).toBeGreaterThan(0)
      await page.keyboard.press("Escape")
    })

    await test.step("a step taller than the room opens with its top below the bar", async () => {
      await goToChapter(page, "Plan")
      await frameOf(page, "outline").getByRole("button", { name: "Run", exact: true }).click()
      await expect(frameOf(page, "outline")).toHaveAttribute("data-status", "Done")
      await goToChapter(page, "Build")
      await frameOf(page, "compile").getByRole("button", { name: "Run", exact: true }).click()
      await expect(frameOf(page, "compile")).toHaveAttribute("data-status", "Done")
      await page
        .getByRole("banner")
        .getByRole("button", { name: /next step/i })
        .click()
      const form = frameOf(page, "who")
      await expect(bar).toContainText("Operate")
      expect((await boxOf(form)).height).toBeGreaterThan((await boxOf(paneOf(page))).height)
      await expect.poll(() => belowBar(page, form)).toBe(8)
    })

    await test.step("text after the chapters is read with the bar still at the top", async () => {
      await scrollTo(page, 1_000_000)
      await expect(page.getByText("Line 30 about what follows the chapters.")).toBeInViewport()
      expect((await boxOf(bar)).y - (await boxOf(paneOf(page))).y).toBeCloseTo(0, 0)
    })
  })

  test("a chapter opened while the page still scrolls to a step stops below the bar", async ({
    launch,
  }, testInfo) => {
    const FAR = [
      "# Far steps",
      lines("the introduction", 6),
      chapterOf("Near", lines("near", 40), step("far"), lines("after it", 40)),
      chapterOf("Next", lines("next", 40)),
    ].join("\n\n")
    const { app, page } = await launch({ args: [writtenIn(testInfo.outputPath("far"), FAR)] })
    await resizeMainWindow(app, 1280, 900)
    await expectCleanRunbook(page)
    await trust(page)
    const next = barOf(page).getByRole("button", { name: /^Next chapter/ })
    await goToChapter(page, "Next")
    await introButton(page).click()
    await goToChapter(page, "Near")
    for (const after of [100, 200, 300, 400]) {
      await page
        .getByRole("banner")
        .getByRole("button", { name: /next step/i })
        .click()
      await page.waitForTimeout(after)
      await next.evaluate((button) => button.focus({ preventScroll: true }))
      await page.keyboard.press("Enter")
      await expect(shownChapter(page)).toBeFocused()
      await page.waitForTimeout(500)
      expect(await belowBar(page, shownChapter(page)), `${after} ms after the jump`).toBe(8)
    }
  })

  test("the page doesn't move when a button in the chapter bar gets the focus, and Enter held on › goes one chapter on", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch({ args: [writtenIn(testInfo.outputPath("phases"), PHASES)] })
    await sizeWindow(app, page, 1024, 600)
    await expectCleanRunbook(page)
    await trust(page)
    const bar = barOf(page)
    const button = bar.getByRole("button", { name: "Contents" })

    await goToChapter(page, "Operate")
    await scrollTo(page, (await scrolled(page)) + 700)
    const before = await scrolled(page)
    const menu = page.getByRole("banner").getByRole("button", { name: "Menu" })
    await menu.click()
    await expect(page.getByRole("menu")).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.getByRole("menu")).toHaveCount(0)
    await expect(menu).toBeFocused()
    for (let presses = 0; presses < 30; presses++) {
      if (await button.evaluate((each) => each === each.ownerDocument.activeElement)) break
      await page.keyboard.press("Tab")
    }
    await expect(button).toBeFocused()
    expect(await scrolled(page)).toBe(before)
    await page.keyboard.press("Enter")
    await expect(page.locator(".contents-panel[data-over] [data-key]:focus")).toHaveCount(1)
    await page.keyboard.press("Escape")
    await expect(page.locator(".contents-panel")).toHaveCount(0)
    await expect(button).toBeFocused()
    expect(await scrolled(page)).toBe(before)

    await goToChapter(page, "Plan")
    await bar.getByRole("button", { name: "Next chapter: Build" }).focus()
    await page.keyboard.down("Enter")
    await expect(shownChapter(page)).toBeFocused()
    for (let repeat = 0; repeat < 8; repeat++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await expect(bar).toContainText("Chapter 2 of 4 · Build")
  })

  test("a chapter with little above it opens at the page's top, a short last one as near the bar as the page scrolls, and one chapter or none has no bar", async ({
    launch,
  }, testInfo) => {
    const little = writtenIn(
      testInfo.outputPath("little"),
      chapterOf("One", lines("one", 30)),
      chapterOf("Two", lines("two", 30)),
    )
    const short = writtenIn(
      testInfo.outputPath("short"),
      "# A short end",
      lines("the introduction", 12),
      chapterOf("One", "First."),
      chapterOf("Two", "Second."),
    )
    const single = writtenIn(
      testInfo.outputPath("single"),
      "# One chapter",
      chapterOf("Only", lines("it", 20)),
    )
    const none = writtenIn(testInfo.outputPath("none"), "# No chapters", lines("it", 20))

    await test.step("little above", async () => {
      const { app, page } = await launch({ args: [little] })
      await expectCleanRunbook(page)
      await barOf(page).getByRole("button", { name: "Next chapter: Two" }).click()
      await expect(shownChapter(page)).toBeFocused()
      expect(await scrolled(page)).toBe(0)
      await app.close()
    })

    await test.step("a short last chapter", async () => {
      const { app, page } = await launch({ args: [short] })
      await resizeMainWindow(app, 1024, 600)
      await expectCleanRunbook(page)
      await barOf(page).getByRole("button", { name: "Next chapter: Two" }).click()
      await expect(shownChapter(page)).toBeFocused()
      const left = await paneOf(page).evaluate(
        (pane) => pane.scrollHeight - pane.clientHeight - pane.scrollTop,
      )
      expect(Math.abs(left)).toBeLessThanOrEqual(1)
      expect(await belowBar(page, shownChapter(page))).toBeGreaterThan(8)
      await app.close()
    })

    for (const [folder, heading] of [
      [single, "One chapter"],
      [none, "No chapters"],
    ] as const)
      await test.step(heading, async () => {
        const { app, page } = await launch({ args: [folder] })
        await expect(runbookHeading(page, heading)).toBeVisible()
        await expect(barOf(page)).toHaveCount(0)
        await expect(page.locator(".page-start")).toHaveCount(0)
        await expect(paneOf(page)).toHaveCSS("scroll-padding-top", "8px")
        await app.close()
      })
  })

  test("the chapter bar is as wide as the text and keeps its buttons in reach, with a long title, zoomed, narrow and beside Files", async ({
    launch,
  }, testInfo) => {
    const title =
      "Promote the release from staging to production, watch every region settle down, and tell the teams that wait for it which version runs where and who is on call tonight"
    const made = `<Command id="make" title="Make a file" command='echo made > "$GENERATED_FILES/made.txt"' />`
    const folder = writtenIn(
      testInfo.outputPath("long"),
      "# Long titles",
      chapterOf(title, made),
      chapterOf("Two", "Second."),
    )
    const { app, page } = await launch({ args: [folder] })
    await sizeWindow(app, page, 1024, 600)
    await expectCleanRunbook(page)
    await trust(page)
    const bar = barOf(page)
    const position = bar.locator(".page-position")
    const contentsWords = bar.locator(".page-contents-text")
    const asWideAsTheText = async () => {
      const [own, text] = [await boxOf(bar), await boxOf(page.locator(".runbook-body"))]
      expect(Math.abs(own.x - text.x)).toBeLessThanOrEqual(1)
      expect(Math.abs(own.width - text.width)).toBeLessThanOrEqual(1)
    }
    const cutWithTooltip = async () => {
      expect(await position.evaluate((each) => each.scrollWidth > each.clientWidth)).toBe(true)
      await page.mouse.move(0, 0)
      await position.hover()
      await expect(position).toHaveAttribute("title", title)
      expect(await unreachable(page)).toEqual([])
    }
    const narrow = async (under: number) => {
      await expect
        .poll(
          async () => (await bar.evaluate((each) => each.getBoundingClientRect().width)) < under,
        )
        .toBe(true)
      await expect(contentsWords).toHaveCSS("position", "absolute")
      await expect(bar.getByRole("button", { name: "Contents" })).toBeVisible()
      // The buttons ease into a new size, from none at all under 160px.
      await expect
        .poll(() => bar.evaluate((each) => each.getAnimations({ subtree: true }).length))
        .toBe(0)
      expect(await unreachable(page)).toEqual([])
      expect(await bar.evaluate((each) => each.scrollWidth <= each.clientWidth)).toBe(true)
    }
    const sharing = async () => {
      await narrow(160)
      await expect(position).toBeHidden()
      await expect
        .poll(async () => {
          const widths = await bar
            .locator("button")
            .evaluateAll((buttons) => buttons.map((each) => each.getBoundingClientRect().width))
          return Math.max(...widths) - Math.min(...widths)
        })
        .toBeLessThanOrEqual(1)
    }

    await cutWithTooltip()
    await asWideAsTheText()
    await expect(contentsWords).toHaveCSS("position", "static")

    await zoom(app, 2)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(512)
    await cutWithTooltip()
    await asWideAsTheText()

    await zoom(app, 3)
    await narrow(340)
    await expect(position).toBeVisible()
    // At 500% the header and the Files toggle leave no room for the runbook under 900px of height.
    await resizeMainWindow(app, 1024, 900)
    await zoom(app, 5)
    await sharing()
    await zoom(app, 1)

    await runInMain(
      app,
      ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setMinimumSize(100, 100),
      undefined,
    )
    await resizeMainWindow(app, 380, 600)
    await narrow(340)
    await expect(position).toBeVisible()
    await resizeMainWindow(app, 220, 600)
    await sharing()

    await sizeWindow(app, page, 1280, 900)
    await frameOf(page, "make").getByRole("button", { name: "Run", exact: true }).click()
    await expect(page.getByRole("complementary", { name: "Files" })).toBeVisible()
    await asWideAsTheText()
  })

  test("a later chapter folds the introduction to a line, which opens and folds it where it stands, and leaves the blocks there", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch({
      args: [writtenIn(testInfo.outputPath("introduced"), INTRODUCED)],
    })
    await resizeMainWindow(app, 1024, 600)
    await expectCleanRunbook(page)
    await trust(page)
    const first = page.getByText("The needle of odd cases is here.")
    const heading = runbookHeading(page, "Who to ask")
    const between = page.getByText("Text after the check.")
    await expect(introLine(page)).toHaveCount(0)
    const tick = page.getByRole("checkbox").first()
    await tick.click()
    await expect(tick).toBeChecked()

    await onTo(page, "Build")
    await expect(introLine(page)).toHaveText("Launch it›Introduction")
    await expect(shownChapter(page)).toBeFocused()
    await expect.poll(() => belowBar(page, shownChapter(page))).toBe(8)
    await scrollTo(page, 20)
    await expect(first).toBeHidden()
    await expect(heading).toBeHidden()
    await expect(between).toBeHidden()
    await expect(frameOf(page, "before")).toBeVisible()
    await expect(page.getByRole("heading", { level: 1, name: "Launch it" })).toHaveCount(1)

    const at = await boxOf(introButton(page))
    await introButton(page).click()
    for (const shown of [first, heading, between]) await expect(shown).toBeVisible()
    await expect(introButton(page)).toHaveAttribute("aria-expanded", "true")
    expect(await boxOf(introButton(page))).toEqual(at)
    expect((await boxOf(first)).y).toBeGreaterThan(at.y)
    await expect(page.getByRole("heading", { level: 1, name: "Launch it" })).toHaveCount(1)
    await introButton(page).click()
    await expect(first).toBeHidden()
    expect(await boxOf(introButton(page))).toEqual(at)

    await introButton(page).focus()
    for (let held = 0; held < 4; held++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await expect(introButton(page)).toHaveAttribute("aria-expanded", "true")

    await onTo(page, "Operate")
    await expect(shownChapter(page)).toBeFocused()
    await expect.poll(() => belowBar(page, shownChapter(page))).toBe(8)
    await scrollTo(page, 0)
    await expect(first).toBeInViewport()

    await reload(app, page)
    await expect(barOf(page)).toContainText("Chapter 3 of 3 · Operate")
    await expect(introButton(page)).toHaveAttribute("aria-expanded", "true")
    await expect(first).toBeVisible()

    await barOf(page).getByRole("button", { name: "Previous chapter: Build" }).click()
    await barOf(page).getByRole("button", { name: "Previous chapter: Plan" }).click()
    await expect(tick).toBeChecked()

    await onTo(page, "Build")
    await introButton(page).click()
    await expect(heading).toBeHidden()
    await goToFromPalette(page, "Jump to Section or Step", "Who to ask")
    await expect(introButton(page)).toHaveAttribute("aria-expanded", "true")
    await expect.poll(() => belowBar(page, heading)).toBe(8)
  })

  test("Find looks in a folded introduction, opens it for a match there, and goes on to a closed part of a chapter", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch({
      args: [writtenIn(testInfo.outputPath("found"), FOUND)],
    })
    await resizeMainWindow(app, 1024, 600)
    await expectCleanRunbook(page)
    await onTo(page, "Change")
    await expect(introLine(page)).toHaveText("Cases›Introduction")
    await expect(shownChapter(page)).toBeFocused()
    expect(await scrolled(page)).toBe(0)
    await onTo(page, "Going back")
    const told = page.getByText("The odd cases are told here.")
    await expect(told).toBeHidden()

    await page.keyboard.press("ControlOrMeta+f")
    const field = page.getByRole("textbox", { name: "Find in runbook" })
    const count = page.getByRole("search").locator(".find-status")
    await field.fill("odd cases")
    await expect(count).toHaveText("1 of 1")
    await expect(introButton(page)).toHaveAttribute("aria-expanded", "true")
    await expect(told).toBeInViewport()
    await expect(barOf(page)).toContainText("Chapter 3 of 3 · Going back")

    await field.fill("in a closed part")
    await expect(count).toHaveText("2 of 2 · Going back")
    await expect(page.getByText("In a closed part.", { exact: true })).toBeInViewport()
    await expect(field).toBeFocused()
  })
})
