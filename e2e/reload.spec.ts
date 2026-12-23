import { execFileSync } from "node:child_process"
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
const barOf = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const shownChapter = (page: Page) => page.locator(".runbook-page:not([hidden])")
const headingOf = (page: Page, name: string) =>
  page.locator(".runbook-body").getByRole("heading", { name, exact: true }).filter({
    visible: true,
  })
const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const trustPrompt = (page: Page) => page.getByRole("region", { name: "Trust this runbook" })
const heldNotice = (page: Page) =>
  page.getByRole("region", { name: "This runbook changed on disk" })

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

/** As a person does, which ends the hold on the place that a reload came back to. */
async function wheelTo(page: Page, target: Locator): Promise<void> {
  await paneOf(page).hover()
  const by = (await topOf(target)) - (await topOf(paneOf(page))) - (await barHeight(page)) - 8
  await page.mouse.wheel(0, by)
  await expectJustUnderTheBar(page, target)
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
    .poll(async () => {
      const top = (await topOf(shownChapter(page))) - (await topOf(paneOf(page)))
      return Math.abs(Math.round(top - (await barHeight(page)) - 8))
    })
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

/** A reload held back says so above the page, which is back at its place meanwhile. */
async function expectHeldAbove(page: Page, place: Locator): Promise<void> {
  await expect(heldNotice(page)).toBeInViewport()
  expect(await topOf(heldNotice(page))).toBeLessThan(await topOf(paneOf(page)))
  await expect(barOf(page)).toContainText("Chapter 4 of 5")
  await expectJustUnderTheBar(page, place)
  await expect(place).toBeFocused()
}

/** What makes a notice above the page go moves nothing on the screen. */
async function staysPut(page: Page, target: Locator, change: () => Promise<unknown>) {
  const before = await topOf(target)
  await change()
  await nextFrame(page)
  expect(Math.abs((await topOf(target)) - before)).toBeLessThanOrEqual(1)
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
  const button = barOf(page).getByRole("button", { name: "Contents" })
  const listed = page.locator('.contents-panel [data-kind="chapter"]')
  await expect(button.or(listed).first()).toBeVisible()
  if (await button.isVisible()) {
    await button.click()
    await page.getByRole("menuitem", { name: new RegExp(title) }).click()
  } else await listed.filter({ hasText: title }).click()
  await expect(barOf(page)).toContainText(title)
  // The choice runs once the menu has closed, and would undo a scroll made before it.
  await expect(shownChapter(page)).toBeFocused()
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
    await expectHeldAbove(page, verify)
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

const words = (count: number) =>
  Array.from(
    { length: count },
    (_, at) => `Paragraph ${at + 1}. ${"words that wrap again in a narrower column ".repeat(8)}`,
  ).join("\n\n")

const panelled = (title: string, block: string) =>
  ["# Panel runbook", block, words(30), `## ${title}`, words(30)].join("\n\n")

// The panel opens when the engine answers, so a late answer is a panel that opens after the return.
async function answerLate(app: ElectronApplication, request: string): Promise<void> {
  await runInMain(
    app,
    ({ BrowserWindow }, tag) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents
      const late = new Set<string>()
      contents.ipc.on("engine:from-page", (_event, message: string) => {
        const read = JSON.parse(message) as { _tag: string; id: string; tag: string }
        if (read._tag === "Request" && read.tag === tag) late.add(String(read.id))
      })
      contents.on("did-navigate", () => late.clear())
      const send = contents.send.bind(contents)
      contents.send = (channel: string, message: string) => {
        const { requestId } = JSON.parse(message) as { requestId?: string }
        if (channel === "engine:to-page" && late.delete(String(requestId)))
          setTimeout(() => {
            if (!contents.isDestroyed()) send(channel, message)
          }, 1_000)
        else send(channel, message)
      }
    },
    request,
  )
}

async function offBy(page: Page, target: Locator): Promise<number> {
  await nextFrame(page)
  return Math.round((await topOf(target)) - (await topOf(paneOf(page))) - 8)
}

async function reloadsWithPanel(app: ElectronApplication, page: Page, heading: Locator) {
  const files = page.getByRole("complementary", { name: "Files" })
  const wrong: number[] = []
  for (let turn = 0; turn < 10; turn++) {
    await scrollTo(page, heading)
    await reload(app, page)
    await expect(heading).toBeFocused()
    await expect(files).toBeVisible()
    const off = await offBy(page, heading)
    if (Math.abs(off) > 8) wrong.push(off)
  }
  expect.soft(wrong, "reloads that lost the place, by how far").toEqual([])

  await scrollTo(page, heading)
  for (let turn = 0; turn < 5; turn++) {
    await reload(app, page)
    await expect(heading).toBeFocused()
  }
  await expect(files).toBeVisible()
  await expectJustUnderTheBar(page, heading)
}

test.describe("Reload keeps your place", () => {
  test("the Files panel opening for a generated file after the return doesn't lose the place", async ({
    launch,
  }, testInfo) => {
    const made = `<Command id="make" title="Make a file" command='echo made > "$GENERATED_FILES/made.txt"' />`
    const folder = written(testInfo.outputPath("panel"), panelled("The target", made))
    const { app, page } = await launch({ args: [folder] })
    await resizeMainWindow(app, 1280, 900)
    await trust(page)
    await frameOf(page, "make").getByRole("button", { name: "Run", exact: true }).click()
    await expect(page.getByRole("complementary", { name: "Files" })).toBeVisible()
    await answerLate(app, "GetGeneratedFiles")
    await reloadsWithPanel(app, page, headingOf(page, "The target"))
  })

  test("the Files panel opening for a cloned repository after the return doesn't lose the place", async ({
    launch,
  }, testInfo) => {
    const seed = testInfo.outputPath("seed")
    fs.mkdirSync(seed, { recursive: true })
    const bare = path.join(fs.realpathSync(testInfo.outputPath()), "infra.git")
    const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      execFileSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@example.com", ...args], {
        cwd,
        env: { ...process.env, ...env },
        stdio: "pipe",
      })
    git(seed, "init", "-q", "-b", "main")
    fs.writeFileSync(path.join(seed, "main.tf"), "# infra\n")
    git(seed, "add", ".")
    git(seed, "commit", "-q", "--no-gpg-sign", "-m", "init")
    git(seed, "clone", "-q", "--bare", seed, bare)

    const url = "https://git.example.com/acme/infra.git"
    const clone = `<GitClone id="infra" title="Clone" prefilledUrl="${url}" env={{ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file://${bare}.insteadOf", GIT_CONFIG_VALUE_0: "${url}" }} />`
    const folder = written(testInfo.outputPath("panel"), panelled("The target", clone))
    const { app, page } = await launch({
      args: [folder],
      cwd: fs.realpathSync(testInfo.outputPath()),
      env: { ...env, TERM_PROGRAM: "runbooks-e2e" },
    })
    await resizeMainWindow(app, 1280, 900)
    await trust(page)
    await frameOf(page, "infra").getByRole("button", { name: "Clone", exact: true }).click()
    await expect(frameOf(page, "infra")).toHaveAttribute("data-status", "Done")
    await expect(page.getByRole("complementary", { name: "Files" })).toBeVisible()
    await answerLate(app, "GetRepositories")
    await reloadsWithPanel(app, page, headingOf(page, "The target"))
  })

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
      await paneOf(page).dispatchEvent("wheel")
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
      await page.getByRole("button", { name: "Introduction", exact: true }).click()
      await expect(trustPrompt(page)).toBeInViewport()
      await page.getByRole("link", { name: "the sign-off" }).click()
      await expect(frameOf(page, "signoff")).toBeInViewport()
      await trustAndExpectTop()
    })

    await test.step("a reload held by a running step is back at the place at once, and stays there as the step ends and trust is asked for, and trusting leaves the page at the notice", async () => {
      await goToChapter(page, "Operate")
      await runningWait(page)
      await scrollTo(page, rollback)
      save(folder, chaptered({ note: "sixth" }))
      await reload(app, page)
      await expectHeldAbove(page, rollback)
      await staysPut(page, rollback, async () => {
        fs.writeFileSync(go, "")
        await expect(heldNotice(page)).toHaveCount(0)
        await expect(trustPrompt(page)).toHaveCount(1)
      })
      await expect(
        page.getByRole("status").filter({ hasText: "Make sure you trust this runbook" }),
      ).toHaveCount(1)
      await expect(rollback).toBeFocused()
      await expect(trustPrompt(page)).not.toBeInViewport()
      await trustAndExpectTop()
      await expect(page.locator(".trust-after")).toBeFocused()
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
      await expectHeldAbove(page, rollback)
      await mendAndReload("mended")
    })

    await test.step("a file that can't be read holds the reload back the same way", async () => {
      await atRollbackPlan(page)
      fs.chmodSync(file, 0o000)
      try {
        await reload(app, page)
        await expectHeldAbove(page, rollback)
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
      await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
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

  test("a held reload that goes through leaves the page where it is, at the place or where the person scrolled since", async ({
    launch,
  }, testInfo) => {
    const { page, verify, heldFromVerify, ended } = await heldByStep(launch, testInfo)
    const rollback = headingOf(page, "Rollback plan")

    await test.step("at the place: the step stays where it is once the script ends", async () => {
      await heldFromVerify("second")
      await staysPut(page, verify, ended)
      await expect(verify).toBeFocused()
    })

    await test.step("scrolled away: the page stays where it is, and the focus too", async () => {
      await heldFromVerify("third")
      await wheelTo(page, rollback)
      await expect(heldNotice(page)).toBeInViewport()
      await staysPut(page, rollback, ended)
      await expect(verify).toBeFocused()
    })
  })

  test("the notice of a session come back to is behind the one about the file, and the next step stays where it is", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const first = await open(launch, folder, "Chaptered runbook")
    const outline = frameOf(first.page, "outline")
    await outline.getByRole("button", { name: "Run", exact: true }).click()
    await expect(outline).toHaveAttribute("data-status", "Done")
    await first.app.close()

    const { app, page } = await launch({ args: [folder] })
    await resizeMainWindow(app, 1024, 600)
    const restore = frameOf(page, "restore")
    const titles = page.locator(".session-notice-title")
    await expect(restore).toBeFocused()
    await expect(titles).toHaveText("Resumed at your next step")
    await nextFrame(page)
    await staysPut(page, restore, async () => {
      save(folder, chaptered({ note: "second" }))
      await expect(titles).toHaveText("Runbook changed")
    })
    await staysPut(page, restore, async () => {
      save(folder, chaptered())
      await expect(titles).toHaveText("Resumed at your next step")
    })
    await expect(restore).toBeFocused()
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
    await heldFromVerify("second")
    // The running step's own frame gets shorter as it ends, so its top is what holds still.
    await staysPut(page, frameOf(page, "wait"), async () => {
      await page.locator(".header-files").click()
      await expect(paneOf(page)).toBeHidden()
      await ended()
      await page.getByRole("button", { name: "Back to runbook" }).click()
      await expect(verify).toBeInViewport()
    })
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
    await wheelTo(page, verify)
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
    await page.locator(".header-files").click()
    await expect(paneOf(page)).toBeHidden()
    await reload(app, page)
    await expect(barOf(page)).toContainText("Chapter 4 of 5")
    await expectJustUnderTheBar(page, rollback)
    await expect(rollback).toBeFocused()
  })

  test("the Menu's Reload is held back with the same notice while a step runs, and then comes back to the place with the keyboard on it, though Enter is held", async ({
    launch,
  }, testInfo) => {
    const go = testInfo.outputPath("go")
    const folder = written(testInfo.outputPath("chaptered"), chaptered(), go)
    const { page } = await open(launch, folder, "Chaptered runbook")
    const fromMenu = async () => {
      const loaded = page.waitForEvent("domcontentloaded")
      await page.getByRole("button", { name: "Menu", exact: true }).click()
      await page.getByRole("menuitem", { name: /^Reload/ }).focus()
      await page.keyboard.down("Enter")
      await loaded
    }
    const repeatThenRelease = async () => {
      for (let repeat = 0; repeat < 5; repeat++) await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      await nextFrame(page)
    }

    await goToChapter(page, "Operate")
    await runningWait(page)
    const verify = frameOf(page, "verify")
    await scrollTo(page, verify)
    save(folder, chaptered({ note: "second" }))
    await fromMenu()
    await expectHeldAbove(page, verify)
    await repeatThenRelease()
    await expect(verify).toHaveAttribute("data-status", "Idle")

    fs.writeFileSync(go, "")
    await expect(page.locator(".reload-held")).toHaveCount(0)
    await trust(page)
    const rollback = await atRollbackPlan(page)
    await fromMenu()
    await expect(rollback).toBeFocused()
    await repeatThenRelease()
    await expect(rollback).toBeFocused()
    await expectJustUnderTheBar(page, rollback)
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
    const title = await files
      .getByRole("button", { name: "Copy folder path", exact: true })
      .getAttribute("title")
    const generated = title?.replace(/^Copy folder path: /, "") ?? ""
    expect(fs.readdirSync(generated)).toEqual(["made.txt"])
    await scrollTo(page, verify)

    save(folder, chaptered({ note: "second", restore }))
    await reload(app, page)
    await expectHeldAtTop(page, trustPrompt(page), "Chapter 4 of 5")
    await expect(files).toBeVisible()
    const away = testInfo.outputPath("made.txt")
    fs.renameSync(path.join(generated, "made.txt"), away)
    await expect(files).toContainText("clone, show here")
    fs.renameSync(away, path.join(generated, "made.txt"))
    await expect(files).toContainText("made.txt")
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

    await test.step("Start New Session after a reload that came back", async () => {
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
        .locator(".sessions-row-open", { hasText: first })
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
      await paneOf(page).dispatchEvent("wheel")
      await scrollTo(page, heading)
      await reload(app, page)
      await expectJustUnderTheBar(page, heading)
      await expect(heading).toBeFocused()
    })

    await test.step("the page's top stays the page's top", async () => {
      await paneOf(page).dispatchEvent("wheel")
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

const parted = (note = "first") =>
  [
    "# Parted runbook",
    `The ${note} draft.`,
    filler("getting ready", 20),
    `<Command id="choose" title="Choose" command='echo "SIDE=left" >> "$RUNBOOK_OUTPUT"' outputs={["SIDE"]} />`,
    '<ShowWhen output="choose.SIDE" equals="left" whenUnknown="hide">',
    "## Only on the left",
    filler("the left side", 20),
    "</ShowWhen>",
    "<details>\n<summary>\nMore\n</summary>",
    "## Folded place",
    filler("what is folded", 20),
    "</details>",
    filler("the rest", 20),
  ].join("\n\n")

test.describe("Reload comes back to a heading in a part", () => {
  for (const args of [[], ["--watch"]]) {
    const way =
      args.length === 0 ? "as opened" : "with --watch, also after the runbook is read again"
    test(`one that a part shows, and one in a <details>, ${way}`, async ({ launch }, testInfo) => {
      const folder = written(testInfo.outputPath("parted"), parted())
      const { app, page } = await launch({ args: [...args, folder] })
      await resizeMainWindow(app, 1024, 600)
      await expect(runbookHeading(page, "Parted runbook")).toBeVisible()
      await trust(page)
      await frameOf(page, "choose").getByRole("button", { name: "Run", exact: true }).click()
      const left = headingOf(page, "Only on the left")
      await expect(left).toBeAttached()

      await scrollTo(page, left)
      await reload(app, page)
      await expectJustUnderTheBar(page, left)
      await expect(left).toBeFocused()

      if (args.length > 0) {
        save(folder, parted("second"))
        await expect(page.getByText("The second draft.")).toBeAttached()
        await expect(trustPrompt(page)).toHaveCount(0)
        await paneOf(page).dispatchEvent("wheel")
        await scrollTo(page, left)
        await reload(app, page)
        await expectJustUnderTheBar(page, left)
        await expect(left).toBeFocused()
      }

      await paneOf(page).dispatchEvent("wheel")
      await page.getByText("More", { exact: true }).click()
      const folded = headingOf(page, "Folded place")
      await scrollTo(page, folded)
      await reload(app, page)
      await expectJustUnderTheBar(page, folded)
      await expect(folded).toBeFocused()
    })
  }
})

const releaseSteps = (note: string, ...steps: ReadonlyArray<string>) =>
  ["# Release runbook", `The ${note} draft.`, ...steps].join("\n\n")

const unclosed = (id: string) => step(id).replace(" />", "")

test.describe("A held reload that waits to be asked for", () => {
  const NEW_VERSION = "This runbook changed on disk, but the new version has"
  const EARLIER = "You're still seeing the earlier version."

  const reloadButton = (page: Page) =>
    heldNotice(page).getByRole("button", { name: "Reload", exact: true })

  const pressReload = async (page: Page) => {
    const loaded = page.waitForEvent("domcontentloaded")
    await reloadButton(page).click()
    await loaded
  }

  test("says to fix the errors and reload, keeps saying it after a mending save, and reloads from its button", async ({
    launch,
  }, testInfo) => {
    const folder = written(
      testInfo.outputPath("release"),
      releaseSteps("first", step("tag"), step("publish")),
    )
    const { app, page } = await open(launch, folder, "Release runbook")

    save(folder, releaseSteps("broken", unclosed("tag"), step("publish")))
    await reload(app, page)
    await expect(heldNotice(page).locator("p")).toHaveText(
      `${NEW_VERSION} an error. ${EARLIER} Fix this, then reload:`,
    )
    await expect(heldNotice(page).getByRole("listitem")).toHaveText([/^Line \d+: /])
    await expect(reloadButton(page)).toBeVisible()

    save(folder, releaseSteps("mended", step("tag"), step("publish")))
    await page.waitForTimeout(10_000)
    await expect(heldNotice(page)).toBeVisible()
    await expect(page.getByText("The first draft.")).toBeVisible()

    await pressReload(page)
    await expect(page.getByText("The mended draft.")).toBeVisible()
    await expect(heldNotice(page)).toHaveCount(0)

    await test.step("with one of two errors mended, the notice keeps the one left", async () => {
      await trust(page)
      save(folder, releaseSteps("twice broken", "<Nope />", "<Neither />"))
      await reload(app, page)
      await expect(heldNotice(page).locator("p")).toHaveText(
        `${NEW_VERSION} errors. ${EARLIER} Fix these, then reload:`,
      )
      await expect(heldNotice(page).getByRole("listitem")).toHaveText([/Nope/, /Neither/])

      save(folder, releaseSteps("once broken", step("tag"), "<Neither />"))
      await pressReload(page)
      await expect(heldNotice(page).getByRole("listitem")).toHaveText([/Neither/])
      await expect(heldNotice(page).locator("p")).toHaveText(
        `${NEW_VERSION} an error. ${EARLIER} Fix this, then reload:`,
      )
      await expect(page.getByText("The mended draft.")).toBeVisible()
    })
  })

  test("Enter held down on its button reloads once, before the page is back and after", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("release"), releaseSteps("first", step("tag")))
    const { app, page } = await open(launch, folder, "Release runbook")
    save(folder, releaseSteps("broken", unclosed("tag")))
    await reload(app, page)

    const holdEnterOnReload = async () => {
      await page.evaluate(() => {
        sessionStorage.setItem("pressed", "0")
        document.addEventListener("click", () => {
          sessionStorage.setItem("pressed", String(Number(sessionStorage.getItem("pressed")) + 1))
        })
      })
      await reloadButton(page).focus()
      const loaded = page.waitForEvent("domcontentloaded")
      await page.keyboard.down("Enter")
      for (let repeat = 0; repeat < 5; repeat++) await page.keyboard.down("Enter")
      await loaded
    }
    const repeatThenRelease = async () => {
      for (let repeat = 0; repeat < 5; repeat++) await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      await nextFrame(page)
      expect(await page.evaluate(() => sessionStorage.getItem("pressed"))).toBe("1")
    }

    await holdEnterOnReload()
    await expect(heldNotice(page)).toBeVisible()
    await repeatThenRelease()

    save(folder, releaseSteps("mended", step("tag")))
    await holdEnterOnReload()
    await expect(trustPrompt(page)).toBeVisible()
    await repeatThenRelease()
    await expect(trustPrompt(page)).toBeVisible()
  })

  test("waits for a running step with no button, and shows the new version once the step ends", async ({
    launch,
  }, testInfo) => {
    const go = testInfo.outputPath("go")
    const slow = step("wait", 'path="wait.sh"')
    const folder = written(testInfo.outputPath("release"), releaseSteps("first", slow), go)
    const { app, page } = await open(launch, folder, "Release runbook")
    await runningWait(page)

    save(folder, releaseSteps("second", slow))
    await reload(app, page)
    await expect(heldNotice(page).locator("p")).toHaveText(
      "This runbook changed on disk. It reloads once this step stops running:",
    )
    await expect(heldNotice(page).getByRole("listitem")).toHaveText(["wait"])
    await expect(heldNotice(page).getByRole("button", { name: "Reload" })).toHaveCount(0)

    fs.writeFileSync(go, "")
    await expect(page.getByText("The second draft.")).toBeVisible()
    await expect(heldNotice(page)).toHaveCount(0)
  })

  test("a mistake inside one step holds nothing back: the runbook reloads and lists it", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("release"), releaseSteps("first", step("tag")))
    const { app, page } = await open(launch, folder, "Release runbook")

    save(folder, releaseSteps("second", step("tag", "")))
    await reload(app, page)
    await expect(page.getByText("The second draft.")).toBeVisible()
    await expect(heldNotice(page)).toHaveCount(0)
    await expect(page.locator(".issues-errors")).toHaveText("1 error")
  })
})
