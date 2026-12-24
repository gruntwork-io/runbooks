import fs from "node:fs"
import path from "node:path"
import type { Locator, Page, TestInfo } from "@playwright/test"
import {
  clickMenuItem,
  dragBy,
  expect,
  expectCleanRunbook,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  sizeWindow,
  test,
  trust,
  zoomTo200,
} from "./fixtures.ts"

const filler = (about: string, count: number) =>
  Array.from({ length: count }, (_, at) => `Line ${at + 1} about ${about}.`).join("\n\n")

const FIELD = [
  '<Inputs id="who">',
  "```yaml\nvariables:\n  - name: owner\n    type: string\n```",
  "</Inputs>",
].join("\n")

const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

const runbook = (note = "first") =>
  [
    "# Launch runbook",
    `The ${note} draft.`,
    FIELD,
    chapter("Plan", filler("the plan", 20)),
    chapter(
      "Operate",
      filler("operating", 14),
      "## Rollback plan",
      '<Command id="slow" title="The slow step" path="slow.sh" />',
      filler("the rollback", 30),
    ),
  ].join("\n\n")

const RELOADS_ONCE = "This runbook changed on disk. It reloads once this step stops running:"

const noticeOf = (page: Page, name: string) => page.getByRole("region", { name, exact: true })
const changedIn = (page: Page) => noticeOf(page, "Runbook changed")
const goneIn = (page: Page) => noticeOf(page, "This runbook's file is gone")
const heldIn = (page: Page) => noticeOf(page, "This runbook changed on disk")
const anyIn = (page: Page) => page.locator('[data-notice="file"]')
const paneOf = (page: Page) => page.locator(".app-main")
const barOf = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const rollbackIn = (page: Page) => page.getByRole("heading", { name: "Rollback plan" })
const contentsIconOf = (page: Page) =>
  page.getByRole("button", { name: "Show contents", exact: true })
const said = (page: Page, words: string) => page.getByRole("status").filter({ hasText: words })

function folderOf(testInfo: TestInfo, ...at: ReadonlyArray<string>): string {
  const folder = path.join(testInfo.outputPath("runbooks"), ...at)
  fs.mkdirSync(folder, { recursive: true })
  const real = fs.realpathSync(folder)
  fs.writeFileSync(path.join(real, "runbook.mdx"), runbook())
  fs.writeFileSync(
    path.join(real, "slow.sh"),
    `#!/bin/bash\nfor _ in $(seq 600); do [ -f "${goOf(testInfo)}" ] && exit 0; sleep 0.1; done\nexit 1\n`,
  )
  return real
}

const goOf = (testInfo: TestInfo) => testInfo.outputPath("go")

const save = (folder: string, note: string) =>
  fs.writeFileSync(path.join(folder, "runbook.mdx"), runbook(note))

async function open(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  folder: string,
  { width = 1024, height = 600 } = {},
): Promise<Launched> {
  const launched = await launch({ args: [folder] })
  await sizeWindow(launched.app, launched.page, width, height)
  await expectCleanRunbook(launched.page)
  await trust(launched.page)
  return launched
}

async function boxOf(target: Locator) {
  const box = await target.boundingBox()
  if (box === null) throw new Error("the element has no box")
  return { ...box, right: box.x + box.width, bottom: box.y + box.height }
}

const nextFrame = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
      }),
  )

/** In the last chapter, with "Rollback plan" under the chapter bar and room for a notice above it. */
async function atRollbackPlan(page: Page): Promise<Locator> {
  await barOf(page).getByRole("button", { name: "Next chapter: Operate" }).click()
  await expect(barOf(page)).toContainText("Chapter 2 of 2")
  const rollback = rollbackIn(page)
  const by = (await boxOf(rollback)).y - (await boxOf(barOf(page))).bottom - 160
  await paneOf(page).evaluate((pane, delta) => {
    pane.scrollTop += delta
  }, by)
  await nextFrame(page)
  await expect(rollback).toBeInViewport()
  return rollback
}

/** "Rollback plan" just under the chapter bar, which is the place a reload comes back to. */
async function placeAt(page: Page, rollback: Locator): Promise<void> {
  const by = (await boxOf(rollback)).y - (await boxOf(barOf(page))).bottom - 8
  await paneOf(page).evaluate((pane, delta) => {
    pane.scrollTop += delta
  }, by)
  await nextFrame(page)
}

async function expectAtPlace(page: Page, rollback: Locator): Promise<void> {
  await expect(barOf(page)).toContainText("Chapter 2 of 2")
  await expect
    .poll(async () => {
      const gap = Math.round((await boxOf(rollback)).y - (await boxOf(barOf(page))).bottom)
      return gap >= 0 && gap <= 16 ? "just under the bar" : gap
    })
    .toBe("just under the bar")
}

/** Runs what makes a notice come, change or go, and holds the target to the pixel it was at. */
async function staysPut(page: Page, target: Locator, change: () => Promise<unknown>) {
  const before = (await boxOf(target)).y
  await change()
  await nextFrame(page)
  expect(Math.abs((await boxOf(target)).y - before)).toBeLessThanOrEqual(1)
}

async function pressReload(page: Page, notice: Locator): Promise<void> {
  const loaded = page.waitForEvent("domcontentloaded")
  await notice.getByRole("button", { name: "Reload", exact: true }).click()
  await loaded
}

/** Each notice about the file that is drawn from now on, also one that goes again at once. */
async function noticesDrawn(page: Page): Promise<() => Promise<ReadonlyArray<string>>> {
  await page.evaluate(() => {
    const drawn: string[] = []
    Object.assign(window, { noticesDrawn: drawn })
    new MutationObserver((changes) => {
      for (const { addedNodes } of changes)
        for (const node of addedNodes) {
          const notice = node instanceof Element ? node.closest('[data-notice="file"]') : null
          if (notice !== null) drawn.push(notice.getAttribute("aria-label") ?? "")
        }
    }).observe(document.body, { childList: true, subtree: true })
  })
  return () => page.evaluate(() => Reflect.get(window, "noticesDrawn") as string[])
}

test.describe("The notice about the runbook's file", () => {
  test("a save shows above the page and moves nothing on it, an undo takes it away, × hides that save only, and Reload comes back to the place", async ({
    launch,
  }, testInfo) => {
    const folder = folderOf(testInfo)
    const { page } = await open(launch, folder, { width: 1440, height: 900 })
    const rollback = await atRollbackPlan(page)

    await test.step("a save shows within 2 seconds, above the page", async () => {
      await staysPut(page, rollback, async () => {
        save(folder, "second")
        await expect(changedIn(page)).toBeVisible({ timeout: 2_000 })
      })
      await expect(changedIn(page).locator("p")).toHaveText([
        "Runbook changed",
        "runbook.mdx was saved after this window read it. Reload to see the new version. You may be asked to trust it again, and steps that changed may start over.",
      ])
      expect((await boxOf(changedIn(page))).bottom).toBeLessThanOrEqual(
        (await boxOf(paneOf(page))).y,
      )
      await expect(said(page, "Runbook changed. runbook.mdx was saved after")).toHaveCount(1)
      await expect(page.getByText("The first draft.")).toBeAttached()
    })

    await test.step("the edit undone and saved takes it away, and a save with no edit shows nothing", async () => {
      await staysPut(page, rollback, async () => {
        save(folder, "first")
        await expect(changedIn(page)).toHaveCount(0)
      })
      const drawn = await noticesDrawn(page)
      save(folder, "first")
      await page.waitForTimeout(1_500)
      expect(await drawn()).toEqual([])
    })

    await test.step("so does a save by replacing the file with one of the same text", async () => {
      const drawn = await noticesDrawn(page)
      const written = testInfo.outputPath("written.mdx")
      fs.writeFileSync(written, runbook("first"))
      fs.renameSync(written, path.join(folder, "runbook.mdx"))
      await page.waitForTimeout(3_500)
      expect(await drawn()).toEqual([])
    })

    await test.step("the keyboard goes from the header to it, × hides it, and Tab goes on in view", async () => {
      const focusedBefore = await page.evaluate(() => document.activeElement?.className)
      save(folder, "third")
      await expect(changedIn(page)).toBeVisible()
      expect(await page.evaluate(() => document.activeElement?.className)).toBe(focusedBefore)
      const reload = changedIn(page).getByRole("button", { name: "Reload" })
      const last = page.locator(".app-header button:visible").last()
      await last.focus()
      await page.keyboard.press("Tab")
      const contents = page.getByRole("navigation", { name: "Contents", exact: true })
      await expect(contents.getByRole("button", { name: "Hide contents" })).toBeFocused()
      await page.keyboard.press("Tab")
      await expect(contents.locator("[data-key]:focus")).toHaveCount(1)
      await page.keyboard.press("Tab")
      await expect(reload).toBeFocused()
      await page.keyboard.press("Tab")
      await expect(changedIn(page).getByRole("button", { name: "Dismiss" })).toBeFocused()
      await staysPut(page, rollback, async () => {
        await page.keyboard.press("Enter")
        await expect(anyIn(page)).toHaveCount(0)
      })
      await expect(rollback).toBeFocused()
      await page.keyboard.press("Tab")
      await expect(page.locator(":focus")).toBeInViewport()
    })

    await test.step("the next save shows it again, and Reload reads it and comes back to the place", async () => {
      save(folder, "fourth")
      await expect(changedIn(page)).toBeVisible()
      await placeAt(page, rollback)
      await pressReload(page, changedIn(page))
      await expect(page.getByText("The fourth draft.")).toBeAttached()
      await expect(anyIn(page)).toHaveCount(0)
      expect(await paneOf(page).evaluate((pane) => pane.scrollTop)).toBe(0)
      await trust(page)
      await expectAtPlace(page, rollback)
    })

    for (const hidden of [false, true])
      await test.step(`a Reload that finds errors is held back until the edit is undone and saved, ${hidden ? "and × still hides the notice then" : "which takes the notice away"}`, async () => {
        fs.writeFileSync(path.join(folder, "runbook.mdx"), `${runbook("broken")}\n\n<Nope />`)
        await expect(changedIn(page)).toBeVisible()
        await pressReload(page, changedIn(page))
        await expect(heldIn(page)).toContainText("<Nope>")
        if (hidden) await heldIn(page).getByRole("button", { name: "Dismiss" }).click()
        const drawn = hidden ? await noticesDrawn(page) : undefined
        save(folder, "fourth")
        await expect(anyIn(page)).toHaveCount(0)
        if (drawn !== undefined) {
          await page.waitForTimeout(1_500)
          expect(await drawn()).toEqual([])
        }
        await expect(page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(0)
      })

    await test.step("the next edit shows as a change", async () => {
      save(folder, "fifth")
      await expect(changedIn(page)).toBeVisible()
    })
  })

  for (const [what, moved] of [
    ["the runbook's folder", ["team", "launch"]],
    ["the folder above it", ["team"]],
  ] as const)
    test(`${what} moved away says that the file is gone, and moved back takes that away, and a save after that shows`, async ({
      launch,
    }, testInfo) => {
      const folder = folderOf(testInfo, "team", "launch")
      const away = path.join(fs.realpathSync(testInfo.outputPath("runbooks")), ...moved)
      const { page } = await open(launch, folder)
      const rollback = await atRollbackPlan(page)
      await page.waitForTimeout(1_500)

      await staysPut(page, rollback, async () => {
        fs.renameSync(away, `${away}-elsewhere`)
        await expect(goneIn(page)).toBeVisible({ timeout: 5_000 })
      })
      await expect(goneIn(page).locator("p")).toHaveText([
        "This runbook's file is gone",
        `${path.join(folder, "runbook.mdx")} was moved or deleted. You're still seeing the version this window read. To keep this session, put the file back in the same place, unchanged. If you close the session first, open it again with Switch Session.`,
      ])
      await expect(goneIn(page).getByRole("button")).toHaveCount(1)
      const [notice, pane] = [await boxOf(goneIn(page)), await boxOf(paneOf(page))]
      expect(notice.y).toBeGreaterThanOrEqual((await boxOf(page.locator(".app-header"))).bottom)
      expect(notice.bottom).toBeLessThanOrEqual(pane.y)
      expect(notice.height).toBeLessThanOrEqual(200)

      await staysPut(page, rollback, async () => {
        fs.renameSync(`${away}-elsewhere`, away)
        await expect(goneIn(page)).toHaveCount(0, { timeout: 5_000 })
      })
      await expect(anyIn(page)).toHaveCount(0)
      save(folder, "second")
      await expect(changedIn(page)).toBeVisible()
    })

  test("a reload that waits for a running step keeps the place, says so above the page, and a save made meanwhile shows once the step ends, also after ×", async ({
    launch,
  }, testInfo) => {
    const folder = folderOf(testInfo)
    const { app, page } = await open(launch, folder)
    const slow = page.locator("#runbook-block-slow")

    const reloadWhileItRuns = async (first: string, second: string) => {
      fs.rmSync(goOf(testInfo), { force: true })
      const rollback = await atRollbackPlan(page)
      await slow.getByRole("button", { name: "Run", exact: true }).click()
      await expect(slow).toHaveAttribute("data-status", "Running")
      save(folder, first)
      await expect(changedIn(page)).toBeVisible()
      await placeAt(page, rollback)
      await pressReload(page, changedIn(page))
      await expect(heldIn(page).locator("p")).toHaveText(RELOADS_ONCE)
      await expect(heldIn(page).getByRole("listitem")).toHaveText(["slow"])
      await expectAtPlace(page, rollback)
      save(folder, second)
      await page.waitForTimeout(1_000)
    }

    await test.step("with the notice left alone", async () => {
      await reloadWhileItRuns("second", "third")
      await expect(heldIn(page)).toBeVisible()
      await expect(changedIn(page)).toHaveCount(0)
      fs.writeFileSync(goOf(testInfo), "")
      await expect(page.getByText("The second draft.")).toBeAttached()
      await expect(changedIn(page)).toBeVisible()
      await expect(heldIn(page)).toHaveCount(0)
    })

    await test.step("with the notice hidden: no other comes until the step ends", async () => {
      await pressReload(page, changedIn(page))
      await expect(page.getByText("The third draft.")).toBeAttached()
      await trust(page)
      await barOf(page).getByRole("button", { name: "Previous chapter: Plan" }).click()
      await reloadWhileItRuns("fourth", "fifth")
      await heldIn(page).getByRole("button", { name: "Dismiss" }).click()
      await expect(anyIn(page)).toHaveCount(0)
      const drawn = await noticesDrawn(page)
      save(folder, "sixth")
      await page.waitForTimeout(1_500)
      expect(await drawn()).toEqual([])
      fs.writeFileSync(goOf(testInfo), "")
      await expect(page.getByText("The fourth draft.")).toBeAttached()
      await expect(changedIn(page)).toBeVisible()
    })
    await clickMenuItem(app, ["File", "Close Runbook"])
  })

  test("a save while someone types in the runbook loses no letter and leaves the focus in the field, though Find's row is open under the notice", async ({
    launch,
  }, testInfo) => {
    const folder = folderOf(testInfo)
    const { app, page } = await open(launch, folder)
    const field = page.locator("#runbook-block-who").getByRole("textbox")
    const typed = "the launch team of the north region".repeat(3)
    await field.click()
    const typing = field.pressSequentially(typed, { delay: 20 })
    save(folder, "second")
    await expect(changedIn(page)).toBeVisible()
    await expect(field).toBeFocused()
    await typing
    await expect(field).toHaveValue(typed)
    await expect(field).toBeFocused()

    for (const [width, height] of [
      [1024, 600],
      [1440, 900],
    ] as const)
      await test.step(`Find's row at ${width}x${height}`, async () => {
        await sizeWindow(app, page, width, height)
        await clickMenuItem(app, ["Edit", "Find in Runbook…"])
        const find = page.getByRole("textbox", { name: "Find in runbook" })
        await expect(find).toBeFocused()
        const [notice, row] = [await boxOf(changedIn(page)), await boxOf(page.locator(".find-bar"))]
        expect(row.y).toBeGreaterThanOrEqual(notice.bottom)
        expect(row.bottom).toBeLessThanOrEqual((await boxOf(paneOf(page))).y)
        await find.fill("rollback")
        await page.keyboard.press("Escape")
        await expect(find).toHaveCount(0)
      })
    await changedIn(page).getByRole("button", { name: "Dismiss" }).click()
    await expect(anyIn(page)).toHaveCount(0)
  })

  test("beside Files the notice is as wide as the runbook, with Reload under the text of a narrow one, and under Files it is heard", async ({
    launch,
  }, testInfo) => {
    const folder = folderOf(testInfo)
    const { app, page } = await open(launch, folder, { width: 1280, height: 900 })
    await page.locator(".header-files").click()
    await page.waitForFunction(() => document.getAnimations().length === 0)
    const files = page.locator(".files-panel")
    const before = await boxOf(files)
    await dragBy(page, page.getByRole("separator", { name: "Resize the runbook" }), -1_000)
    save(folder, "second")
    await expect(changedIn(page)).toBeVisible()
    const [notice, reload, text, runbookBox] = [
      await boxOf(changedIn(page)),
      await boxOf(changedIn(page).getByRole("button", { name: "Reload" })),
      await boxOf(changedIn(page).locator(".session-notice-text")),
      await boxOf(page.locator("article.runbook")),
    ]
    expect(reload.y).toBeGreaterThanOrEqual(text.bottom)
    expect(reload.bottom).toBeLessThanOrEqual(notice.bottom)
    expect(Math.abs(notice.x - runbookBox.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(notice.right - runbookBox.right)).toBeLessThanOrEqual(1)
    expect((await boxOf(files)).height).toBeCloseTo(before.height, 0)

    await sizeWindow(app, page, 1024, 600)
    await page.locator(".header-files").click()
    await expect(paneOf(page)).toBeHidden()
    const words = said(page, "Runbook changed. runbook.mdx was saved after")
    save(folder, "first")
    await expect(words).toHaveCount(0)
    save(folder, "third")
    await expect(words).toHaveCount(1)
    await expect(changedIn(page)).toBeHidden()
    await page.getByRole("button", { name: "Back to runbook" }).click()
    await expect(changedIn(page)).toBeInViewport()
  })

  test("in a window lower than 450 px it is the first thing in the page, and leaves the page all the room under the header", async ({
    launch,
  }, testInfo) => {
    const folder = folderOf(testInfo)
    const { app, page } = await open(launch, folder)
    await zoomTo200(app, page)
    await barOf(page).getByRole("button", { name: "Next chapter: Operate" }).click()
    await paneOf(page).evaluate((pane) => {
      pane.scrollTop = pane.scrollHeight / 2
    })
    await nextFrame(page)
    const pane = await boxOf(paneOf(page))
    for (const [note, shown] of [
      ["second", 1],
      ["first", 0],
      ["second", 1],
    ] as const)
      await staysPut(page, rollbackIn(page), async () => {
        save(folder, note)
        await expect(changedIn(page)).toHaveCount(shown)
      })
    await expect(changedIn(page)).not.toBeInViewport()
    expect(await boxOf(paneOf(page))).toEqual(pane)
    await paneOf(page).evaluate((element) => {
      element.scrollTop = 0
    })
    await expect(changedIn(page)).toBeInViewport()
    expect((await boxOf(changedIn(page))).y).toBeLessThan((await boxOf(barOf(page))).y)
  })

  for (const [what, second, atEnd] of [
    ["the notice goes", false, false],
    ["a save made meanwhile takes its place", true, false],
    ["the notice goes at the page's end", false, true],
  ] as const)
    test(`a held reload that goes through and asks for trust moves nothing after the person scrolled, as ${what}`, async ({
      launch,
    }, testInfo) => {
      const folder = folderOf(testInfo)
      const { page } = await open(launch, folder)
      const rollback = await atRollbackPlan(page)
      const slow = page.locator("#runbook-block-slow")
      await slow.getByRole("button", { name: "Run", exact: true }).click()
      await expect(slow).toHaveAttribute("data-status", "Running")
      save(folder, "second")
      await expect(changedIn(page)).toBeVisible()
      await placeAt(page, rollback)
      await pressReload(page, changedIn(page))
      await expect(heldIn(page)).toBeVisible()
      await expectAtPlace(page, rollback)
      await paneOf(page).hover()
      await page.mouse.wheel(0, -40)
      await expect.poll(async () => (await boxOf(rollback)).y).toBeGreaterThan(200)
      if (atEnd)
        await paneOf(page).evaluate((pane) => {
          pane.scrollTop = pane.scrollHeight
        })
      await nextFrame(page)
      if (second) {
        save(folder, "third")
        await page.waitForTimeout(1_000)
      }
      const lastLine = page.getByText("Line 30 about the rollback.", { exact: true })
      const inView = atEnd ? lastLine : rollback
      await expect(inView).toBeInViewport()
      await staysPut(page, inView, async () => {
        fs.writeFileSync(goOf(testInfo), "")
        await expect(heldIn(page)).toHaveCount(0)
        await expect(page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(1)
        await expect(anyIn(page)).toHaveCount(second ? 1 : 0)
      })
    })

  test("a long list of errors scrolls in the notice, which is a third of the window high at most, with its buttons in view", async ({
    launch,
  }, testInfo) => {
    const folder = folderOf(testInfo)
    const { page } = await open(launch, folder)
    const errors = Array.from({ length: 30 }, (_, at) => `<Unknown${at} />`).join("\n\n")
    fs.writeFileSync(path.join(folder, "runbook.mdx"), `${runbook()}\n\n${errors}`)
    await pressReload(page, changedIn(page))
    const held = heldIn(page)
    await expect(held.getByRole("listitem")).toHaveCount(30)
    expect((await boxOf(held)).height).toBeLessThanOrEqual(200)
    await contentsIconOf(page).focus()
    await page.keyboard.press("Tab")
    await page.keyboard.press("End")
    await expect(held.getByRole("listitem").last()).toBeInViewport()
    await expect(held.getByRole("button", { name: "Reload" })).toBeInViewport({ ratio: 1 })
    await expect(held.getByRole("button", { name: "Dismiss" })).toBeInViewport({ ratio: 1 })
  })

  test("an undo moves nothing on a page whose last step made it taller after the last scroll", async ({
    launch,
  }, testInfo) => {
    const folder = folderOf(testInfo)
    const ending = (note: string) =>
      fs.writeFileSync(
        path.join(folder, "runbook.mdx"),
        [
          "# Launch runbook",
          `The ${note} draft.`,
          filler("the launch", 30),
          '<Command id="last" title="The last step" command="echo launched" />',
        ].join("\n\n"),
      )
    ending("first")
    const { page } = await open(launch, folder)
    const pane = paneOf(page)
    const last = page.locator("#runbook-block-last")
    ending("second")
    await expect(changedIn(page)).toBeVisible()
    const height = await pane.evaluate((each) => {
      each.scrollTop = each.scrollHeight
      return each.scrollHeight
    })
    await nextFrame(page)
    await staysPut(page, last, async () => {
      await last.getByRole("button", { name: "Run", exact: true }).click()
      await expect(last).toHaveAttribute("data-status", "Done")
    })
    expect(await pane.evaluate((each) => each.scrollHeight)).toBeGreaterThan(height + 20)

    await staysPut(page, last, async () => {
      ending("first")
      await expect(anyIn(page)).toHaveCount(0)
    })
  })

  test("a save shows nothing over another runbook's session, and shows once its own is on screen again", async ({
    launch,
    launchAgain,
  }, testInfo) => {
    const folder = folderOf(testInfo, "launch")
    const other = folderOf(testInfo, "other")
    fs.writeFileSync(path.join(other, "runbook.mdx"), "# Other runbook\n")
    const { app, page } = await open(launch, folder)
    const name = page.getByTestId("session-name")
    const own = (await name.textContent()) ?? ""
    await launchAgain([other])
    await expect(runbookHeading(page, "Other runbook")).toBeVisible()
    const drawn = await noticesDrawn(page)
    save(folder, "second")
    await page.waitForTimeout(1_500)
    expect(await drawn()).toEqual([])

    await clickMenuItem(app, ["File", "Switch Session…"])
    await page
      .getByRole("dialog", { name: "Sessions" })
      .locator(".sessions-row-open", { hasText: own })
      .click()
    await expect(name).toHaveText(own)
    await expect(changedIn(page)).toBeVisible()
    await expect(page.getByText("The first draft.")).toBeAttached()
  })
})
