import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page } from "@playwright/test"
import {
  clickMenuItem,
  expect,
  expectCleanRunbook,
  openFileEvent,
  runbookHeading,
  sizeWindow,
  test,
  trust,
} from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"
import { inGuest } from "./webview-guests.ts"

const WALK = path.join(import.meta.dirname, "runbooks", "walk")
const PICKER = path.join(import.meta.dirname, "..", "blocks", "iframe", "testdata", "picker")

const MIN = Math.log(0.5) / Math.log(1.2)
const MAX = Math.log(5) / Math.log(1.2)

const levelOf = (app: ElectronApplication) =>
  readFromMain(
    app,
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getZoomLevel(),
    undefined,
  )

const guestLevel = (app: ElectronApplication) =>
  readFromMain(
    app,
    ({ webContents }) =>
      webContents
        .getAllWebContents()
        .find((contents) => contents.getType() === "webview")
        ?.getZoomLevel(),
    undefined,
  )

async function view(app: ElectronApplication, item: string, times = 1) {
  for (let i = 0; i < times; i++) await clickMenuItem(app, ["View", item])
}

const savedZoom = (userDataDir: string) => () => {
  try {
    const text = fs.readFileSync(path.join(userDataDir, "settings.json"), "utf8")
    return (JSON.parse(text) as { settings?: { zoom?: unknown } }).settings?.zoom
  } catch {
    return undefined
  }
}

const menuOf = (page: Page) => page.getByRole("banner").getByRole("button", { name: "Menu" })

const zoomRow = (page: Page) => page.getByRole("menuitem", { name: /^Actual Size/ })

async function expectZoom(app: ElectronApplication, level: number) {
  await expect.poll(() => levelOf(app)).toBeCloseTo(level, 5)
}

const menuUncovered = (page: Page) =>
  menuOf(page).evaluate((button) => {
    const { left, top, right, bottom } = button.getBoundingClientRect()
    if (left < 0 || top < 0 || right > window.innerWidth || bottom > window.innerHeight)
      return false
    // Inside the button's rounded corners.
    return [
      [(left + right) / 2, (top + bottom) / 2],
      [left + 4, top + 4],
      [right - 4, bottom - 4],
    ].every(([x, y]) => button.contains(document.elementFromPoint(x!, y!)))
  })

test("starts at the zoom last used, keeps it through a reload and opening and closing runbooks, and Actual Size stays", async ({
  launch,
  userDataDir,
}, testInfo) => {
  const second = testInfo.outputPath("second")
  fs.mkdirSync(second, { recursive: true })
  fs.writeFileSync(path.join(second, "runbook.mdx"), "# Second runbook\n")

  const first = await launch({ args: [WALK] })
  await expectCleanRunbook(first.page)
  await view(first.app, "Zoom In", 4)
  await expectZoom(first.app, 2)
  await expect.poll(savedZoom(userDataDir)).toBe(2)
  await first.app.close()

  const again = await launch({ args: [WALK] })
  await expectCleanRunbook(again.page)
  await expectZoom(again.app, 2)
  await view(again.app, "Reload")
  await expectCleanRunbook(again.page)
  await expectZoom(again.app, 2)
  await openFileEvent(again.app, path.join(second, "runbook.mdx"))
  await expect(runbookHeading(again.page, "Second runbook")).toBeVisible()
  await expectZoom(again.app, 2)
  await clickMenuItem(again.app, ["File", "Close Runbook"])
  await expect(runbookHeading(again.page, "Second runbook")).toBeHidden()
  await expectZoom(again.app, 2)

  await view(again.app, "Actual Size")
  await expectZoom(again.app, 0)
  await view(again.app, "Reload")
  await expect(menuOf(again.page)).toBeVisible()
  await expectZoom(again.app, 0)
  await expect.poll(savedZoom(userDataDir)).toBe(0)
  await again.app.close()

  const last = await launch()
  await expectZoom(last.app, 0)
})

test("zooms an embedded page with the app, and Actual Size brings both back", async ({
  launch,
}) => {
  const { app, page } = await launch({ args: [PICKER] })
  await expectCleanRunbook(page)
  await trust(page)
  await page.getByRole("button", { name: "Load page" }).click()
  const url = /^runbook-asset:\/\/[^/]+\/picker\/index\.html$/
  await inGuest(app, url, "document.body.click()")
  await view(app, "Zoom In", 2)
  await expectZoom(app, 1)
  await expect.poll(() => guestLevel(app)).toBeCloseTo(1, 5)
  await view(app, "Actual Size")
  await expectZoom(app, 0)
  await expect.poll(() => guestLevel(app)).toBeCloseTo(0, 5)
})

test("has the Menu in view at every zoom in a 1024x600 window, the rest of the header giving way, and a row that brings 100% back", async ({
  launch,
}) => {
  const { app, page } = await launch({ args: [WALK] })
  await expectCleanRunbook(page)
  await sizeWindow(app, page, 1024, 600)
  const banner = page.getByRole("banner")
  const logo = banner.getByRole("img", { name: "Gruntwork Runbooks" })

  const check = async (level: number) => {
    await expectZoom(app, level)
    await expect.poll(() => menuUncovered(page), { message: `at level ${level}` }).toBe(true)
    const width = await banner.evaluate((header) => {
      const { paddingLeft, paddingRight } = getComputedStyle(header)
      return header.clientWidth - Number.parseFloat(paddingLeft) - Number.parseFloat(paddingRight)
    })
    await expect(banner.getByTestId("runbook-name")).toBeVisible()
    await expect(banner.getByTestId("session-name")).toBeVisible({ visible: width >= 940 })
    await expect(logo).toBeVisible({ visible: width >= 400 })
    if (width >= 400 && width < 1000) expect((await logo.boundingBox())?.width).toBeCloseTo(32, 0)
  }

  await check(0)
  for (let level = 0.5; level < MAX; level += 0.5) {
    await view(app, "Zoom In")
    await check(level)
  }
  await view(app, "Zoom In", 2)
  await check(MAX)

  await menuOf(page).click()
  await expect(page.getByRole("menuitem").nth(1)).toHaveText(/^Actual Size \(now 500%\)/)
  await expect(zoomRow(page)).toBeInViewport({ ratio: 1 })
  await zoomRow(page).click()
  await check(0)
  await expect(menuOf(page)).toBeFocused()

  for (let level = -0.5; level > MIN; level -= 0.5) {
    await view(app, "Zoom Out")
    await check(level)
  }
  await view(app, "Zoom Out", 2)
  await check(-3.5)

  await view(app, "Actual Size")
  await view(app, "Zoom In", Math.ceil(MAX / 0.5))
  await check(MAX)
  await menuOf(page).focus()
  await page.keyboard.press("Enter")
  await expect(page.getByRole("menu")).toBeVisible()
  await page.keyboard.press("ArrowDown")
  await expect(zoomRow(page)).toBeFocused()
  await expect(zoomRow(page)).toBeInViewport({ ratio: 1 })
  await page.keyboard.down("Enter")
  await check(0)
  await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")
  await expect(page.getByRole("menu")).toBeHidden()
  await expect(menuOf(page)).toBeFocused()
})

const FITS_SEVEN_LETTERS = 68

test("shows the whole field to rename the session in at 215% and at 500%, and what is wrong with a name", async ({
  launch,
}) => {
  const { app, page } = await launch({ args: [WALK] })
  await expectCleanRunbook(page)
  await sizeWindow(app, page, 1024, 600)
  for (const times of [9, 9]) {
    await view(app, "Zoom In", times)
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThan(480)
    await menuOf(page).click()
    await page.getByRole("menuitem", { name: "Rename Session" }).click()
    const field = page.getByRole("textbox", { name: "Session name" })
    await expect(field).toBeFocused()
    await expect(field).toBeInViewport({ ratio: 1 })
    expect((await field.boundingBox())?.width).toBeGreaterThan(FITS_SEVEN_LETTERS)
    expect(await menuUncovered(page)).toBe(true)
    await field.fill("-")
    await field.press("Enter")
    await expect(page.getByRole("banner").getByRole("alert")).toBeInViewport({ ratio: 1 })
    await field.press("Escape")
    await expect(field).toHaveCount(0)
  }
})

test("has the Menu on the start screen at 144%, no zoom row at 100%, and three zoom commands in the palette", async ({
  launch,
}) => {
  const { app, page } = await launch({ args: [WALK] })
  await expectCleanRunbook(page)
  await sizeWindow(app, page, 1024, 600)
  await view(app, "Zoom In", 4)
  await clickMenuItem(app, ["File", "Close Runbook"])
  await expect(page.getByRole("heading", { name: "Open a runbook to get started." })).toBeVisible()
  await expect.poll(() => menuUncovered(page)).toBe(true)
  await view(app, "Actual Size")
  await expectZoom(app, 0)

  await menuOf(page).click()
  await expect(page.getByRole("menuitem").first()).toContainText("Command Palette…")
  await expect(zoomRow(page)).toHaveCount(0)
  await page.getByRole("menuitem", { name: /^Command Palette…/ }).click()
  const palette = page.getByRole("dialog", { name: "Command Palette" })
  await palette.getByRole("combobox").fill("zoom")
  for (const name of ["Zoom In", "Zoom Out", "Actual Size"])
    await expect(palette.getByRole("option", { name })).toBeVisible()
  await palette.getByRole("option", { name: "Zoom In" }).click()
  await expectZoom(app, 0.5)
})

test("starts at the zoom it had when its process was ended", async ({ launch, userDataDir }) => {
  const first = await launch()
  await view(first.app, "Zoom In", 3)
  await expect.poll(savedZoom(userDataDir)).toBe(1.5)
  const closed = first.app.waitForEvent("close")
  first.app.process().kill("SIGKILL")
  await closed

  const again = await launch()
  await expectZoom(again.app, 1.5)
})

for (const [what, text] of [
  ["a zoom that is no number", `{"version":1,"settings":{"zoom":"big"}}`],
  ["a settings file that is no JSON", "{oops"],
] as const)
  test(`starts at 100% with ${what}, and zooms`, async ({ launch, userDataDir }) => {
    fs.writeFileSync(path.join(userDataDir, "settings.json"), text)
    const { app, page } = await launch()
    await expect(menuOf(page)).toBeVisible()
    await expectZoom(app, 0)
    await view(app, "Zoom In")
    await expectZoom(app, 0.5)
  })

test("zooms though a newer version's settings file can't be written, and the Menu says the zoom", async ({
  launch,
  userDataDir,
}) => {
  const newer = `${JSON.stringify({ version: 99, settings: {} })}\n`
  fs.writeFileSync(path.join(userDataDir, "settings.json"), newer)
  const { app, page } = await launch()
  await view(app, "Zoom In", 2)
  await expectZoom(app, 1)
  await menuOf(page).click()
  await expect(zoomRow(page)).toHaveText(/^Actual Size \(now 120%\)/)
  expect(fs.readFileSync(path.join(userDataDir, "settings.json"), "utf8")).toBe(newer)
})

const LEFT = { x: 40, y: 60, width: 1220, height: 700 }

const savedPlace = (userDataDir: string) => () => {
  try {
    const { left, top, right, bottom } = JSON.parse(
      fs.readFileSync(path.join(userDataDir, "Local State"), "utf8"),
    ).windowStates.main
    return { x: left, y: top, width: right - left, height: bottom - top }
  } catch {
    return undefined
  }
}

for (const { item, times, level } of [
  { item: "Zoom Out", times: 7, level: -3.5 },
  { item: "Zoom In", times: 4, level: 2 },
  { item: "Zoom In", times: 18, level: MAX },
])
  test(`shows first in the place and at the zoom it was left, at ${Math.round(1.2 ** level * 100)}%`, async ({
    launch,
    userDataDir,
  }) => {
    const first = await launch()
    await runInMain(
      first.app,
      ({ BrowserWindow }, place) => BrowserWindow.getAllWindows()[0]?.setBounds(place),
      LEFT,
    )
    await view(first.app, item, times)
    await expect.poll(savedZoom(userDataDir)).toBeCloseTo(level, 5)
    await expect.poll(savedPlace(userDataDir), { timeout: 30_000 }).toEqual(LEFT)
    await first.app.close()

    const again = await launch({
      beforeStart: (app) =>
        runInMain(
          app,
          ({ app: electronApp }) =>
            void electronApp.once("browser-window-created", (_event, win) => {
              win.once("show", () =>
                Object.assign(globalThis, {
                  shownAs: { place: win.getBounds(), level: win.webContents.getZoomLevel() },
                }),
              )
            }),
          undefined,
        ),
    })
    const shownAs = () =>
      readFromMain(
        again.app,
        () => Reflect.get(globalThis, "shownAs") as { place: unknown; level: number } | undefined,
        undefined,
      )
    await expect.poll(async () => (await shownAs())?.place).toEqual(LEFT)
    expect((await shownAs())?.level).toBeCloseTo(level, 5)
  })

test("has a hidden item that zooms in on Cmd or Ctrl and =", async ({ launch }) => {
  const { app } = await launch()
  const hidden = await readFromMain(
    app,
    ({ BrowserWindow, Menu }) => {
      const items =
        Menu.getApplicationMenu()?.items.find((each) => each.label === "View")?.submenu?.items ?? []
      const item = items.find((each) => each.accelerator === "CmdOrCtrl+=")
      const [win] = BrowserWindow.getAllWindows()
      item?.click(undefined, win, win!.webContents)
      return { label: item?.label, visible: item?.visible }
    },
    undefined,
  )
  expect(hidden).toEqual({ label: "Zoom In", visible: false })
  await expectZoom(app, 0.5)
})
