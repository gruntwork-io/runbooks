import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, JSHandle, Locator, Page, TestInfo } from "@playwright/test"
import { resizeMainWindow, runInMain } from "./main-process.ts"
import {
  clickMenuItem,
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

const sentences = (count: number, about: string) =>
  Array.from(
    { length: count },
    (_, at) => `${about} ${at + 1} has words that wrap elsewhere in a narrower column.`,
  )

const RUNBOOK = [
  "# Launch a service",
  words(6, "Getting ready"),
  '<Command id="tools" title="Check the tools" command="echo ok" />',
  words(2, "Naming"),
  '<Inputs id="service">\n```yaml\nvariables:\n  - name: Owner\n    type: string\n```\n</Inputs>',
  words(2, "Writing"),
  '<Template id="staging" path="templates/app" />',
  words(5, "Waiting"),
  sentences(60, "Sentence").join(" "),
  words(3, "Looking"),
  '<Command id="far" title="A step far from the others" command="echo far" />',
  words(3, "Listing"),
  sentences(12, "- Item").join("\n"),
  ["| Setting | What it does |", "|---|---|", ...sentences(12, "| Name | Row")].join("\n"),
  ["```text", ...sentences(30, "Line"), "```"].join("\n"),
  words(3, "Drawing"),
  "![A wide drawing](./assets/wide.svg)",
  words(14, "Afterwards"),
].join("\n\n")

const TALL_CODE = [
  "# Launch a service",
  '<Command id="tools" title="Check the tools" command="echo ok" />',
  words(6, "Getting ready"),
  ["```text", ...sentences(90, "Line"), "```"].join("\n"),
  words(14, "Afterwards"),
].join("\n\n")

const TWO_STEPS = [
  "# Launch a service",
  '<Command id="first" title="The first step" command="echo first" />',
  words(2, "Between"),
  '<Command id="second" title="The second step" command="echo second" />',
  words(14, "Afterwards"),
].join("\n\n")

function written(testInfo: TestInfo, runbook: string): string {
  const folder = testInfo.outputPath("service")
  const template = path.join(folder, "templates", "app")
  fs.mkdirSync(template, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), runbook)
  fs.writeFileSync(
    path.join(template, "boilerplate.yml"),
    "variables:\n  - name: Name\n    type: string\n    default: alpha\n",
  )
  fs.writeFileSync(path.join(template, "app.yaml"), "name: {{ .Name }}\n")
  fs.mkdirSync(path.join(folder, "assets"), { recursive: true })
  fs.writeFileSync(
    path.join(folder, "assets", "wide.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="500"><rect width="1600" height="500" fill="gray"/></svg>',
  )
  return fs.realpathSync(folder)
}

async function opened(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  testInfo: TestInfo,
  width: number,
  runbook = RUNBOOK,
): Promise<Launched> {
  const launched = await launch({ args: [written(testInfo, runbook)] })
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

const textAtTop = (page: Page) =>
  page.evaluateHandle(() => {
    const pane = document.querySelector(".app-main")!
    const view = pane.getBoundingClientRect()
    const texts = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    for (let text = texts.nextNode(); text !== null; text = texts.nextNode()) {
      for (let at = 0; at < text.textContent!.length; at++) {
        if (/\s/.test(text.textContent![at]!)) continue
        range.setStart(text, at)
        range.setEnd(text, at + 1)
        const { top, bottom, height } = range.getBoundingClientRect()
        const middle = (top + bottom) / 2
        if (height > 0 && middle > view.top && top < view.bottom) return range
      }
    }
    throw new Error("no text is in view")
  })

const lineOfCode = (page: Page, start: string) =>
  page.evaluateHandle((wanted) => {
    const code = document.querySelector(".code-block pre")!
    const texts = document.createTreeWalker(code, NodeFilter.SHOW_TEXT)
    for (let text = texts.nextNode(); text !== null; text = texts.nextNode()) {
      const at = text.textContent!.indexOf(wanted)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(text, at)
      range.setEnd(text, at + 1)
      return range
    }
    throw new Error(`no line of code starts with ${wanted}`)
  }, start)

const textHeight = (text: JSHandle<Range>) =>
  text.evaluate(
    (range) =>
      range.getBoundingClientRect().top -
      document.querySelector(".app-main")!.getBoundingClientRect().top,
  )

async function firstPicture(page: Page, target: Locator | JSHandle<Range>) {
  const element = "elementHandle" in target ? await target.elementHandle() : target
  await page.evaluate((watched) => {
    const pane = document.querySelector(".app-main")!
    const split = document.querySelector(".files-split")!
    const from = split.getAttribute("data-files")
    const seen = new Promise<number>((done) => {
      const changes = new MutationObserver(() => {
        if (split.getAttribute("data-files") === from) return
        changes.disconnect()
        requestAnimationFrame(() =>
          done(
            (watched as Element | Range).getBoundingClientRect().top -
              pane.getBoundingClientRect().top,
          ),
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
      contents.on("did-navigate", () => late.clear())
      const send = contents.send.bind(contents)
      contents.send = (channel: string, message: string) => {
        const { requestId } = JSON.parse(message) as { requestId?: string }
        if (channel === "engine:to-page" && late.delete(String(requestId)))
          setTimeout(() => {
            if (!contents.isDestroyed()) send(channel, message)
          }, 3_000)
        else send(channel, message)
      }
    },
    request,
  )
}

const hideFiles = (page: Page) =>
  filesOf(page).getByRole("button", { name: "Hide files", exact: true }).click()
const showFiles = (page: Page) => page.locator(".header-files").click()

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
  await expect(frameOf(page, "staging")).toHaveAttribute("data-look", "done")
  await expect(frameOf(page, "staging")).not.toContainText("Checking what the template")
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
        await expect(frameOf(page, "tools")).toHaveAttribute("data-look", "done")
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

    test("as it is hidden and shown, after a step's menu opened with the mouse", async ({
      launch,
    }, testInfo) => {
      const { page } = await opened(launch, testInfo, width, TWO_STEPS)
      await showFiles(page)
      for (const id of ["first", "second"]) {
        await frameOf(page, id).getByRole("button", { name: "Run", exact: true }).click()
        await expect(frameOf(page, id)).toHaveAttribute("data-status", "Done")
        await expect(frameOf(page, id)).toHaveAttribute("data-look", "done")
      }
      const logs = frameOf(page, "first").getByRole("button", { name: "Download Logs" })
      await putAt(page, logs, 100)
      await expect(frameOf(page, "second").getByRole("button", { name: /^Run/ })).toBeInViewport({
        ratio: 1,
      })
      await logs.click()
      await expect(page.getByRole("menu")).toBeVisible()
      const { x, y } = (await paneOf(page).boundingBox())!
      await page.mouse.click(x + 5, y + 400)
      await expect(page.getByRole("menu")).toHaveCount(0)
      await staysPut(page, `${width}, a step's menu`, logs)
    })

    test("with what you used out of view, the text at the top keeps its height", async ({
      launch,
    }, testInfo) => {
      const { page } = await opened(launch, testInfo, width)
      await generate(page)
      const body = page.locator(".runbook-body")
      for (const [where, target, height] of [
        ["a long paragraph from above the view", body.getByText(/^Sentence 1 has/), -110],
        ["a step", frameOf(page, "far"), -4],
        ["a list", body.locator("ul").filter({ hasText: "Item 1 has" }), -90],
        ["a table", body.locator("table"), -130],
        ["a code block", body.locator("pre").filter({ hasText: "Line 1 has" }), -100],
        ["under a picture", body.getByRole("img", { name: "A wide drawing" }), -60],
      ] as const) {
        await putAt(page, target, height)
        const text = await textAtTop(page)
        for (const [name, press] of [
          ["hidden", hideFiles],
          ["shown", showFiles],
        ] as const) {
          const before = await textHeight(text)
          const drawn = await firstPicture(page, text)
          await press(page)
          const first = await drawn()
          await nextFrame(page)
          const settled = await textHeight(text)
          testInfo.annotations.push({
            type: "heights",
            description: `${where}, ${name}: ${before} ${first} ${settled}`,
          })
          expect.soft(Math.abs(first - before), `${where}: ${name}, first`).toBeLessThanOrEqual(1)
          expect.soft(Math.abs(settled - before), `${where}: ${name}`).toBeLessThanOrEqual(1)
        }
      }

      await paneOf(page).evaluate((pane) => {
        pane.scrollTop = 0
      })
      await nextFrame(page)
      for (const press of [hideFiles, showFiles]) {
        await press(page)
        await nextFrame(page)
        expect(await paneOf(page).evaluate((pane) => pane.scrollTop)).toBe(0)
      }
    })

    test("in a code block taller than the view, the line at the top keeps its height", async ({
      launch,
    }, testInfo) => {
      const { page } = await opened(launch, testInfo, width, TALL_CODE)
      await showFiles(page)
      const line = await lineOfCode(page, "Line 45 ")
      await paneOf(page).evaluate(
        (pane, by) => {
          pane.scrollTop += by
        },
        (await textHeight(line)) - 4,
      )
      await nextFrame(page)
      for (const [name, press] of [
        ["hidden", hideFiles],
        ["shown", showFiles],
      ] as const) {
        const before = await textHeight(line)
        const drawn = await firstPicture(page, line)
        await press(page)
        const first = await drawn()
        await nextFrame(page)
        const settled = await textHeight(line)
        testInfo.annotations.push({
          type: "heights",
          description: `${name}: ${before} ${first} ${settled}`,
        })
        expect.soft(Math.abs(first - before), `${name}, first picture`).toBeLessThanOrEqual(1)
        expect.soft(Math.abs(settled - before), name).toBeLessThanOrEqual(1)
      }
    })

    test("after a reload and scrolling on, Files is open at once and the text keeps its height as its files come", async ({
      launch,
    }, testInfo) => {
      const { app, page } = await opened(launch, testInfo, width)
      await generate(page)
      await putAt(page, page.getByText(/^Getting ready 2\./), 8)
      await answerLate(app, "GetGeneratedFiles")
      const loaded = page.waitForEvent("domcontentloaded")
      await clickMenuItem(app, ["View", "Reload"])
      await loaded
      const heading = runbookHeading(page, "Launch a service")
      await expect(heading).toBeFocused()
      await paneOf(page).hover()
      await page.mouse.wheel(0, 2600)
      let scrolled = -1
      await expect
        .poll(async () => {
          const before = scrolled
          scrolled = await paneOf(page).evaluate((pane) => pane.scrollTop)
          return scrolled > 1000 && scrolled === before
        })
        .toBe(true)
      await expect(filesOf(page)).toBeVisible()
      const files = filesOf(page).getByRole("treeitem")
      await expect(files).toHaveCount(0)
      const text = await textAtTop(page)
      const before = await textHeight(text)

      await expect(files.first()).toBeVisible({ timeout: 30_000 })
      await nextFrame(page)
      const settled = await textHeight(text)

      testInfo.annotations.push({
        type: "heights",
        description: `after a reload: ${before} ${settled}`,
      })
      expect(Math.abs(settled - before)).toBeLessThanOrEqual(1)
    })
  })
}
