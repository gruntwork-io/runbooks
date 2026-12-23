import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page, TestInfo } from "@playwright/test"
import { resizeMainWindow, runInMain } from "./main-process.ts"
import {
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"

const words = (count: number, about: string) =>
  Array.from(
    { length: count },
    (_, at) => `${about} ${at + 1}. ${"words that wrap again in a narrower column ".repeat(8)}`,
  ).join("\n\n")

const RUNBOOK = [
  "# Launch a service",
  words(6, "Getting ready"),
  '<Command id="tools" title="Check the tools" command="echo ok" />',
  words(2, "Naming"),
  '<Inputs id="service">\n```yaml\nvariables:\n  - name: Owner\n    type: string\n```\n</Inputs>',
  words(2, "Writing"),
  '<Template id="staging" path="templates/app" />',
  words(14, "Afterwards"),
].join("\n\n")

function written(testInfo: TestInfo): string {
  const folder = testInfo.outputPath("service")
  const template = path.join(folder, "templates", "app")
  fs.mkdirSync(template, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), RUNBOOK)
  fs.writeFileSync(
    path.join(template, "boilerplate.yml"),
    "variables:\n  - name: Name\n    type: string\n    default: alpha\n",
  )
  fs.writeFileSync(path.join(template, "app.yaml"), "name: {{ .Name }}\n")
  return fs.realpathSync(folder)
}

async function opened(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  testInfo: TestInfo,
  width: number,
): Promise<Launched> {
  const launched = await launch({ args: [written(testInfo)] })
  const { app, page } = launched
  await resizeMainWindow(app, width, 900)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
  await expect(runbookHeading(page, "Launch a service")).toBeVisible({ timeout: 60_000 })
  await trust(page)
  return launched
}

const paneOf = (page: Page) => page.locator(".app-main")
const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const filesOf = (page: Page) => page.getByRole("complementary", { name: "Files" })

const nextFrame = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
      }),
  )

async function heightOf(page: Page, target: Locator, edge: "top" | "bottom" = "top") {
  const [box, pane] = await Promise.all([target.boundingBox(), paneOf(page).boundingBox()])
  if (box === null || pane === null) throw new Error("the element has no box")
  return box.y + (edge === "bottom" ? box.height : 0) - pane.y
}

async function putAt(page: Page, target: Locator, height: number) {
  const by = (await heightOf(page, target)) - height
  await paneOf(page).evaluate((pane, delta) => {
    pane.scrollTop += delta
  }, by)
  await nextFrame(page)
}

async function firstPicture(page: Page, target: Locator): Promise<() => Promise<number>> {
  const element = await target.elementHandle()
  await page.evaluate((watched) => {
    const pane = document.querySelector(".app-main")!
    const split = document.querySelector(".files-split")!
    const from = split.getAttribute("data-files")
    const seen = new Promise<number>((done) => {
      const changes = new MutationObserver(() => {
        if (split.getAttribute("data-files") === from) return
        changes.disconnect()
        requestAnimationFrame(() =>
          done((watched as Element).getBoundingClientRect().top - pane.getBoundingClientRect().top),
        )
      })
      changes.observe(split, { attributeFilter: ["data-files"] })
    })
    Object.assign(globalThis, { firstPicture: seen })
  }, element)
  return () =>
    page.evaluate(() => (globalThis as unknown as { firstPicture: Promise<number> }).firstPicture)
}

async function stepBottomAsFilesOpens(page: Page, step: Locator) {
  const element = await step.elementHandle()
  await page.evaluate((watched) => {
    const pane = document.querySelector(".app-main")!
    const split = document.querySelector(".files-split")!
    const bottom = () =>
      (watched as Element).getBoundingClientRect().bottom - pane.getBoundingClientRect().top
    let before = bottom()
    const sample = () => {
      if (split.getAttribute("data-files") !== "hidden") return
      before = bottom()
      requestAnimationFrame(sample)
    }
    sample()
    const seen = new Promise<Opening>((done) => {
      const changes = new MutationObserver(() => {
        if (split.getAttribute("data-files") === "hidden") return
        changes.disconnect()
        requestAnimationFrame(() => done({ before, first: bottom() }))
      })
      changes.observe(split, { attributeFilter: ["data-files"] })
    })
    Object.assign(globalThis, { opening: seen })
  }, element)
  return () => page.evaluate(() => (globalThis as unknown as { opening: Promise<Opening> }).opening)
}

interface Opening {
  readonly before: number
  readonly first: number
}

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
      const send = contents.send.bind(contents)
      contents.send = (channel: string, message: string) => {
        const { requestId } = JSON.parse(message) as { requestId?: string }
        if (channel === "engine:to-page" && late.delete(String(requestId)))
          setTimeout(() => send(channel, message), 3_000)
        else send(channel, message)
      }
    },
    request,
  )
}

const hideFiles = (page: Page) => page.getByRole("button", { name: "Hide files workspace" }).click()
const showFiles = (page: Page) => page.getByRole("button", { name: "Show generated files" }).click()

async function staysPut(page: Page, what: string, target: Locator) {
  const before = await heightOf(page, target)
  for (const [name, press] of [
    ["hidden", hideFiles],
    ["shown", showFiles],
  ] as const) {
    const drawn = await firstPicture(page, target)
    await press(page)
    const first = await drawn()
    await nextFrame(page)
    const settled = await heightOf(page, target)
    expect.soft(Math.abs(first - before), `${what}: ${name}, first picture`).toBeLessThanOrEqual(1)
    expect.soft(Math.abs(settled - before), `${what}: ${name}`).toBeLessThanOrEqual(1)
  }
}

async function generate(page: Page) {
  await frameOf(page, "staging").getByRole("button", { name: "Generate", exact: true }).click()
  await expect(filesOf(page)).toBeVisible({ timeout: 30_000 })
  await expect(frameOf(page, "staging")).toHaveAttribute("data-status", "Done")
}

for (const width of [1440, 1280]) {
  test.describe(`at ${width} px, Files doesn't move what you were using`, () => {
    test("as it opens by itself for Generate", async ({ launch }, testInfo) => {
      const { app, page } = await opened(launch, testInfo, width)
      const step = frameOf(page, "staging")
      const button = step.getByRole("button", { name: "Generate", exact: true })
      await putAt(page, button, 400)
      // So the step has ended by the time Files opens, and only Files can move it.
      await answerLate(app, "GetGeneratedFiles")
      await button.click()
      await expect(step).toHaveAttribute("data-status", "Done")
      await expect(button).toHaveCount(0)
      await expect(filesOf(page)).toBeHidden()
      const bottom = await stepBottomAsFilesOpens(page, step)

      await expect(filesOf(page)).toBeVisible({ timeout: 30_000 })
      await nextFrame(page)

      const heights = { ...(await bottom()), settled: await heightOf(page, step, "bottom") }
      expect(Math.abs(heights.first - heights.before)).toBeLessThanOrEqual(1)
      expect(Math.abs(heights.settled - heights.before)).toBeLessThanOrEqual(1)
      expect(
        await page.evaluate(() => document.activeElement?.closest(".files-panel") ?? null),
      ).toBeNull()
    })

    test("as it is hidden and shown, after a button or a field", async ({ launch }, testInfo) => {
      const { page } = await opened(launch, testInfo, width)
      await generate(page)
      const run = frameOf(page, "tools").getByRole("button", { name: /^Run/ })
      for (const [where, height] of [
        ["middle", 400],
        ["lower part", 650],
      ] as const) {
        await putAt(page, run, height)
        await run.click()
        await expect(frameOf(page, "tools")).toHaveAttribute("data-status", "Done")
        await putAt(page, run, height)
        expect(Math.abs((await heightOf(page, run)) - height)).toBeLessThanOrEqual(1)
        await staysPut(page, `${width}, a button in the ${where}`, run)
      }

      const field = frameOf(page, "service").getByRole("textbox", { name: "Owner" })
      await putAt(page, field, 500)
      await field.click()
      await field.pressSequentially("team")
      await staysPut(page, `${width}, a field typed in`, field)

      await putAt(page, field, 400)
      await field.focus()
      await page.keyboard.press("Tab")
      await page.locator(":focus").evaluate((focused) => focused.setAttribute("data-reached", ""))
      await nextFrame(page)
      expect(await heightOf(page, page.locator("[data-reached]"))).toBeGreaterThan(0)
      await staysPut(page, `${width}, reached with Tab`, page.locator("[data-reached]"))
    })

    test("with what you used out of view, the scroll is left as it was", async ({
      launch,
    }, testInfo) => {
      const { page } = await opened(launch, testInfo, width)
      await generate(page)
      const tools = frameOf(page, "tools").getByRole("button", { name: "Run", exact: true })
      await putAt(page, tools, 400)
      await tools.click()
      await expect(frameOf(page, "tools")).toHaveAttribute("data-status", "Done")
      const top = page.getByText(/^Afterwards 1\./)
      await putAt(page, top, 60)
      const scrolled = () => paneOf(page).evaluate((pane) => pane.scrollTop)
      const before = { scroll: await scrolled(), text: await heightOf(page, top) }

      await hideFiles(page)
      await nextFrame(page)
      const hidden = { scroll: await scrolled(), text: await heightOf(page, top) }
      expect(hidden.scroll).toBe(before.scroll)
      await showFiles(page)
      await nextFrame(page)

      expect(await scrolled()).toBe(before.scroll)
      expect(Math.abs((await heightOf(page, top)) - before.text)).toBeLessThanOrEqual(1)
    })
  })
}
