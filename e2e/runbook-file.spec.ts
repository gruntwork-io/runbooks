import fs from "node:fs"
import path from "node:path"
import type { Locator, Page, TestInfo } from "@playwright/test"
import {
  dragBy,
  expect,
  expectCleanRunbook,
  type Launched,
  type LaunchOptions,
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

const noticeOf = (page: Page, name: string) => page.getByRole("region", { name, exact: true })
const changedIn = (page: Page) => noticeOf(page, "Runbook changed")
const anyIn = (page: Page) => page.locator('[data-notice="file"]')
const paneOf = (page: Page) => page.locator(".app-main")
const barOf = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const rollbackIn = (page: Page) => page.getByRole("heading", { name: "Rollback plan" })
const said = (page: Page, words: string) => page.getByRole("status").filter({ hasText: words })

function folderOf(testInfo: TestInfo): string {
  const folder = testInfo.outputPath("runbooks")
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

/** Runs what makes a notice come, change or go, and holds the target to the pixel it was at. */
async function staysPut(page: Page, target: Locator, change: () => Promise<unknown>) {
  const before = (await boxOf(target)).y
  await change()
  await nextFrame(page)
  expect(Math.abs((await boxOf(target)).y - before)).toBeLessThanOrEqual(1)
}

test.describe("The notice about the runbook's file", () => {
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
})
