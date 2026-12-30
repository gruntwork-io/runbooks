import fs from "node:fs"
import path from "node:path"
import type { Page, TestInfo } from "@playwright/test"
import { resizeMainWindow } from "./main-process.ts"
import { expect, type Launched, type LaunchOptions, test, trust } from "./fixtures.ts"
import { heightOf, nextFrame, paneOf, putAt } from "./heights.ts"

const words = (count: number, about: string) =>
  Array.from(
    { length: count },
    (_, at) => `${about} ${at + 1}. ${"words that wrap again in a narrower column ".repeat(8)}`,
  ).join("\n\n")

const TOOLS = `<Prerequisites id="tools" title="Tools this runbook needs">

\`\`\`yaml
tools:
  - name: runbooks-e2e-stand-in
    version: ">= 1"
  - name: runbooks-e2e-missing
    version: ">= 1"
    install: Install it with the package manager this computer has, and then check again.
\`\`\`

</Prerequisites>`

const command = (gate: string) =>
  `<Command id="run" title="Set up the service" command={\`${gate}echo done\`} />`

const TEMPLATE = '<Template id="service" title="Write the files" path="templates/service" />'

/** Shell that goes on once the test writes `file`. */
const until = (file: string) =>
  `i=0; while [ ! -e '${file}' ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done\n`

async function opened(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  testInfo: TestInfo,
  step: (gate: string) => string,
  { width = 1024, height = 600 } = {},
) {
  const root = testInfo.outputPath("place")
  const bin = path.join(root, "bin")
  const template = path.join(root, "templates", "service")
  for (const folder of [bin, template]) fs.mkdirSync(folder, { recursive: true })
  const gate = path.join(root, "go")
  fs.writeFileSync(
    path.join(bin, "runbooks-e2e-stand-in"),
    `#!/bin/sh\n${until(gate)}echo "version 1.0.0"\n`,
    { mode: 0o755 },
  )
  fs.writeFileSync(
    path.join(template, "boilerplate.yml"),
    "variables:\n  - name: Name\n    default: alpha\n",
  )
  fs.writeFileSync(path.join(template, "app.yaml"), "name: {{ .Name }}\n")
  const runbook = path.join(root, "runbook.mdx")
  const text = [
    "# Launch a service",
    words(8, "Getting ready"),
    step(until(gate)),
    words(12, "Afterwards"),
  ].join("\n\n")
  fs.writeFileSync(runbook, text)
  const { app, page } = await launch({
    args: [fs.realpathSync(root)],
    env: { PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}` },
  })
  await resizeMainWindow(app, width, height)
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
  await trust(page)
  return {
    page,
    release: () => fs.writeFileSync(gate, ""),
    save: () => fs.appendFileSync(runbook, "\n\nOne more line.\n"),
  }
}

const stepOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const rowOf = (page: Page, id: string) => stepOf(page, id).locator(".block-buttons")

/** The step's row of buttons as each frame was painted: a message sent from a frame is read after it. */
async function record(page: Page, id: string) {
  const recording = await page.evaluateHandle((block) => {
    const frames: Array<{
      readonly top: number
      readonly inWindow: number
      readonly look: string | null
      readonly files: boolean
      readonly line: { readonly top: number; readonly past: number } | undefined
    }> = []
    const channel = new MessageChannel()
    const next = () => requestAnimationFrame(() => channel.port2.postMessage(0))
    channel.port1.onmessage = () => {
      const pane = document.querySelector(".app-main")!.getBoundingClientRect()
      const step = document.getElementById(`runbook-block-${block}`)!
      const row = step.querySelector(".block-buttons")?.getBoundingClientRect()
      const line = step
        .querySelector(":scope > .block-result .block-result-line")
        ?.getBoundingClientRect()
      if (row !== undefined)
        frames.push({
          top: row.top - pane.top,
          inWindow: row.top,
          look: step.getAttribute("data-look"),
          files: document.querySelector(".files-split")!.getAttribute("data-files") !== "hidden",
          line: line && { top: line.top - pane.top, past: line.bottom - pane.bottom },
        })
      next()
    }
    next()
    return frames
  }, id)
  await nextFrame(page)
  return async () => {
    await nextFrame(page)
    return recording.jsonValue()
  }
}

/** The app keeps the browser's own anchoring off for as long as it holds a row. */
async function ended(page: Page, id: string, status: "success" | "fail") {
  await expect(stepOf(page, id)).toHaveAttribute(
    "data-status",
    status === "success" ? "Done" : "Failed",
  )
  await expect(stepOf(page, id)).not.toHaveAttribute("data-look", "running")
  await expect.poll(() => paneOf(page).evaluate((pane) => pane.style.overflowAnchor)).toBe("")
}

/** Counts the scroll places set from here on by script, which the wheel and the browser don't. */
async function placesSet(page: Page) {
  const count = await paneOf(page).evaluateHandle((pane) => {
    const set = { places: 0 }
    const own = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!
    Object.defineProperty(pane, "scrollTop", {
      get: () => own.get!.call(pane) as number,
      set: (to: number) => {
        set.places += 1
        own.set!.call(pane, to)
      },
    })
    return set
  })
  return () => count.evaluate((set) => set.places)
}

const scrollTopOf = (page: Page) => paneOf(page).evaluate((pane) => pane.scrollTop)

async function checkStaysThroughResult(page: Page, release: () => void, height: number) {
  const row = rowOf(page, "tools")
  await putAt(page, row, height)
  const read = await record(page, "tools")
  await row.getByRole("button", { name: "Check the tools", exact: true }).click()
  await expect(stepOf(page, "tools")).toHaveAttribute("data-look", "running")
  release()
  await ended(page, "tools", "fail")
  const frames = await read()

  const pressed = frames[0]!.top
  const drawn = frames.findIndex(
    (frame, at) => frames[at - 1]?.look === "running" && frame.look !== "running",
  )
  expect(drawn).toBeGreaterThan(0)
  const moved = (top: number) => Math.abs(top - pressed) > 1
  expect(frames.slice(0, drawn).filter((frame) => moved(frame.top))).toEqual([])
  // Higher only where the result line then ends at the page's bottom edge: by no more than it needs.
  expect(
    frames
      .slice(drawn)
      .filter(
        ({ top, line }) => moved(top) && !(top < pressed && Math.abs(line?.past ?? Infinity) <= 1),
      ),
  ).toEqual([])
  const rest = frames.at(-1)!
  expect(rest.top).toBeGreaterThanOrEqual(0)
  expect(rest.line?.top).toBeGreaterThanOrEqual(0)
  expect(rest.line?.past).toBeLessThanOrEqual(1)
}

test.describe("a step's row of buttons keeps its place", () => {
  for (const size of [
    { width: 1024, height: 600 },
    { width: 1440, height: 900 },
  ]) {
    test(`in the middle of a ${size.width}x${size.height} window, as the tools above it are sorted`, async ({
      launch,
    }, testInfo) => {
      const { page, release } = await opened(launch, testInfo, () => TOOLS, size)

      await checkStaysThroughResult(page, release, size.height / 2 - 100)
    })
  }

  test("near the bottom edge, moving up only as far as the result line needs", async ({
    launch,
  }, testInfo) => {
    const { page, release } = await opened(launch, testInfo, () => TOOLS)
    const row = rowOf(page, "tools")
    const tall = (await row.boundingBox())!.height
    const view = (await paneOf(page).boundingBox())!.height

    await checkStaysThroughResult(page, release, view - tall - 4)
  })

  test("but not for a person who scrolls while the step runs", async ({ launch }, testInfo) => {
    const { page, release } = await opened(launch, testInfo, command)
    const row = rowOf(page, "run")
    await putAt(page, row, 200)
    await row.getByRole("button", { name: "Run", exact: true }).click()
    await expect(stepOf(page, "run")).toHaveAttribute("data-look", "running")
    const from = await scrollTopOf(page)
    await paneOf(page).hover()
    await page.mouse.wheel(0, 60)
    await expect.poll(() => scrollTopOf(page)).toBe(from + 60)
    await nextFrame(page)
    const set = await placesSet(page)

    release()
    await ended(page, "run", "success")

    expect(await set()).toBe(0)
    expect(await scrollTopOf(page)).toBe(from + 60)
  })

  test("but not where it is partly out of view at the press", async ({ launch }, testInfo) => {
    const { page, release } = await opened(launch, testInfo, command)
    const row = rowOf(page, "run")
    const run = row.getByRole("button", { name: "Run", exact: true })
    await run.focus()
    await putAt(page, row, -8)
    expect(await heightOf(page, row)).toBeLessThan(0)
    const from = await scrollTopOf(page)
    const set = await placesSet(page)

    await page.keyboard.press("Enter")
    await expect(stepOf(page, "run")).toHaveAttribute("data-look", "running")
    release()
    await ended(page, "run", "success")

    expect(await set()).toBe(0)
    expect(await scrollTopOf(page)).toBe(from)
  })

  test("in the page as Files opens by itself for a Template's first write", async ({
    launch,
  }, testInfo) => {
    const { page } = await opened(launch, testInfo, () => TEMPLATE, { width: 1440, height: 900 })
    const row = rowOf(page, "service")
    await putAt(page, row, 300)
    const read = await record(page, "service")

    await row.getByRole("button", { name: "Generate", exact: true }).click()
    await ended(page, "service", "success")
    await expect(page.getByRole("complementary", { name: "Files" })).toBeVisible()
    const frames = await read()

    expect(frames.some((frame) => frame.files)).toBe(true)
    expect(frames.filter((frame) => Math.abs(frame.top - frames[0]!.top) > 1)).toEqual([])
  })

  test("in the window as the notice Runbook changed comes above the page", async ({
    launch,
  }, testInfo) => {
    const { page, release, save } = await opened(launch, testInfo, () => TOOLS)
    const row = rowOf(page, "tools")
    await putAt(page, row, 150)
    const read = await record(page, "tools")

    await row.getByRole("button", { name: "Check the tools", exact: true }).click()
    await expect(stepOf(page, "tools")).toHaveAttribute("data-look", "running")
    save()
    await expect(page.getByRole("region", { name: "Runbook changed" })).toBeVisible()
    release()
    await ended(page, "tools", "fail")
    const frames = await read()

    const [first, rest] = [frames[0]!, frames.at(-1)!]
    // The page itself came down under the notice.
    expect(rest.inWindow - rest.top).toBeGreaterThan(first.inWindow - first.top + 20)
    expect(frames.filter((frame) => Math.abs(frame.inWindow - first.inWindow) > 1)).toEqual([])
  })
})
