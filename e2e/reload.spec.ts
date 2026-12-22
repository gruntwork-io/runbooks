import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page, TestInfo } from "@playwright/test"
import { resizeMainWindow, runInMain } from "./main-process.ts"
import {
  clickMenuItem,
  dialogPicks,
  dialogShown,
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"

const filler = (about: string, count: number) =>
  Array.from({ length: count }, (_, at) => `Line ${at + 1} about ${about}.`).join("\n\n")

const step = (id: string, command = `command="echo ${id}"`) =>
  `<Command id="${id}" title="The ${id} step" ${command} />`

const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

interface Edit {
  readonly note?: string
  readonly heading?: string
  readonly restore?: string
  readonly chapters?: number
  readonly field?: boolean
}

const FIELD = [
  '<Inputs id="who">',
  "```yaml\nvariables:\n  - name: owner\n    type: string\n```",
  "</Inputs>",
].join("\n")

const chaptered = ({
  note = "first",
  heading = "Rollback plan",
  restore = step("restore"),
  chapters = 5,
  field = false,
}: Edit = {}) =>
  [
    "# Chaptered runbook",
    ...(field ? [FIELD] : []),
    `The ${note} draft. See [the sign-off](#runbook-block-signoff).`,
    filler("the introduction", 6),
    ...[
      chapter("Plan", filler("the plan", 20), step("outline")),
      chapter(
        "Build",
        "## Notes",
        filler("the first notes", 8),
        "## Notes",
        filler("the second notes", 20),
      ),
      chapter("Ship", filler("shipping", 20)),
      chapter(
        "Operate",
        filler("operating", 12),
        `## ${heading}`,
        "Read the [rollback guide](https://example.com/rollback) first.",
        restore,
        step("wait", 'path="wait.sh"'),
        filler("watching", 8),
        step("verify"),
        filler("after the rollback", 16),
        step("signoff"),
      ),
      chapter("Retire", filler("retiring", 24)),
    ].slice(0, chapters),
  ].join("\n\n")

const unchaptered = (heading = "Start the server") =>
  [
    "# Unchaptered runbook",
    filler("getting ready", 20),
    `## ${heading}`,
    step("serve"),
    filler("serving", 24),
    step("stop"),
    "That is all.",
  ].join("\n\n")

function written(folder: string, mdx: string, go = ""): string {
  fs.mkdirSync(folder, { recursive: true })
  const real = fs.realpathSync(folder)
  fs.writeFileSync(path.join(real, "runbook.mdx"), mdx)
  fs.writeFileSync(
    path.join(real, "wait.sh"),
    `#!/bin/bash\nfor _ in $(seq 600); do [ -f "${go}" ] && exit 0; sleep 0.1; done\nexit 1\n`,
  )
  return real
}

const save = (folder: string, mdx: string) =>
  fs.writeFileSync(path.join(folder, "runbook.mdx"), mdx)

const paneOf = (page: Page) => page.locator(".app-main")
const barOf = (page: Page) => page.getByRole("navigation", { name: "Chapter bar" })
const shownChapter = (page: Page) => page.locator(".runbook-page:not([hidden])")
const headingOf = (page: Page, name: string) =>
  page.locator(".runbook-body").getByRole("heading", { name, exact: true }).filter({
    visible: true,
  })
const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const trustPrompt = (page: Page) => page.getByRole("region", { name: "Trust this runbook" })
const heldNotice = (page: Page) => page.getByRole("region", { name: "Reload held back" })

const runningWait = async (page: Page) => {
  const wait = frameOf(page, "wait")
  await wait.getByRole("button", { name: "Run", exact: true }).click()
  await expect(wait).toHaveAttribute("data-status", "Running")
}

const nextFrame = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
      }),
  )

async function topOf(target: Locator): Promise<number> {
  const box = await target.boundingBox()
  if (box === null) throw new Error("the element has no box")
  return box.y
}

async function barHeight(page: Page): Promise<number> {
  if ((await barOf(page).count()) === 0) return 0
  const box = await barOf(page).boundingBox()
  if (box === null) throw new Error("the chapter bar has no box")
  return box.height
}

async function scrollTo(page: Page, target: Locator): Promise<void> {
  const by = (await topOf(target)) - (await topOf(paneOf(page))) - (await barHeight(page)) - 8
  await paneOf(page).evaluate((pane, delta) => {
    pane.scrollTop += delta
  }, by)
  await nextFrame(page)
}

async function scrollPane(page: Page, top: number): Promise<void> {
  await paneOf(page).evaluate((pane, to) => {
    pane.scrollTop = to
  }, top)
  await nextFrame(page)
}

const scrolled = (page: Page) => paneOf(page).evaluate((pane) => pane.scrollTop)

async function expectJustUnderTheBar(page: Page, target: Locator): Promise<void> {
  await expect
    .poll(async () => {
      const gap = (await topOf(target)) - (await topOf(paneOf(page))) - (await barHeight(page))
      return Math.round(gap) >= 0 && Math.round(gap) <= 16 ? "just under" : gap
    })
    .toBe("just under")
}

async function expectChapterTop(page: Page, position: string): Promise<void> {
  await expect(barOf(page)).toContainText(position)
  await expect
    .poll(async () =>
      Math.abs(Math.round((await topOf(shownChapter(page))) - (await topOf(paneOf(page))))),
    )
    .toBeLessThanOrEqual(1)
  await expect(shownChapter(page)).toBeFocused()
}

async function expectNothingFocused(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)
}

async function expectHeldAtTop(page: Page, notice: Locator, position: string): Promise<void> {
  await expect(notice).toBeInViewport()
  await expect(barOf(page)).toContainText(position)
  await nextFrame(page)
  expect(await scrolled(page)).toBe(0)
  await expectNothingFocused(page)
}

async function reload(app: ElectronApplication, page: Page, item = "Reload"): Promise<void> {
  const loaded = page.waitForEvent("domcontentloaded")
  await clickMenuItem(app, ["View", item])
  await loaded
}

async function open(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  folder: string,
  heading: string,
): Promise<Launched> {
  const launched = await launch({ args: [folder] })
  await resizeMainWindow(launched.app, 1024, 600)
  await expect(runbookHeading(launched.page, heading)).toBeVisible()
  await trust(launched.page)
  return launched
}

async function goToChapter(page: Page, title: string): Promise<void> {
  await barOf(page).getByRole("button", { name: "Contents" }).click()
  await page.getByRole("menuitem", { name: new RegExp(title) }).click()
  await expect(barOf(page)).toContainText(title)
}

async function atRollbackPlan(page: Page): Promise<Locator> {
  await goToChapter(page, "Operate")
  const heading = headingOf(page, "Rollback plan")
  await scrollTo(page, heading)
  return heading
}

async function openFileEvent(app: ElectronApplication, file: string): Promise<void> {
  await runInMain(
    app,
    ({ app: electron }, opened) => {
      electron.emit("open-file", new Event("open-file", { cancelable: true }), opened)
    },
    file,
  )
}

// A reload held by a running step, of text trusted until it changes: no trust notice follows.
async function heldByStep(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  testInfo: TestInfo,
  field = false,
) {
  const go = testInfo.outputPath("go")
  const known = chaptered({ note: "known", field })
  const folder = written(testInfo.outputPath("chaptered"), known, go)
  const { app, page } = await launch({ args: [folder] })
  await resizeMainWindow(app, 1024, 600)
  await trustPrompt(page)
    .getByRole("checkbox", { name: "Trust this runbook until it changes" })
    .check()
  await trust(page)
  const verify = frameOf(page, "verify")

  const heldFromVerify = async (note: string) => {
    save(folder, chaptered({ note, field }))
    await reload(app, page)
    await trust(page)
    await goToChapter(page, "Operate")
    await runningWait(page)
    await scrollTo(page, verify)
    save(folder, known)
    await reload(app, page)
    await expectHeldAtTop(page, heldNotice(page), "Chapter 4 of 5")
  }
  const ended = async () => {
    fs.writeFileSync(go, "")
    await expect(page.locator(".reload-held")).toHaveCount(0)
    await expect(page.getByText("The known draft.")).toBeAttached()
    await expect(page.locator(".trust")).toHaveCount(0)
    await nextFrame(page)
    fs.renameSync(go, `${go}-used`)
  }
  return { page, verify, heldFromVerify, ended }
}

test.describe("Reload keeps your place", () => {
  test("Reload, Force Reload and opening the runbook on screen come back to the same chapter and place", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const { app, page } = await open(launch, folder, "Chaptered runbook")
    const rollback = headingOf(page, "Rollback plan")

    for (const item of ["Reload", "Force Reload"])
      await test.step(`View > ${item} comes back to the heading in chapter 4`, async () => {
        await atRollbackPlan(page)
        await reload(app, page, item)
        await expect(barOf(page)).toContainText("Chapter 4 of 5")
        await expectJustUnderTheBar(page, rollback)
        await expect(rollback).toBeFocused()
      })

    await test.step("Tab goes on from the heading to the first control after it", async () => {
      await page.keyboard.press("Tab")
      await expect(page.getByRole("link", { name: "rollback guide" })).toBeFocused()
    })

    await test.step("opening the runbook already on screen keeps the place", async () => {
      await atRollbackPlan(page)
      await dialogPicks(app, folder)
      await clickMenuItem(app, ["File", "Open Runbook…"])
      await expect.poll(() => dialogShown(app)).toHaveLength(1)
      await nextFrame(page)
      await expect(barOf(page)).toContainText("Chapter 4 of 5")
      await expectJustUnderTheBar(page, rollback)
    })

    await test.step("a step passed after the heading is the place", async () => {
      const verify = frameOf(page, "verify")
      await scrollTo(page, verify)
      await reload(app, page)
      await expectJustUnderTheBar(page, verify)
      await expect(verify).toBeFocused()
    })

    await test.step("before the chapter's first heading or step, the chapter's top", async () => {
      await goToChapter(page, "Operate")
      await scrollPane(page, (await scrolled(page)) + 120)
      await reload(app, page)
      await expectChapterTop(page, "Chapter 4 of 5")
    })

    await test.step("in the introduction, the page's top with the same chapter below", async () => {
      await scrollPane(page, 60)
      await reload(app, page)
      await expect(barOf(page)).toContainText("Chapter 4 of 5")
      await expect(trustPrompt(page)).toHaveCount(0)
      await expect(frameOf(page, "restore").getByRole("button", { name: "Run" })).toBeEnabled()
      await nextFrame(page)
      expect(await scrolled(page)).toBe(0)
      await expectNothingFocused(page)
    })

    await test.step("the second of two headings with one text is found by its turn", async () => {
      await goToChapter(page, "Build")
      const second = headingOf(page, "Notes").nth(1)
      await scrollTo(page, second)
      await reload(app, page)
      await expect(barOf(page)).toContainText("Chapter 2 of 5")
      await expectJustUnderTheBar(page, second)
      await expect(second).toBeFocused()
    })
  })

  test("the trust notice comes first, and going elsewhere while it shows drops the place", async ({
    launch,
  }, testInfo) => {
    const go = testInfo.outputPath("go")
    const folder = written(testInfo.outputPath("chaptered"), chaptered(), go)
    const { app, page } = await open(launch, folder, "Chaptered runbook")
    const rollback = headingOf(page, "Rollback plan")

    const editAndReload = async (note: string) => {
      await atRollbackPlan(page)
      save(folder, chaptered({ note }))
      await reload(app, page)
      await expectHeldAtTop(page, trustPrompt(page), "Chapter 4 of 5")
    }
    const trustAndExpectTop = async () => {
      await scrollPane(page, 0)
      await trust(page)
      await nextFrame(page)
      expect(await scrolled(page)).toBe(0)
      await expect(rollback).not.toBeFocused()
    }

    await test.step("an edit shows the notice at the top, and trusting goes back", async () => {
      await editAndReload("second")
      await trust(page)
      await expectJustUnderTheBar(page, rollback)
      await expect(rollback).toBeFocused()
    })

    await test.step("Enter held down on the trust button runs nothing where the focus goes", async () => {
      await editAndReload("held")
      await trustPrompt(page).getByRole("button", { name: "I trust this runbook" }).focus()
      await page.keyboard.down("Enter")
      await page.keyboard.down("Enter")
      await expect(rollback).toBeFocused()
      for (let repeat = 0; repeat < 5; repeat++) await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      await nextFrame(page)
      await expect(rollback).toBeFocused()
      for (const id of ["restore", "wait", "verify"])
        await expect(frameOf(page, id)).toHaveAttribute("data-status", "Idle")
    })

    await test.step("a second reload with the notice in view keeps the first place", async () => {
      await editAndReload("third")
      await reload(app, page)
      await expectHeldAtTop(page, trustPrompt(page), "Chapter 4 of 5")
      await trust(page)
      await expectJustUnderTheBar(page, rollback)
    })

    await test.step("going to another chapter with the notice in view drops the place", async () => {
      await editAndReload("fourth")
      await barOf(page).getByRole("button", { name: "Next chapter: Retire" }).click()
      await expect(barOf(page)).toContainText("Chapter 5 of 5")
      await barOf(page).getByRole("button", { name: "Previous chapter: Operate" }).click()
      await expect(barOf(page)).toContainText("Chapter 4 of 5")
      await trustAndExpectTop()
    })

    await test.step("following a link with the notice in view drops the place", async () => {
      await editAndReload("fifth")
      await page.getByRole("link", { name: "the sign-off" }).click()
      await expect(frameOf(page, "signoff")).toBeInViewport()
      await trustAndExpectTop()
    })

    await test.step("a reload held by a running step keeps the place until the step ends and the runbook is trusted", async () => {
      await goToChapter(page, "Operate")
      await runningWait(page)
      await scrollTo(page, rollback)
      save(folder, chaptered({ note: "sixth" }))
      await reload(app, page)
      await expectHeldAtTop(page, heldNotice(page), "Chapter 4 of 5")
      fs.writeFileSync(go, "")
      await expect(heldNotice(page)).toHaveCount(0)
      await expectHeldAtTop(page, trustPrompt(page), "Chapter 4 of 5")
      await trust(page)
      await expectJustUnderTheBar(page, rollback)
      await expect(rollback).toBeFocused()
    })
  })

  test("a saved runbook with errors, or that can't be read, keeps the place until a reload works", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const file = path.join(folder, "runbook.mdx")
    const { app, page } = await open(launch, folder, "Chaptered runbook")
    const rollback = headingOf(page, "Rollback plan")

    const mendAndReload = async (note: string) => {
      save(folder, chaptered({ note }))
      await reload(app, page)
      await expect(heldNotice(page)).toHaveCount(0)
      await expectHeldAtTop(page, trustPrompt(page), "Chapter 4 of 5")
      await trust(page)
      await expectJustUnderTheBar(page, rollback)
      await expect(rollback).toBeFocused()
    }

    await test.step("a step left unclosed holds the reload back, and mending it comes back", async () => {
      await atRollbackPlan(page)
      save(folder, chaptered({ restore: step("restore").replace(" />", "") }))
      await reload(app, page)
      await expectHeldAtTop(page, heldNotice(page), "Chapter 4 of 5")
      await mendAndReload("mended")
    })

    await test.step("a file that can't be read holds the reload back the same way", async () => {
      await atRollbackPlan(page)
      fs.chmodSync(file, 0o000)
      try {
        await reload(app, page)
        await expectHeldAtTop(page, heldNotice(page), "Chapter 4 of 5")
      } finally {
        fs.chmodSync(file, 0o644)
      }
      await mendAndReload("readable")
    })
  })

  test("a heading that is gone gives the chapter's top, and a chapter that is gone the last one's", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const { app, page } = await open(launch, folder, "Chaptered runbook")

    await test.step("the heading is renamed: the top of chapter 4", async () => {
      await atRollbackPlan(page)
      save(folder, chaptered({ heading: "Undo plan" }))
      await reload(app, page)
      await expectHeldAtTop(page, trustPrompt(page), "Chapter 4 of 5")
      await trust(page)
      await expectChapterTop(page, "Chapter 4 of 5")
    })

    await test.step("chapters 4 and 5 are deleted while in 5: the top of chapter 3", async () => {
      await goToChapter(page, "Retire")
      await scrollPane(page, (await scrolled(page)) + 200)
      save(folder, chaptered({ chapters: 3 }))
      await reload(app, page)
      await expectHeldAtTop(page, trustPrompt(page), "Chapter 3 of 3")
      await trust(page)
      await expectChapterTop(page, "Chapter 3 of 3")
    })
  })

  test("only a reload keeps the place: closing or opening another runbook starts at chapter 1", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const other = written(testInfo.outputPath("unchaptered"), unchaptered())
    const { app, page } = await open(launch, folder, "Chaptered runbook")

    await test.step("File > Close Runbook, then opening it again, shows chapter 1", async () => {
      await atRollbackPlan(page)
      await clickMenuItem(app, ["File", "Close Runbook"])
      await expect(page.getByText("Open a runbook to get started.")).toBeVisible()
      await dialogPicks(app, folder)
      await clickMenuItem(app, ["File", "Open Runbook…"])
      await expect(barOf(page)).toContainText("Chapter 1 of 5")
    })

    await test.step("a place used by a reload is gone after another runbook is opened from the file manager", async () => {
      const rollback = await atRollbackPlan(page)
      await reload(app, page)
      await expectJustUnderTheBar(page, rollback)
      await openFileEvent(app, path.join(other, "runbook.mdx"))
      await expect(runbookHeading(page, "Unchaptered runbook")).toBeVisible()
      await openFileEvent(app, path.join(folder, "runbook.mdx"))
      await expect(runbookHeading(page, "Chaptered runbook")).toBeVisible()
      await expect(barOf(page)).toContainText("Chapter 1 of 5")
    })
  })

  test("a notice that goes by itself brings the place back, unless the person scrolled past it", async ({
    launch,
  }, testInfo) => {
    const { page, verify, heldFromVerify, ended } = await heldByStep(launch, testInfo)
    const rollback = headingOf(page, "Rollback plan")

    await test.step("waiting at the top: the step is at the top again once the script ends", async () => {
      await heldFromVerify("second")
      await ended()
      await expectJustUnderTheBar(page, verify)
      await expect(verify).toBeFocused()
    })

    await test.step("scrolled past the notice: the page stays where it is, with focus nowhere", async () => {
      await heldFromVerify("third")
      await scrollTo(page, rollback)
      await expect(heldNotice(page)).not.toBeInViewport()
      const before = await topOf(rollback)
      await ended()
      expect(Math.abs((await topOf(rollback)) - before)).toBeLessThanOrEqual(1)
      await expectNothingFocused(page)
    })
  })

  test("a notice that goes while a field has the focus leaves the page where it is", async ({
    launch,
  }, testInfo) => {
    const { page, heldFromVerify, ended } = await heldByStep(launch, testInfo, true)
    const field = frameOf(page, "who").getByRole("textbox")

    await heldFromVerify("second")
    await field.click()
    await expect(heldNotice(page)).toBeInViewport()
    await ended()
    await expect(field).toBeFocused()
    expect(await scrolled(page)).toBe(0)
    await field.blur()
    await nextFrame(page)
    expect(await scrolled(page)).toBe(0)
    await expectNothingFocused(page)
  })

  test("a notice that goes while Files covers the runbook keeps the place for when it is back", async ({
    launch,
  }, testInfo) => {
    const { page, verify, heldFromVerify, ended } = await heldByStep(launch, testInfo)
    const view = page.locator(".files-narrow-toggle")

    await heldFromVerify("second")
    await view.getByRole("button", { name: "Code" }).click()
    await expect(paneOf(page)).toBeHidden()
    await ended()
    await view.getByRole("button", { name: "Markdown" }).click()
    await expectJustUnderTheBar(page, verify)
  })

  test("with --watch, a reload soon after an update comes back to where the person has scrolled since", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const { app, page } = await launch({ args: ["--watch", folder] })
    await resizeMainWindow(app, 1024, 600)
    await trust(page)
    await atRollbackPlan(page)
    const verify = frameOf(page, "verify")

    save(folder, chaptered({ note: "second" }))
    await expect(page.getByText("The second draft.")).toBeAttached()
    await paneOf(page).hover()
    const on = (await topOf(verify)) - (await topOf(paneOf(page))) - (await barHeight(page)) - 8
    await page.mouse.wheel(0, on)
    await expectJustUnderTheBar(page, verify)
    await reload(app, page)
    await expect(barOf(page)).toContainText("Chapter 4 of 5")
    await expectJustUnderTheBar(page, verify)
    await expect(verify).toBeFocused()
  })

  test("a step that is gone, or hidden now, gives the chapter's top", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const { app, page } = await open(launch, folder, "Chaptered runbook")
    const restore = frameOf(page, "restore")

    const hidden = step(
      "restore",
      'command="echo restore" showWhenBlock={{ id: "outline", status: "success" }}',
    )
    for (const [what, edited] of [
      ["hidden", hidden],
      ["gone", "Nothing to restore."],
    ] as const)
      await test.step(`the step is ${what}`, async () => {
        save(folder, chaptered())
        await reload(app, page)
        if (await trustPrompt(page).isVisible()) await trust(page)
        await goToChapter(page, "Operate")
        await scrollTo(page, restore)
        save(folder, chaptered({ restore: edited }))
        await reload(app, page)
        await expectHeldAtTop(page, trustPrompt(page), "Chapter 4 of 5")
        await trust(page)
        await expect(restore).toBeHidden()
        await expectChapterTop(page, "Chapter 4 of 5")
      })
  })

  test("Files over the runbook in a narrow window: a reload comes back to where the runbook was", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const { app, page } = await open(launch, folder, "Chaptered runbook")
    const rollback = await atRollbackPlan(page)
    await page.locator(".files-narrow-toggle").getByRole("button", { name: "Code" }).click()
    await expect(paneOf(page)).toBeHidden()
    await reload(app, page)
    await expect(barOf(page)).toContainText("Chapter 4 of 5")
    await expectJustUnderTheBar(page, rollback)
    await expect(rollback).toBeFocused()
  })

  test("Enter held down across the reload runs nothing on the step that gets the focus", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const { app, page } = await open(launch, folder, "Chaptered runbook")
    const restore = frameOf(page, "restore")
    await goToChapter(page, "Operate")
    await scrollTo(page, restore)
    await page.keyboard.down("Enter")
    await reload(app, page)
    await expect(restore).toBeFocused()
    for (let repeat = 0; repeat < 5; repeat++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await nextFrame(page)
    await expect(restore).toBeFocused()
    await expect(restore).toHaveAttribute("data-status", "Idle")
  })

  test("Enter held down on the trust button goes to the place and runs nothing, though the generated files went and came back", async ({
    launch,
  }, testInfo) => {
    const restore = step("restore", 'command="echo made > $GENERATED_FILES/made.txt"')
    const folder = written(testInfo.outputPath("chaptered"), chaptered({ restore }))
    const { app, page } = await open(launch, folder, "Chaptered runbook")
    await resizeMainWindow(app, 1440, 800)
    const verify = frameOf(page, "verify")
    await goToChapter(page, "Operate")
    await frameOf(page, "restore").getByRole("button", { name: "Run", exact: true }).click()
    const files = page.getByRole("complementary", { name: "Files" })
    await expect(files.getByText("1 file generated", { exact: true })).toBeVisible()
    const label = await files
      .getByRole("button", { name: /^Copy full path/ })
      .getAttribute("aria-label")
    const generated = label?.replace(/^Copy full path: /, "") ?? ""
    expect(fs.readdirSync(generated)).toEqual(["made.txt"])
    await scrollTo(page, verify)

    save(folder, chaptered({ note: "second", restore }))
    await reload(app, page)
    await expectHeldAtTop(page, trustPrompt(page), "Chapter 4 of 5")
    await expect(files).toBeVisible()
    const away = testInfo.outputPath("made.txt")
    fs.renameSync(path.join(generated, "made.txt"), away)
    await expect(files).toBeHidden()
    fs.renameSync(away, path.join(generated, "made.txt"))
    await expect(files).toBeVisible()
    await expectHeldAtTop(page, trustPrompt(page), "Chapter 4 of 5")

    await page.getByRole("button", { name: "I trust this runbook" }).focus()
    await page.keyboard.down("Enter")
    await expect(trustPrompt(page)).toHaveCount(0)
    await expect(verify).toBeFocused()
    for (let repeat = 0; repeat < 5; repeat++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await expectJustUnderTheBar(page, verify)
    await expect(verify).toHaveAttribute("data-status", "Idle")
  })

  test("a new session, one switched back to, and the app started again all start at chapter 1", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const { app, page } = await open(launch, folder, "Chaptered runbook")
    const name = page.getByTestId("session-name")
    const first = await name.innerText()

    await test.step("Reset Session after a reload that came back", async () => {
      const rollback = await atRollbackPlan(page)
      await reload(app, page)
      await expectJustUnderTheBar(page, rollback)
      await runInMain(
        app,
        ({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("reset-session")?.click(),
        undefined,
      )
      await expect(name).not.toHaveText(first)
      await expect(barOf(page)).toContainText("Chapter 1 of 5")
    })

    await test.step("Switch Session, back to the one that was reloaded", async () => {
      await goToChapter(page, "Operate")
      await page.getByRole("button", { name: "Menu" }).click()
      await page.getByRole("menuitem", { name: "Switch Session…" }).click()
      await page
        .getByRole("dialog", { name: "Sessions" })
        .getByRole("button", { name: new RegExp(`^${first}`) })
        .click()
      await expect(name).toHaveText(first)
      await expect(barOf(page)).toContainText("Chapter 1 of 5")
    })

    await test.step("the app started again", async () => {
      await goToChapter(page, "Operate")
      await app.close()
      const again = await launch({ args: [folder] })
      await expect(again.page.getByTestId("session-name")).toHaveText(first)
      await expect(barOf(again.page)).toContainText("Chapter 1 of 5")
    })
  })

  test("with no chapters, a reload comes back to the heading or step, or the page's top", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("unchaptered"), unchaptered())
    const { app, page } = await open(launch, folder, "Unchaptered runbook")
    const heading = headingOf(page, "Start the server")

    await test.step("the last step, as near the top as the page scrolls", async () => {
      const stop = frameOf(page, "stop")
      await scrollPane(page, 1_000_000)
      await reload(app, page)
      await expect(stop).toBeFocused()
      await expect(stop).toBeInViewport()
      await expect
        .poll(() =>
          paneOf(page).evaluate((pane) =>
            Math.round(pane.scrollHeight - pane.clientHeight - pane.scrollTop),
          ),
        )
        .toBeLessThanOrEqual(1)
    })

    await test.step("a heading passed", async () => {
      await scrollTo(page, heading)
      await reload(app, page)
      await expectJustUnderTheBar(page, heading)
      await expect(heading).toBeFocused()
    })

    await test.step("the page's top stays the page's top", async () => {
      await scrollPane(page, 0)
      await reload(app, page)
      await expect(frameOf(page, "serve").getByRole("button", { name: "Run" })).toBeEnabled()
      await nextFrame(page)
      expect(await scrolled(page)).toBe(0)
      await expectNothingFocused(page)
    })

    await test.step("a heading that is gone gives the page's top", async () => {
      await scrollTo(page, heading)
      save(folder, unchaptered("Run the server"))
      await reload(app, page)
      await expect(trustPrompt(page)).toBeInViewport()
      await trust(page)
      await nextFrame(page)
      expect(await scrolled(page)).toBe(0)
    })

    await test.step("in instruction mode there is no notice, so an edit comes straight back to the place", async () => {
      await page.getByRole("button", { name: "Menu" }).click()
      await page.getByRole("menuitemcheckbox", { name: "Instruction mode" }).click()
      await expect(page.locator(".instruction-mode")).toBeVisible()
      await page.keyboard.press("Escape")
      const renamed = headingOf(page, "Run the server")
      await scrollTo(page, renamed)
      save(folder, `${unchaptered("Run the server")}\n\nOne more line.\n`)
      await reload(app, page)
      await expect(page.getByText("One more line.")).toBeAttached()
      await expect(trustPrompt(page)).toHaveCount(0)
      await expectJustUnderTheBar(page, renamed)
      await expect(renamed).toBeFocused()
    })
  })
})
