import fs from "node:fs"
import path from "node:path"
import type { CDPSession, ElectronApplication, Locator, Page, TestInfo } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  type Launched,
  type LaunchOptions,
  sizeWindow,
  test,
  trust,
} from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"
import { guestUrls, inGuest } from "./webview-guests.ts"
import { seenAs } from "./seenAs.ts"

interface Opened extends Launched {
  /** The steps whose scripts have run, in order. */
  readonly ran: () => ReadonlyArray<string>
}

const SITE_BLOCK = '<Iframe id="site" src="./assets/site/index.html" title="Site" height={260} />'
const SITE = `<!doctype html><title>Site</title><p>A page of its own.</p>
<script>addEventListener("mousedown", () => { window.presses = (window.presses ?? 0) + 1 }, true)</script>`

async function opened(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  testInfo: TestInfo,
  more = "",
): Promise<Opened> {
  const folder = testInfo.outputPath("menus")
  const log = testInfo.outputPath("ran.log")
  const step = (id: string) =>
    `<Command id="${id}" title="Step ${id}" command='echo ${id} >> "${log}"; echo "said by ${id}"' />`
  fs.mkdirSync(path.join(folder, "assets", "site"), { recursive: true })
  fs.writeFileSync(path.join(folder, "assets", "site", "index.html"), SITE)
  fs.writeFileSync(
    path.join(folder, "runbook.mdx"),
    [
      "# Menus",
      step("a"),
      "Some words between the steps.",
      step("b"),
      '<Inputs id="named">\n\n```yaml\nvariables:\n  - name: Name\n    type: string\n  - name: Regions\n    type: list\n    x-options: [us-east-1, eu-west-1, ap-south-1]\n```\n\n</Inputs>',
      more,
    ].join("\n\n"),
  )
  const launched = await launch({ args: [folder], cwd: path.dirname(folder) })
  await expectCleanRunbook(launched.page, { timeout: 60_000 })
  await sizeWindow(launched.app, launched.page, 1152, 1000)
  await trust(launched.page)
  const { page } = launched
  await runOf(page, "a").click()
  await expect(blockOf(page, "a")).toHaveAttribute("data-status", "Done")
  await expect(blockOf(page, "a")).toHaveAttribute("data-look", "done")
  return {
    ...launched,
    ran: () => fs.readFileSync(log, "utf8").trim().split("\n").slice(1),
  }
}

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)
const runOf = (page: Page, id: string) => blockOf(page, id).getByRole("button", seenAs("Run"))
const headerMenu = (page: Page) => page.getByRole("button", { name: "Menu", exact: true })
const sessionMenu = (page: Page) => page.locator(".title-bar-session")
const logsMenu = (page: Page) => blockOf(page, "a").getByRole("button", { name: "Download Logs" })
const menu = (page: Page) => page.getByRole("menu")

interface Point {
  readonly x: number
  readonly y: number
}

async function middleOf(target: Locator): Promise<Point> {
  const { x, y, width, height } = (await target.boundingBox())!
  return { x: x + width / 2, y: y + height / 2 }
}

/** Opens the menu with a press, and gives a place in the target that the menu doesn't cover. */
async function openBeside(page: Page, button: Locator, target: Locator): Promise<Point> {
  const at = await middleOf(button)
  await page.mouse.click(at.x, at.y)
  return placeBeside(menu(page), target)
}

async function placeBeside(list: Locator, target: Locator): Promise<Point> {
  await expect(list).toBeVisible()
  await list.evaluate((element) =>
    Promise.all(element.getAnimations().map(({ finished }) => finished)),
  )
  const covered = (await list.boundingBox())!
  const { x, y, width, height } = (await target.boundingBox())!
  const place = [0.5, 0.1, 0.9]
    .map((part) => ({ x: x + width * part, y: y + height / 2 }))
    .find(
      (each) =>
        each.x < covered.x ||
        each.x > covered.x + covered.width ||
        each.y < covered.y ||
        each.y > covered.y + covered.height,
    )
  expect(place, "a place beside the list").toBeDefined()
  return place!
}

/** Long enough for a script to run, and for the menu to fade out. */
const aWhile = (page: Page) => page.waitForTimeout(500)

for (const [name, button] of [
  ["the header's Menu", headerMenu],
  ["the session menu", sessionMenu],
  ["the logs' menu", logsMenu],
] as const)
  test(`a press beside ${name} closes it and does nothing else, and the next press works`, async ({
    launch,
  }, testInfo) => {
    const { page, ran } = await opened(launch, testInfo)
    const field = blockOf(page, "named").getByRole("textbox", { name: "Name" })
    const run = runOf(page, "b")
    const closed = async (what: string) => {
      await expect(menu(page)).toHaveCount(0)
      await aWhile(page)
      expect(ran(), what).toEqual([])
      await expect(button(page)).toBeFocused()
      expect(await page.evaluate(() => getSelection()!.toString())).toBe("")
    }

    let at = await openBeside(page, button(page), run)
    await page.mouse.click(at.x, at.y)
    await closed("a click")

    at = await openBeside(page, button(page), run)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await expect(menu(page)).toHaveCount(0)
    await aWhile(page)
    await page.mouse.up()
    await closed("a press held until the menu has gone")

    at = await openBeside(page, button(page), run)
    await page.mouse.dblclick(at.x, at.y)
    await closed("a double click")

    at = await openBeside(page, button(page), page.getByText("Some words between the steps."))
    await page.mouse.dblclick(at.x, at.y)
    await closed("a double click on words")

    at = await openBeside(page, button(page), field)
    await page.mouse.click(at.x, at.y)
    await closed("a click on a field")

    at = await openBeside(page, button(page), field)
    await page.mouse.click(at.x, at.y)
    await page.mouse.click(at.x, at.y)
    await page.keyboard.type("par")
    await aWhile(page)
    await page.keyboard.type("cel")
    await expect(field).toHaveValue("parcel")

    at = await openBeside(page, button(page), run)
    await page.mouse.click(at.x, at.y)
    await page.mouse.click(at.x, at.y)
    await expect.poll(ran, "a press right after the one that closed it").toEqual(["b"])
    await expect(menu(page)).toHaveCount(0)
  })

test("a press beside a menu that ends elsewhere does nothing there, and leaves the window to the next press", async ({
  launch,
}, testInfo) => {
  const { app, page, ran } = await opened(launch, testInfo)
  const words = page.getByText("Some words between the steps.")
  const run = runOf(page, "b")
  for (const { ends, meanwhile } of [
    { ends: "on Run", meanwhile: async () => {} },
    { ends: "outside the window", meanwhile: async () => {} },
    { ends: "on Run", meanwhile: () => sizeWindow(app, page, 1024, 900) },
    { ends: "outside the window", meanwhile: () => page.keyboard.press("Escape") },
  ]) {
    const before = ran()
    const at = await openBeside(page, headerMenu(page), words)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await expect(menu(page)).toHaveCount(0)
    await meanwhile()
    const end = ends === "on Run" ? await middleOf(run) : { x: -40, y: 300 }
    await page.mouse.move(end.x, end.y, { steps: 5 })
    await page.mouse.up()
    await aWhile(page)
    expect(ran(), ends).toEqual(before)
    expect(await page.evaluate(() => getSelection()!.toString())).toBe("")

    const next = await middleOf(run)
    await page.mouse.move(next.x, next.y)
    await expect(page.locator('[data-slot="press-cover"]')).toHaveCount(0)
    await page.mouse.click(next.x, next.y)
    await expect.poll(ran, "the next press").toEqual([...before, "b"])
    await expect(blockOf(page, "b")).toHaveAttribute("data-status", "Done")
  }
})

const contextMenus = async (app: ElectronApplication) => {
  await runInMain(
    app,
    ({ BrowserWindow }) => {
      const [window] = BrowserWindow.getAllWindows()
      window!.webContents.removeAllListeners("context-menu")
      window!.webContents.on("context-menu", () => {
        Reflect.set(globalThis, "contextMenus", (Reflect.get(globalThis, "contextMenus") ?? 0) + 1)
      })
    },
    undefined,
  )
  return () => readFromMain(app, () => Reflect.get(globalThis, "contextMenus") ?? 0, undefined)
}

test("a right or a middle press beside a menu closes it and does nothing else", async ({
  launch,
}, testInfo) => {
  const { app, page, ran } = await opened(launch, testInfo)
  const asked = await contextMenus(app)
  for (const button of ["right", "middle"] as const) {
    const at = await openBeside(page, headerMenu(page), runOf(page, "b"))
    await page.mouse.click(at.x, at.y, { button })
    await expect(menu(page)).toHaveCount(0)
    await aWhile(page)
    expect([ran(), await asked()]).toEqual([[], 0])
    await expect(headerMenu(page)).toBeFocused()
  }
  await runOf(page, "b").click({ button: "right" })
  await expect.poll(asked).toBe(1)
})

async function tapAt(cdp: CDPSession, at: Point): Promise<void> {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] })
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
}

test("a tap beside a menu closes it and does nothing else, and the next tap works", async ({
  launch,
}, testInfo) => {
  const { page, ran } = await opened(launch, testInfo)
  const cdp = await page.context().newCDPSession(page)
  const at = await openBeside(page, headerMenu(page), runOf(page, "b"))
  const tap = () => tapAt(cdp, at)
  await tap()
  await expect(menu(page)).toHaveCount(0)
  await aWhile(page)
  expect(ran()).toEqual([])
  await expect(headerMenu(page)).toBeFocused()

  await tap()
  await expect.poll(ran).toEqual(["b"])
})

test("the click that opens a menu is its button's", async ({ launch }, testInfo) => {
  const { page } = await opened(launch, testInfo)
  for (const button of [headerMenu, sessionMenu, logsMenu]) {
    await button(page).evaluate((element) => {
      element.addEventListener("click", () => element.setAttribute("data-clicked", ""))
    })
    await openBeside(page, button(page), runOf(page, "b"))
    await expect(button(page)).toHaveAttribute("data-clicked")
    await page.keyboard.press("Escape")
    await expect(menu(page)).toHaveCount(0)
  }
})

test("a press beside a menu that ends on one of its rows chooses nothing", async ({
  launch,
}, testInfo) => {
  const { page } = await opened(launch, testInfo)
  const at = await openBeside(page, headerMenu(page), runOf(page, "b"))
  const row = await middleOf(page.getByRole("menuitem", { name: /^Command Palette…/u }))
  await menu(page).evaluate((element) => {
    element.style.animationDuration = "1s"
  })
  await page.mouse.move(at.x, at.y)
  await page.mouse.down()
  await page.mouse.move(row.x, row.y, { steps: 2 })
  await expect(menu(page)).toHaveAttribute("data-state", "closed")
  await page.mouse.up()
  await expect(menu(page)).toHaveCount(0)
  await aWhile(page)
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(headerMenu(page)).toBeFocused()
})

test("a press on a menu's own button closes it for good, and one on another menu's only closes the first", async ({
  launch,
}, testInfo) => {
  const { page } = await opened(launch, testInfo)
  for (const [button, pressed] of [
    [headerMenu, headerMenu],
    [sessionMenu, sessionMenu],
    [logsMenu, logsMenu],
    [headerMenu, sessionMenu],
    [sessionMenu, headerMenu],
  ] as const) {
    const at = await openBeside(page, button(page), pressed(page))
    await page.mouse.click(at.x, at.y)
    await expect(menu(page)).toHaveCount(0)
    await aWhile(page)
    await expect(menu(page)).toHaveCount(0)
    await expect(button(page)).toBeFocused()
  }
  await headerMenu(page).click()
  await page.keyboard.press("Escape")
  await headerMenu(page).click()
  await page.getByRole("menuitem", { name: /^Command Palette…/u }).click()
  await expect(page.getByRole("dialog", { name: "Command Palette" })).toBeVisible()
})

test("a press beside a menu, over an Iframe block's page, closes it and doesn't reach the page", async ({
  launch,
}, testInfo) => {
  const { app, page } = await opened(launch, testInfo, SITE_BLOCK)
  const site = blockOf(page, "site")
  await site.getByRole("button", { name: "Load page" }).click()
  await expect.poll(async () => (await guestUrls(app)).length).toBe(1)
  const presses = () => inGuest<number>(app, /index\.html/u, "window.presses ?? 0")
  const at = await openBeside(page, headerMenu(page), site.locator("webview"))
  await page.mouse.click(at.x, at.y)
  await expect(menu(page)).toHaveCount(0)
  await aWhile(page)
  expect(await presses()).toBe(0)
  await expect(headerMenu(page)).toBeFocused()

  await page.mouse.click(at.x, at.y)
  await expect.poll(presses).toBe(1)
})

test("a press beside the menu of a maximized log closes the menu alone", async ({
  launch,
}, testInfo) => {
  const { page } = await opened(launch, testInfo)
  await blockOf(page, "a").getByRole("button", { name: "Maximize logs" }).click()
  const log = page.getByRole("dialog")
  const button = log.getByRole("button", { name: "Download Logs" })
  await openBeside(page, button, log)
  await page.mouse.click(5, 500)
  await expect(menu(page)).toHaveCount(0)
  await aWhile(page)
  await expect(log).toBeVisible()
  await expect(button).toBeFocused()

  await page.mouse.click(5, 500)
  await expect(log).toHaveCount(0)
})

const words = Array.from({ length: 40 }, (_, at) => `Paragraph ${at}.`).join("\n\n")

for (const { name, list, button, open } of [
  {
    name: "a form's list of choices",
    list: (page: Page) => page.locator(".form-choices-popover"),
    button: (page: Page) => blockOf(page, "named").getByRole("combobox", { name: "Regions" }),
    open: (page: Page) => blockOf(page, "named").getByRole("combobox", { name: "Regions" }).click(),
  },
  {
    name: "the path menu",
    list: (page: Page) => page.getByRole("menu", { name: "Copy path" }),
    button: sessionMenu,
    open: async (page: Page) => {
      await sessionMenu(page).click()
      await page.getByRole("menuitem", { name: "Copy Runbook Path" }).click({ button: "right" })
    },
  },
])
  test(`a press, a tap and the wheel beside ${name} don't reach the runbook`, async ({
    launch,
  }, testInfo) => {
    const { page, ran } = await opened(launch, testInfo, words)
    const run = runOf(page, "b")
    const main = page.getByRole("main")
    const scrolled = () => main.evaluate((element) => element.scrollTop)
    const openList = async () => {
      await open(page)
      return placeBeside(list(page), run)
    }
    const closed = async (what: string) => {
      await expect(list(page)).toHaveCount(0)
      await aWhile(page)
      expect(ran(), what).toEqual([])
      await expect(button(page)).toBeFocused()
    }

    let at = await openList()
    await page.mouse.click(at.x, at.y)
    await closed("a click")

    at = await openList()
    await tapAt(await page.context().newCDPSession(page), at)
    await closed("a tap")

    at = await openList()
    const before = await scrolled()
    await page.mouse.move(at.x, at.y)
    await page.mouse.wheel(0, 600)
    // Past what the wheel's own scroll takes to land.
    await aWhile(page)
    expect(await scrolled()).toBe(before)

    await page.mouse.click(at.x, at.y)
    await closed("a click after the wheel")
    await page.mouse.wheel(0, 100)
    await expect.poll(scrolled, "the wheel with no list open").toBeGreaterThan(before)
    await run.click()
    await expect.poll(ran, "a press on Run").toEqual(["b"])
  })
