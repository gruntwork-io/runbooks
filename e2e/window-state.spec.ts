import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication } from "@playwright/test"
import { expect, type Launched, test, WIDE_WINDOW } from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"

interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const MOVED: Rect = { x: 60, y: 60, width: 1100, height: 700 }

const windowOf = (app: ElectronApplication) =>
  readFromMain(
    app,
    ({ BrowserWindow, screen }) => {
      const [win] = BrowserWindow.getAllWindows()
      if (win === undefined) throw new Error("no window")
      const bounds = win.getBounds()
      return {
        bounds,
        maximized: win.isMaximized(),
        fullScreen: win.isFullScreen(),
        workArea: screen.getDisplayMatching(bounds).workArea,
      }
    },
    undefined,
  )

const change = (
  app: ElectronApplication,
  how: "maximize" | "unmaximize" | "enter full screen" | "leave full screen",
) =>
  runInMain(
    app,
    ({ BrowserWindow }, asked) => {
      const [win] = BrowserWindow.getAllWindows()
      if (asked === "maximize") win?.maximize()
      else if (asked === "unmaximize") win?.unmaximize()
      else win?.setFullScreen(asked === "enter full screen")
    },
    how,
  )

async function move(app: ElectronApplication, to: Rect): Promise<Rect> {
  await runInMain(
    app,
    ({ BrowserWindow }, rect) => BrowserWindow.getAllWindows()[0]?.setBounds(rect),
    to,
  )
  return (await windowOf(app)).bounds
}

const becomes = (read: () => Promise<boolean>): Promise<boolean> =>
  expect
    .poll(read, { timeout: 5_000 })
    .toBe(true)
    .then(
      () => true,
      () => false,
    )

async function managesWindows(app: ElectronApplication): Promise<boolean> {
  await change(app, "maximize")
  const managed = await becomes(async () => (await windowOf(app)).maximized)
  if (!managed) return false
  await change(app, "unmaximize")
  await expect.poll(async () => (await windowOf(app)).maximized).toBe(false)
  return true
}

const stateFile = (userDataDir: string) => path.join(userDataDir, "Local State")

const savedIn = (userDataDir: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(stateFile(userDataDir), "utf8")).windowStates?.main
  } catch {
    return undefined
  }
}

const saves = (userDataDir: string, state: Readonly<Record<string, number | boolean>>) =>
  expect.poll(() => savedIn(userDataDir), { timeout: 30_000 }).toMatchObject(state)

const placed = ({ x, y, width, height }: Rect) => ({
  left: x,
  top: y,
  right: x + width,
  bottom: y + height,
})

const size = ({ width, height }: Rect) => ({ width, height })

const wholly = (inner: Rect, outer: Rect) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height

test("opens at 1280x900 first, then where it was left, at three starts in a row, whatever the zoom", async ({
  launch,
  userDataDir,
}) => {
  const first = await launch()
  expect(size((await windowOf(first.app)).bounds)).toEqual(WIDE_WINDOW)
  const left = await move(first.app, MOVED)
  expect(size(left)).toEqual(size(MOVED))
  await runInMain(
    first.app,
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(1.25),
    undefined,
  )
  await saves(userDataDir, placed(left))
  await first.app.close()

  for (const start of [1, 2, 3]) {
    const again = await launch()
    expect((await windowOf(again.app)).bounds, `start ${start}`).toEqual(left)
    await again.app.close()
  }
})

test("opens maximized once it has drawn, without coming to the front, and goes back to its earlier size", async ({
  launch,
  userDataDir,
}) => {
  const first = await launch()
  test.skip(!(await managesWindows(first.app)), "this screen has no window manager")
  const earlier = await move(first.app, MOVED)
  await saves(userDataDir, placed(earlier))
  await change(first.app, "maximize")
  await saves(userDataDir, { maximized: true })
  await first.app.close()

  const again = await launch({
    beforeStart: (app) =>
      runInMain(
        app,
        ({ app: electronApp }) => {
          const seen: string[] = []
          Object.assign(globalThis, { seen })
          electronApp.once("browser-window-created", (_event, win) => {
            win.once("ready-to-show", () => seen.push(`ready-to-show, visible ${win.isVisible()}`))
            win.once("maximize", () => seen.push("maximize"))
            win.once("show", () => seen.push("show"))
          })
        },
        undefined,
      ),
  })
  const shown = process.platform === "darwin" ? ["maximize", "show"] : ["show", "maximize"]
  await expect
    .poll(() =>
      readFromMain(again.app, () => Reflect.get(globalThis, "seen") as string[], undefined),
    )
    .toEqual(["ready-to-show, visible false", ...shown])
  expect((await windowOf(again.app)).maximized).toBe(true)
  if (process.platform === "darwin")
    expect(
      await readFromMain(again.app, ({ app: electronApp }) => electronApp.isActive(), undefined),
    ).toBe(false)

  await change(again.app, "unmaximize")
  await expect.poll(async () => (await windowOf(again.app)).bounds).toEqual(earlier)
})

test("opens in full screen again, and leaves it for the earlier size", async ({
  launch,
  userDataDir,
}) => {
  test.skip(process.platform !== "linux", "full screen takes over the person's screen")
  const first = await launch()
  test.skip(!(await managesWindows(first.app)), "this screen has no window manager")
  const earlier = await move(first.app, MOVED)
  await saves(userDataDir, placed(earlier))
  await change(first.app, "enter full screen")
  await saves(userDataDir, { fullscreen: true })
  await first.app.close()

  const again = await launch()
  await expect.poll(async () => (await windowOf(again.app)).fullScreen).toBe(true)
  await change(again.app, "leave full screen")
  await expect.poll(async () => (await windowOf(again.app)).bounds).toEqual(earlier)
})

test("after a forced quit, opens where it was shortly before", async ({ launch, userDataDir }) => {
  const first = await launch()
  const left = await move(first.app, MOVED)
  await saves(userDataDir, placed(left))
  const closed = first.app.waitForEvent("close")
  first.app.process().kill("SIGKILL")
  await closed

  const again = await launch()
  expect((await windowOf(again.app)).bounds).toEqual(left)
})

test("keeps a size for each user data folder", async ({ launch, userDataDir }, testInfo) => {
  const made = testInfo.outputPath("other-user-data")
  fs.mkdirSync(made, { recursive: true })
  const otherDir = fs.realpathSync(made)
  const other = { defaultUserData: { env: {} }, args: [`--user-data-dir=${otherDir}`] }

  const first = await launch()
  const left = await move(first.app, MOVED)
  await saves(userDataDir, placed(left))
  await first.app.close()

  const elsewhere = await launch(other)
  expect(size((await windowOf(elsewhere.app)).bounds)).toEqual(WIDE_WINDOW)
  const moved = await move(elsewhere.app, { ...MOVED, width: 1040, height: 620 })
  await saves(otherDir, placed(moved))
  await elsewhere.app.close()

  const again = await launch()
  expect((await windowOf(again.app)).bounds).toEqual(left)
})

interface Screens {
  readonly primary: Rect
  readonly rightmost: number
}

const screensOf = ({ app }: Launched): Promise<Screens> =>
  readFromMain(
    app,
    ({ screen }) => ({
      primary: screen.getPrimaryDisplay().workArea,
      rightmost: Math.max(...screen.getAllDisplays().map(({ bounds }) => bounds.x + bounds.width)),
    }),
    undefined,
  )

const entry = ({ x, y, width, height }: Rect, on: Rect) => ({
  left: x,
  top: y,
  right: x + width,
  bottom: y + height,
  maximized: false,
  fullscreen: false,
  kiosk: false,
  workAreaLeft: on.x,
  workAreaTop: on.y,
  workAreaRight: on.x + on.width,
  workAreaBottom: on.y + on.height,
})

const stateOf = (main: unknown) => JSON.stringify({ windowStates: { main } })

test("saves a later size after opening maximized with an earlier one that filled the screen", async ({
  launch,
  userDataDir,
}) => {
  const first = await launch()
  const managed = await managesWindows(first.app)
  test.skip(!managed, "this screen has no window manager")
  const { primary } = await screensOf(first)
  await first.app.close()
  fs.writeFileSync(stateFile(userDataDir), stateOf({ ...entry(primary, primary), maximized: true }))

  const again = await launch()
  await expect.poll(async () => (await windowOf(again.app)).maximized).toBe(true)
  await change(again.app, "unmaximize")
  await expect.poll(async () => (await windowOf(again.app)).maximized).toBe(false)
  const left = await move(again.app, MOVED)
  await saves(userDataDir, { ...placed(left), maximized: false })
})

interface Saved {
  readonly name: string
  readonly contents: (screens: Screens) => string
  readonly opens: (screens: Screens) => { readonly width: number; readonly height: number }
  readonly fillsScreen?: true
}

const LOST_TO_X11_AT_SCREEN_SIZE = process.platform === "linux" ? [0, 1] : [0]

const SAVED: ReadonlyArray<Saved> = [
  {
    name: "a size under the minimum opens at 1024x600",
    contents: ({ primary }) =>
      stateOf(entry({ x: primary.x + 60, y: primary.y + 60, width: 500, height: 300 }, primary)),
    opens: () => ({ width: 1024, height: 600 }),
  },
  {
    name: "a size larger than the screen opens as large as the screen",
    contents: ({ primary }) =>
      stateOf(entry({ x: primary.x, y: primary.y, width: 6000, height: 4000 }, primary)),
    opens: ({ primary }) => size(primary),
    fillsScreen: true,
  },
  {
    name: "a window that fills the screen opens at that size",
    contents: ({ primary }) => stateOf(entry(primary, primary)),
    opens: ({ primary }) => size(primary),
    fillsScreen: true,
  },
  {
    name: "a place outside every screen opens on a screen",
    contents: ({ primary }) => stateOf(entry({ ...MOVED, x: 30_000, y: 30_000 }, primary)),
    opens: () => size(MOVED),
  },
  {
    name: "a place on a screen that is gone opens on a screen that is there",
    contents: ({ primary, rightmost }) =>
      stateOf(entry({ ...MOVED, x: rightmost + 100 }, { ...primary, x: rightmost })),
    opens: () => size(MOVED),
  },
  {
    name: "a place partly off the screen opens wholly on it",
    contents: ({ primary, rightmost }) =>
      stateOf(entry({ ...MOVED, x: rightmost - 200, y: primary.y + 60 }, primary)),
    opens: () => size(MOVED),
  },
  {
    name: "a file that isn't JSON opens at 1280x900",
    contents: () => '{"windowStates": {"main": {"left": 1',
    opens: () => WIDE_WINDOW,
  },
  {
    name: "a place that isn't numbers opens at 1280x900",
    contents: ({ primary }) => stateOf({ ...entry(MOVED, primary), left: "a", right: "b" }),
    opens: () => WIDE_WINDOW,
  },
  {
    name: "states that aren't an object open at 1280x900",
    contents: () => JSON.stringify({ windowStates: 5 }),
    opens: () => WIDE_WINDOW,
  },
]

for (const { name, contents, opens, fillsScreen } of SAVED)
  test(`saved: ${name}`, async ({ launch, userDataDir }) => {
    const first = await launch()
    const screens = await screensOf(first)
    await first.app.close()
    fs.writeFileSync(stateFile(userDataDir), contents(screens))

    const again = await launch()
    const { bounds, workArea } = await windowOf(again.app)
    const wanted = opens(screens)
    const lost = fillsScreen ? LOST_TO_X11_AT_SCREEN_SIZE : [0]
    expect(lost, JSON.stringify(bounds)).toContain(wanted.width - bounds.width)
    expect(lost, JSON.stringify(bounds)).toContain(wanted.height - bounds.height)
    expect(wholly(bounds, workArea), JSON.stringify({ bounds, workArea })).toBe(true)
  })
