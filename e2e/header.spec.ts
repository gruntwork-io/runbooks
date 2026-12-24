import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page, TestInfo } from "@playwright/test"
import {
  clickMenuItem,
  copiedBy,
  expect,
  expectCleanRunbook,
  type Launched,
  sizeWindow,
  standInForClipboard,
  test,
  trust,
  zoomTo200,
} from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"

const NEXT = process.platform === "darwin" ? "Meta+j" : "Control+j"

const filler = (lines: number) =>
  Array.from({ length: lines }, (_, line) => `Line ${line + 1}.\n\n`).join("")

const command = (id: string, title: string, script = "true") =>
  `<Command id="${id}" title="${title}" command="${script}" />\n\n`

const FAILS_ONCE = "[ -f ran ] || { : > ran; exit 1; }"

const CHAPTERS = [
  "# Launch a new service\n\n",
  '<Chapter id="one" title="Prepare">\n\n',
  '<Inputs id="target" title="Target">\n\n```yaml\nvariables:\n  - name: Environment\n    type: string\n```\n\n</Inputs>\n\n',
  command("build", "Build"),
  "</Chapter>\n\n",
  '<Chapter id="two" title="Staging">\n\n',
  filler(30),
  command("manifests", "Staging manifests"),
  filler(30),
  command("flaky", "Flaky", FAILS_ONCE),
  command("slow", "Slow", "sleep 60"),
  "</Chapter>\n",
].join("")

const variables = Array.from(
  { length: 14 },
  (_, field) => `  - name: Field${field + 1}\n    type: string\n`,
).join("")

const FOLDED_AND_TALL = [
  "# Folded and tall\n\n",
  filler(20),
  "<details>\n<summary>More</summary>\n\n",
  command("folded", "Folded"),
  "</details>\n\n",
  filler(10),
  `<Inputs id="tall" title="Tall">\n\n\`\`\`yaml\nvariables:\n${variables}\`\`\`\n\n</Inputs>\n\n`,
  filler(30),
].join("")

async function opened(
  launch: (options: { args: ReadonlyArray<string> }) => Promise<Launched>,
  testInfo: TestInfo,
  content: string,
  { trusted = true, broken = false } = {},
) {
  const folder = testInfo.outputPath("header")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), content)
  const launched = await launch({ args: [folder] })
  if (broken) await expect(launched.page.locator("article.runbook")).toBeVisible()
  else await expectCleanRunbook(launched.page)
  if (trusted) await trust(launched.page)
  return launched
}

const banner = (page: Page) => page.getByRole("banner")
const next = (page: Page) => banner(page).getByRole("button", { name: /next step/i })
const count = (page: Page) => banner(page).getByTestId("runbook-progress-count").locator(".sr-only")
const failed = (page: Page) => banner(page).getByRole("button", { name: /^\d+ failed/ })
const frame = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const run = (page: Page, id: string) =>
  frame(page, id).getByRole("button", { name: "Run", exact: true })

const flashOf = (locator: Locator) =>
  locator.evaluate((element) =>
    JSON.stringify(
      element.getAnimations().flatMap((each) => (each.effect as KeyframeEffect).getKeyframes()),
    ),
  )

const holdsFocus = (locator: Locator) =>
  locator.evaluate(
    (element) => element !== document.activeElement && element.contains(document.activeElement),
  )

// The flash draws an outline of its own, so the ring is read once it has ended.
const ringOf = async (locator: Locator) => {
  await expect.poll(() => locator.evaluate((element) => element.getAnimations().length)).toBe(0)
  return locator.evaluate((element) => {
    const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(element)
    return { visible: element.matches(":focus-visible"), outlineStyle, outlineWidth, outlineOffset }
  })
}

const RING = { visible: true, outlineStyle: "solid", outlineWidth: "2px", outlineOffset: "-2px" }

const zoomTo = (app: ElectronApplication, factor: number) =>
  runInMain(
    app,
    ({ BrowserWindow }, by) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(by),
    factor,
  )

test.describe("Next step", () => {
  test("goes to the trust notice and trusts nothing, then to the middle of the next step, the same one again", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await opened(launch, testInfo, CHAPTERS, { trusted: false })
    await sizeWindow(app, page, 1280, 900)
    const notice = page.getByRole("region", { name: "Trust this runbook" })
    await page.locator(".app-main").evaluate((main) => (main.scrollTop = main.scrollHeight))
    await expect(notice).not.toBeInViewport()

    await page.keyboard.press(NEXT)
    await expect(notice).toBeFocused()
    await expect(notice).toBeInViewport()
    expect(await flashOf(notice)).toContain("--color-warning")
    expect(await ringOf(notice)).toEqual(RING)
    await expect(next(page)).toHaveAccessibleName("Next step: go to the trust notice")
    await page.keyboard.press("Tab")
    await expect.poll(() => holdsFocus(notice)).toBe(true)

    await trust(page)
    await page.getByRole("button", { name: "Submit" }).click()
    await run(page, "build").click()
    await expect(count(page)).toHaveText("2 of 5 steps done")
    const step = frame(page, "manifests")
    for (let press = 0; press < 2; press++) {
      await next(page).click()
      await expect(step).toBeFocused()
      expect(await flashOf(step)).toContain("--color-info")
      await expect
        .poll(() =>
          step.evaluate((element) => {
            const main = document.querySelector(".app-main")!.getBoundingClientRect()
            const { top, bottom } = element.getBoundingClientRect()
            return Math.abs((top + bottom) / 2 - (main.top + main.bottom) / 2)
          }),
        )
        .toBeLessThan(40)
    }
    await expect(banner(page).getByRole("status").filter({ hasText: "At step" })).toHaveText(
      "At step 3 of 5: Staging manifests",
    )
    expect((await banner(page).boundingBox())!.height).toBe(64)
    await page.keyboard.press("Tab")
    await expect.poll(() => holdsFocus(step)).toBe(true)
  })

  test("is ⌘J from a field too, once for a held key, running nothing, with a ring after the mouse in both themes", async ({
    launch,
  }, testInfo) => {
    const { page } = await opened(launch, testInfo, CHAPTERS)
    const field = page.getByRole("textbox", { name: /Environment/ })
    await field.fill("staging")
    const [modifier] = NEXT.split("+")
    await page.keyboard.down(modifier!)
    await page.keyboard.down("j")
    const target = frame(page, "target")
    await expect(target).toBeFocused()
    await field.focus()
    for (let repeat = 0; repeat < 10; repeat++) await page.keyboard.down("j")
    await page.keyboard.up("j")
    await page.keyboard.up(modifier!)
    await expect(field).toBeFocused()
    await expect(field).toHaveValue("staging")

    await next(page).focus()
    await page.keyboard.down("Enter")
    await expect(target).toBeFocused()
    for (let repeat = 0; repeat < 10; repeat++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await expect(count(page)).toHaveText("0 of 5 steps done")

    for (const theme of ["Light", "Dark"]) {
      await banner(page).getByRole("button", { name: "Menu" }).click()
      await page.getByRole("menuitemradio", { name: theme }).click()
      await expect(page.getByRole("menu")).toBeHidden()
      await page.locator(".runbook-body").click({ position: { x: 5, y: 5 } })
      await page.keyboard.press(NEXT)
      await expect(target).toBeFocused()
      expect(await ringOf(target)).toEqual(RING)
    }
    await page.locator(".runbook-body").click({ position: { x: 5, y: 5 } })
    await next(page).click()
    await expect(target).toBeFocused()
    expect((await ringOf(target)).visible).toBe(false)
  })

  test("does nothing while the palette, a menu or a dialog is open, and the palette's row goes to the step", async ({
    launch,
  }, testInfo) => {
    const { page } = await opened(launch, testInfo, CHAPTERS)
    const menu = banner(page).getByRole("button", { name: "Menu" })
    const target = frame(page, "target")
    const nothing = async () => {
      await page.keyboard.press(NEXT)
      await expect(target).not.toBeFocused()
      await page.keyboard.press("Escape")
    }

    await menu.click()
    await expect(page.getByRole("menu")).toBeVisible()
    await nothing()
    await expect(page.getByRole("menu")).toHaveCount(0)
    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k")
    const palette = page.getByRole("dialog", { name: "Command Palette" })
    await expect(palette.getByRole("combobox")).toBeFocused()
    await nothing()
    await expect(palette).toHaveCount(0)
    await menu.click()
    await page.getByRole("menuitem", { name: "Switch Session…" }).click()
    await expect(page.getByRole("dialog")).toBeVisible()
    await nothing()
    await expect(page.getByRole("dialog")).toHaveCount(0)

    await menu.click()
    await page.getByRole("menuitem", { name: /^Command Palette…/ }).click()
    await palette.getByRole("combobox").fill("next step")
    await page.keyboard.press("Enter")
    await expect(palette).toHaveCount(0)
    await expect(target).toBeFocused()
  })

  test("brings the runbook back from under the files", async ({ launch }, testInfo) => {
    const { app, page } = await opened(launch, testInfo, CHAPTERS)
    await sizeWindow(app, page, 1024, 600)
    await page.locator(".header-files").click()
    await expect(frame(page, "target")).toBeHidden()
    await page.keyboard.press(NEXT)
    await expect(frame(page, "target")).toBeFocused()
    await expect(frame(page, "target")).toBeInViewport()
  })

  test("opens what folds the step, and puts a step taller than the window at its top", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await opened(launch, testInfo, FOLDED_AND_TALL)
    await sizeWindow(app, page, 1024, 600)
    await page.locator(".runbook-body summary").click()
    await expect(frame(page, "folded")).toBeHidden()
    await page.keyboard.press(NEXT)
    await expect(frame(page, "folded")).toBeFocused()
    await expect(frame(page, "folded")).toBeInViewport()

    await run(page, "folded").click()
    await expect(count(page)).toHaveText("1 of 2 steps done")
    await next(page).click()
    const tall = frame(page, "tall")
    await expect(tall).toBeFocused()
    const under = () =>
      tall.evaluate((element) => {
        const main = document.querySelector(".app-main")!
        const scrollPadding = Number.parseFloat(getComputedStyle(main).scrollPaddingTop) || 0
        return (
          element.getBoundingClientRect().top - main.getBoundingClientRect().top - scrollPadding
        )
      })
    await expect.poll(async () => Math.abs(await under())).toBeLessThan(2)
  })

  test("keeps the place to come back to when it went to the trust notice after a reload", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await opened(
      launch,
      testInfo,
      `# Places\n\n${filler(30)}## Far down\n\n${filler(30)}${command("last", "Last")}`,
      { trusted: false },
    )
    const far = page.locator(".runbook-body").getByRole("heading", { name: "Far down" })
    await far.evaluate((heading) => heading.scrollIntoView({ block: "start" }))
    await expect(far).toBeInViewport()
    await clickMenuItem(app, ["View", "Reload"])
    const notice = page.getByRole("region", { name: "Trust this runbook" })
    await expect(notice).toBeInViewport()
    await page.keyboard.press(NEXT)
    await expect(notice).toBeFocused()
    await notice.getByRole("button", { name: "I trust this runbook" }).click()
    await expect(notice).toHaveCount(0)
    await expect(far).toBeInViewport()
  })
})

test.describe("what failed or runs", () => {
  test("is in the header from any chapter, goes there in red, and clears", async ({
    launch,
  }, testInfo) => {
    const { page } = await opened(launch, testInfo, CHAPTERS)
    const chapters = page.getByRole("navigation", { name: "Chapters", exact: true })
    const back = () => chapters.getByRole("button", { name: /^Previous chapter/ }).click()
    await chapters.getByRole("button", { name: /^Next chapter/ }).click()
    await run(page, "flaky").click()
    await expect(failed(page)).toHaveText("1 failed")
    await back()
    await failed(page).click()
    await expect(frame(page, "flaky")).toBeFocused()
    await expect(frame(page, "flaky")).toBeInViewport()
    expect(await flashOf(frame(page, "flaky"))).toContain("--color-destructive")
    await frame(page, "flaky")
      .getByRole("button", { name: /^(Run|Run again|Retry)$/ })
      .click()
    await expect(failed(page)).toHaveCount(0)

    await run(page, "slow").click()
    await back()
    const spinner = banner(page).locator(".progress-spinner")
    await expect(spinner).toBeVisible()
    await expect(count(page)).toHaveText("1 of 5 steps done, 1 running")
    await chapters.getByRole("button", { name: /^Next chapter/ }).click()
    await frame(page, "slow").getByRole("button", { name: "Stop" }).click()
    await expect(spinner).toHaveCount(0)
    await expect(failed(page)).toHaveCount(0)
  })

  test("leaves five stops of Tab before the page, and one for each problem", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await opened(
      launch,
      testInfo,
      `# Stops\n\n${command("flaky", "Flaky", FAILS_ONCE)}<Check id="missing" title="Missing" path="checks/missing.sh" />\n`,
      { broken: true },
    )
    await sizeWindow(app, page, 1280, 900)
    await run(page, "flaky").click()
    await expect(failed(page)).toBeVisible()
    const stops: string[] = []
    // Tab goes on from where the pointer last pressed.
    await banner(page).click({ position: { x: 2, y: 2 } })
    for (;;) {
      await page.keyboard.press("Tab")
      const stop = await page.evaluate(() => {
        const at = document.activeElement
        return at?.closest("header") ? (at.getAttribute("aria-label") ?? at.textContent) : null
      })
      if (stop === null || stops.includes(stop)) break
      stops.push(stop)
    }
    expect(stops).toEqual([
      "0 of 2 steps done. Show contents",
      "1 failed. Go to that step.",
      "1 can't run. Go to that step.",
      expect.stringMatching(/^Session /),
      "Go to next step: Flaky",
      "Show files",
      "Menu",
    ])
  })
})

test("the session menu works by keyboard, its commands as the palette's, and its name field under Menu where the button is gone", async ({
  launch,
}, testInfo) => {
  const { app, page } = await opened(launch, testInfo, `# Session\n\n${command("done", "Done")}`)
  await sizeWindow(app, page, 1280, 900)
  await runInMain(
    app,
    ({ shell }) => {
      shell.openPath = async (folder) => {
        Object.assign(globalThis, { openedFolder: folder })
        return ""
      }
    },
    undefined,
  )
  const openedFolder = () =>
    readFromMain(app, () => Reflect.get(globalThis, "openedFolder") as unknown, undefined)
  await standInForClipboard(page)
  const session = page.locator(".title-bar-session")
  const name = page.getByTestId("session-name")
  const field = page.getByRole("textbox", { name: "Session name" })
  const said = page.locator("[data-radix-popper-content-wrapper] [role=group]")
  const under = async (button: Locator) => {
    const [above, below] = [await button.boundingBox(), await field.boundingBox()]
    expect(below!.y).toBeGreaterThan(above!.y + above!.height)
    expect(below!.x).toBeLessThan(above!.x + above!.width)
    expect(below!.x + below!.width).toBeGreaterThan(above!.x)
  }
  const press = async (locator: Locator) => {
    await locator.focus()
    await page.keyboard.press("Enter")
  }
  const item = (label: string) => page.getByRole("menuitem", { name: label, exact: true })
  const fromSessionMenu = async (label: string) => {
    await press(session)
    await press(item(label))
  }
  const fromPalette = async (label: string) => {
    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k")
    await page.getByRole("combobox").fill(label)
    await press(page.getByRole("option", { name: label, exact: true }))
  }

  await fromSessionMenu("Rename Session")
  await expect(field).toBeFocused()
  await under(session)
  await page.keyboard.type("by-keyboard")
  await page.keyboard.press("Enter")
  await expect(session).toBeFocused()
  await expect(name).toHaveText("by-keyboard")

  for (const choose of [fromSessionMenu, fromPalette]) {
    const kept = await name.innerText()
    const copies: unknown[] = []
    for (const label of ["Copy Session Name", "Copy Session Folder Path", "Copy Runbook Path"]) {
      await page.evaluate(() => delete document.body.dataset["copied"])
      await choose(label)
      await expect(said).toHaveText("Copied")
      copies.push(await copiedBy(page))
      await page.keyboard.press("Escape")
      await expect(said).toHaveCount(0)
    }
    expect(copies).toEqual([
      kept,
      expect.stringContaining(path.join("sessions", "dirs")),
      expect.stringContaining(path.join("header", "runbook.mdx")),
    ])
    await runInMain(app, () => void Reflect.deleteProperty(globalThis, "openedFolder"), undefined)
    await choose("Open Session Folder")
    await expect.poll(openedFolder).toEqual(expect.stringContaining(path.join("sessions", "dirs")))
    expect(copies[1]).toContain(await openedFolder())
    await choose("Switch Session…")
    await expect(page.getByRole("dialog", { name: "Sessions" })).toBeVisible()
    await page.keyboard.press("Escape")
    const before = await name.innerText()
    await choose("Start New Session")
    await expect(name).not.toHaveText(before)
    const after = await name.innerText()
    await choose("Rename Session")
    await field.fill(`${after}-renamed`)
    await page.keyboard.press("Enter")
    await expect(name).toHaveText(`${after}-renamed`)
  }

  await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k")
  await page.getByRole("combobox").fill("reset")
  await expect(page.getByRole("option").first()).toHaveText("Start New Session")
  await page.keyboard.press("Escape")

  await sizeWindow(app, page, 1024, 600)
  await zoomTo200(app, page)
  await expect(session).toBeHidden()
  const menu = banner(page).getByRole("button", { name: "Menu" })
  await press(menu)
  await press(item("Rename Session"))
  await expect(field).toBeFocused()
  await under(menu)
  await page.keyboard.type("from-the-menu")
  await page.keyboard.press("Enter")
  await expect(menu).toBeFocused()
  await expect(name).toHaveText("from-the-menu")
  await fromPalette("Copy Runbook Path")
  await expect(said).toHaveText("Copied")
})

test("a right-click, or Shift+F10, on a path's row of the session menu offers both forms in its place, whole inside the window", async ({
  launch,
}, testInfo) => {
  const { app, page } = await opened(launch, testInfo, `# Session\n\n${command("done", "Done")}`)
  await sizeWindow(app, page, 1280, 900)
  await standInForClipboard(page)
  const session = page.locator(".title-bar-session")
  const menu = banner(page).getByRole("button", { name: "Menu" })
  const both = page.getByRole("menu", { name: "Copy path" })
  const said = page.locator("[data-radix-popper-content-wrapper] [role=group]")
  const item = (label: string) => page.getByRole("menuitem", { name: label, exact: true })
  const inPlaceUnder = async (button: Locator) => {
    await expect(item("Copy path")).toBeFocused()
    await expect(page.getByRole("menu")).toHaveCount(1)
    await expect(both).toBeInViewport({ ratio: 1 })
    const [above, below] = [await button.boundingBox(), await both.boundingBox()]
    const { innerHeight } = await page.evaluate(() => ({ innerHeight: window.innerHeight }))
    if (above!.y + above!.height + 4 + below!.height <= innerHeight)
      expect(below!.y).toBeGreaterThan(above!.y + above!.height)
  }

  await session.click()
  await item("Copy Runbook Path").click({ button: "right" })
  await inPlaceUnder(session)
  await item("Copy path quoted for a shell").click()
  await expect(said).toHaveText("Copied")
  await expect(session).toBeFocused()
  expect(await copiedBy(page)).toContain(path.join("header", "runbook.mdx"))

  await page.keyboard.press("Enter")
  await item("Copy Session Folder Path").focus()
  await page.keyboard.press("Shift+F10")
  await inPlaceUnder(session)
  await page.keyboard.press("Escape")
  await expect(session).toBeFocused()
  await page.keyboard.press("Enter")
  await item("Copy Session Folder Path").focus()
  await page.keyboard.press("Shift+F10")
  await page.keyboard.press("Enter")
  await expect(said).toHaveText("Copied")
  await expect(session).toBeFocused()
  expect(await copiedBy(page)).toContain(path.join("sessions", "dirs"))

  // The menu stays open while the window zooms until its button is gone.
  await sizeWindow(app, page, 1024, 600)
  for (const zoom of [2, 5]) {
    for (const way of ["right-click", "Shift+F10"]) {
      await session.click()
      await expect(item("Copy Runbook Path")).toBeVisible()
      await runInMain(
        app,
        ({ BrowserWindow }, factor) =>
          BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(factor),
        zoom,
      )
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(Math.floor(1024 / zoom))
      await expect(session).toBeHidden()
      if (way === "right-click") {
        await item("Copy Runbook Path").dispatchEvent("contextmenu")
      } else {
        await item("Copy Runbook Path").focus()
        await page.keyboard.press(way)
      }
      await inPlaceUnder(menu)
      await page.keyboard.press("Escape")
      await expect(menu).toBeFocused()
      await runInMain(
        app,
        ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(1),
        undefined,
      )
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1024)
    }
  }
})

const LONG_TITLE =
  "Rotate the carrier webhook signing key in every region, and then tell everyone so"

// In CSS px, but for `taken`: the window's own buttons, which don't zoom with the page.
const windowButtons = (page: Page) =>
  page.evaluate((mac) => {
    const zoom =
      Number(
        getComputedStyle(document.querySelector("header")!).getPropertyValue("--zoom-percent"),
      ) / 100
    const overlay = (
      navigator as Navigator & {
        windowControlsOverlay?: { visible: boolean; getTitlebarAreaRect(): DOMRect }
      }
    ).windowControlsOverlay
    if (overlay?.visible) {
      const { x, width } = overlay.getTitlebarAreaRect()
      const right = x + width
      return { left: x, right, taken: (window.innerWidth - right) * zoom }
    }
    return { left: mac ? 80 / zoom : 0, right: window.innerWidth, taken: 0 }
  }, process.platform === "darwin")

const layoutOf = (page: Page) =>
  page.evaluate(() => {
    const header = document.querySelector("header")!
    const parts = [
      ...header.querySelectorAll(
        ".app-logo, .title-bar-runbook-name, .progress-count, .title-bar-problem, .title-bar-session, .header-next, .header-menu",
      ),
    ]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => {
        const { left, top, right, bottom, width } = element.getBoundingClientRect()
        return {
          what: element.getAttribute("class")!.split(" ")[0]!,
          left,
          top,
          right,
          bottom,
          width,
        }
      })
    const overlaps: string[] = []
    for (const [index, one] of parts.entries())
      for (const other of parts.slice(index + 1))
        if (
          one.left < other.right - 0.5 &&
          other.left < one.right - 0.5 &&
          one.top < other.bottom - 0.5 &&
          other.top < one.bottom - 0.5
        )
          overlaps.push(`${one.what} over ${other.what}`)
    return {
      parts,
      overlaps,
      outside: parts
        .filter(({ left, right }) => left < 0 || right > window.innerWidth + 0.5)
        .map(({ what }) => what),
      height: header.getBoundingClientRect().height,
    }
  })

test("fits at every width and zoom, clear of the window's buttons, with Menu always there", async ({
  launch,
}, testInfo) => {
  const { app, page } = await opened(
    launch,
    testInfo,
    `---\ntitle: ${LONG_TITLE}\n---\n\n# Widths\n\n${command("done", "Done")}${command("flaky", "Flaky", FAILS_ONCE)}<Check id="missing" title="Missing" path="checks/missing.sh" />\n`,
    { broken: true },
  )
  await run(page, "done").click()
  await run(page, "flaky").click()
  await expect(failed(page)).toBeVisible()
  const pictures = process.env["HEADER_PICTURES"]
  const { taken } = await windowButtons(page)

  const picture = async (name: string, height: number) => {
    const png = await readFromMain(
      app,
      async ({ BrowserWindow }, rows) => {
        const [shown] = BrowserWindow.getAllWindows()
        const [width] = shown!.getContentSize()
        const image = await shown!.webContents.capturePage({
          x: 0,
          y: 0,
          width: width!,
          height: rows,
        })
        return image.toPNG().toString("base64")
      },
      height,
    )
    fs.writeFileSync(path.join(pictures!, `${name}.png`), Buffer.from(png, "base64"))
  }

  const check = async (width: number, percent = 100) => {
    await expect
      .poll(async () => Math.abs((await page.evaluate(() => window.innerWidth)) - width), {
        message: `a window ${width}px wide`,
      })
      .toBeLessThanOrEqual(2)
    await expect
      .poll(() =>
        banner(page).evaluate((header) =>
          Number(getComputedStyle(header).getPropertyValue("--zoom-percent")),
        ),
      )
      .toBeCloseTo(percent, -0.5)
    // Electron tells the page of the window's new size first, and then where its buttons are.
    await expect
      .poll(async () => Math.abs((await windowButtons(page)).taken - taken), {
        message: `the window's buttons where they are at ${width}px`,
      })
      .toBeLessThanOrEqual((2 * percent) / 100)
    const { parts, overlaps, outside, height } = await layoutOf(page)
    const buttons = await windowButtons(page)
    const at = `at ${width}px`
    expect.soft(overlaps, at).toEqual([])
    expect.soft(outside, at).toEqual([])
    expect
      .soft(
        [64, 88].some((each) => Math.abs(height - each) <= 1),
        `${at}: ${height}`,
      )
      .toBe(true)
    expect
      .soft(
        parts.map(({ what }) => what),
        at,
      )
      .toContain("header-menu")
    expect
      .soft(
        parts.map(({ what }) => what),
        at,
      )
      .toContain("title-bar-runbook-name")
    expect
      .soft(
        parts.filter(({ left, right }) => left < buttons.left - 0.5 || right > buttons.right + 0.5),
        at,
      )
      .toEqual([])
    const title = parts.find(({ what }) => what === "title-bar-runbook-name")!
    expect.soft(title.width, at).toBeGreaterThanOrEqual(47)
  }

  for (const width of [1440, 1280, 1200, 1100, 1024]) {
    await sizeWindow(app, page, width, 700)
    await check(width)
    if (pictures !== undefined)
      for (const theme of ["Light", "Dark"]) {
        await banner(page).getByRole("button", { name: "Menu" }).click()
        await page.getByRole("menuitemradio", { name: theme }).click()
        await expect(page.getByRole("menu")).toBeHidden()
        if (width === 1440 || width === 1024) await picture(`${width}-${theme}`, 90)
      }
  }
  for (const width of [950, 880, 820, 760, 711, 640, 592, 512, 480, 427, 380, 341, 313, 256, 205]) {
    await zoomTo(app, 1024 / width)
    await check(width, Math.round(102400 / width))
    if (pictures !== undefined && width === 205)
      for (const theme of ["Light", "Dark"]) {
        await banner(page).getByRole("button", { name: "Menu" }).click()
        await page.getByRole("menuitemradio", { name: theme }).click()
        await expect(page.getByRole("menu")).toBeHidden()
        // The window is 1024px of the screen's however far it is zoomed in.
        await picture(`narrowest-${theme}`, 600)
      }
  }
  for (const zoom of [0.8, 0.5]) {
    await zoomTo(app, zoom)
    await check(1024 / zoom, zoom * 100)
  }
  await banner(page).getByRole("button", { name: "Menu" }).click()
  await expect(page.getByRole("menu")).toBeVisible()
})

test("Next step, the failed count, Contents and a link put a step in one place, and bring it back from under the files", async ({
  launch,
}, testInfo) => {
  const { app, page } = await opened(
    launch,
    testInfo,
    [
      "# One place\n\n",
      '<Chapter title="Prepare">\n\nGo to [the flaky one](#flaky).\n\n</Chapter>\n\n',
      `<Chapter title="Build">\n\n${filler(30)}${command("flaky", "Flaky", "exit 1")}${filler(30)}</Chapter>\n`,
    ].join(""),
  )
  await sizeWindow(app, page, 1024, 600)
  const chapters = page.getByRole("navigation", { name: "Chapters", exact: true })
  const back = () => chapters.getByRole("button", { name: /^Previous chapter/ }).click()
  const files = () => page.locator(".header-files").click()
  const step = frame(page, "flaky")
  await chapters.getByRole("button", { name: /^Next chapter/ }).click()
  await run(page, "flaky").click()
  await expect(failed(page)).toHaveText("1 failed")

  const offCentre = () =>
    step.evaluate((element) => {
      const { top, bottom } = element.getBoundingClientRect()
      const bar = document.querySelector(".page-bar")!.getBoundingClientRect().bottom
      const pane = document.querySelector(".app-main")!.getBoundingClientRect().bottom
      return Math.abs(top - bar - 8 - (pane - bottom))
    })
  const landed = async (color: string) => {
    await expect(step).toBeFocused()
    expect(await flashOf(step)).toContain(color)
    await expect.poll(offCentre).toBeLessThanOrEqual(2)
    await expect(chapters).toContainText("Chapter 2 of 2")
    await expect(banner(page).getByRole("status").filter({ hasText: "At step" })).toHaveText(
      "At step 1 of 1: Flaky",
    )
  }
  const contents = async () => {
    await count(page).click()
    const over = page.locator(".contents-panel[data-over]")
    await over.getByRole("button", { name: /^Flaky/ }).click()
    await expect(over).toHaveCount(0)
  }

  await back()
  await page.getByRole("link", { name: "the flaky one" }).click()
  await landed("--color-info")
  for (const covered of [false, true])
    for (const [go, color] of [
      [() => page.keyboard.press(NEXT), "--color-info"],
      [() => failed(page).click(), "--color-destructive"],
      [contents, "--color-info"],
    ] as const) {
      await back()
      if (covered) {
        await files()
        await expect(step).toBeHidden()
      }
      await go()
      await landed(color)
    }
})
