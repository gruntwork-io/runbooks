import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page } from "@playwright/test"
import { resizeMainWindow, runInMain } from "./main-process.ts"
import {
  clickMenuItem,
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  test,
  trust,
  sizeWindow,
} from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const filler = (about: string, count: number) =>
  Array.from({ length: count }, (_, at) => `Line ${at + 1} about ${about}.`).join("\n\n")

const step = (id: string, command = `command="echo ${id}"`) =>
  `<Command id="${id}" title="The ${id} step" ${command} />`

const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

interface Edit {
  readonly note?: string
}

const chaptered = ({ note = "first" }: Edit = {}) =>
  [
    "# Chaptered runbook",
    `The ${note} draft.`,
    filler("the introduction", 6),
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
      "## Rollback plan",
      "Read the [rollback guide](https://example.com/rollback) first.",
      step("restore"),
      step("wait", 'path="wait.sh"'),
      filler("watching", 8),
      step("verify"),
      filler("after the rollback", 16),
    ),
    chapter("Retire", filler("retiring", 24)),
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

function written(folder: string, mdx: string): string {
  fs.mkdirSync(folder, { recursive: true })
  const real = fs.realpathSync(folder)
  fs.writeFileSync(path.join(real, "runbook.mdx"), mdx)
  fs.writeFileSync(
    path.join(real, "wait.sh"),
    `#!/bin/bash\nfor _ in $(seq 600); do sleep 0.1; done\nexit 1\n`,
  )
  return real
}

const save = (folder: string, mdx: string) =>
  fs.writeFileSync(path.join(folder, "runbook.mdx"), mdx)

const paneOf = (page: Page) => page.locator(".app-main")
const barOf = (page: Page) => page.getByRole("navigation", { name: "Chapters", exact: true })
const headingOf = (page: Page, name: string) =>
  page.locator(".runbook-body").getByRole("heading", { name, exact: true }).filter({
    visible: true,
  })
const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const trustPrompt = (page: Page) => page.getByRole("region", { name: "Trust this runbook" })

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

async function expectNothingFocused(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)
}

/** What makes a notice above the page go moves nothing on the screen. */
async function staysPut(page: Page, target: Locator, change: () => Promise<unknown>) {
  const before = await topOf(target)
  await change()
  await nextFrame(page)
  expect(Math.abs((await topOf(target)) - before)).toBeLessThanOrEqual(1)
}

async function reload(app: ElectronApplication, page: Page): Promise<void> {
  const loaded = page.waitForEvent("domcontentloaded")
  await clickMenuItem(app, ["View", "Reload"])
  await loaded
}

async function open(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  folder: string,
  heading: string,
): Promise<Launched> {
  const launched = await launch({ args: [folder] })
  await sizeWindow(launched.app, launched.page, 1024, 600)
  await expect(runbookHeading(launched.page, heading)).toBeVisible()
  await trust(launched.page)
  return launched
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
    await frameOf(page, "make").getByRole("button", seenAs("Run")).click()
    await expect(page.getByRole("complementary", { name: "Files" })).toBeVisible()
    await answerLate(app, "GetGeneratedFiles")
    await reloadsWithPanel(app, page, headingOf(page, "The target"))
  })

  test("the notice of a session come back to is behind the one about the file, and the next step stays where it is", async ({
    launch,
  }, testInfo) => {
    const folder = written(testInfo.outputPath("chaptered"), chaptered())
    const first = await open(launch, folder, "Chaptered runbook")
    const outline = frameOf(first.page, "outline")
    await outline.getByRole("button", seenAs("Run")).click()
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
      await expect(frameOf(page, "serve").getByRole("button", seenAs("Run"))).toBeEnabled()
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

test("an edit with many errors in a narrow column gives a notice at most a third of the window high", async ({
  launch,
}, testInfo) => {
  const folder = written(testInfo.outputPath("broken"), unchaptered())
  const { app, page } = await launch({ args: [folder] })
  await sizeWindow(app, page, 1024, 1000)
  await trust(page)
  // Narrow enough for the button to wrap, and not so low that the notice goes into the page.
  await runInMain(
    app,
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomLevel(4.3),
    undefined,
  )
  save(folder, Array.from({ length: 30 }, (_, at) => `<Nope${at} />`).join("\n\n"))
  const notice = page.locator(".runbook-column-notice > .session-notice")
  await notice.getByRole("button", { name: "Reload" }).click()
  await expect(notice.getByRole("listitem")).toHaveCount(30)
  await expect
    .poll(() => notice.evaluate((box) => box.getBoundingClientRect().height / window.innerHeight))
    .toBeLessThanOrEqual(1 / 3)
})
