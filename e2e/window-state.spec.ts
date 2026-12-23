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

/** Longer than Electron takes to note new bounds: maximized sooner, a window keeps its earlier ones. */
const BOUNDS_NOTED = 1_000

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

const stateFile = (userDataDir: string) => path.join(userDataDir, "Local State")

const savedLeft = (userDataDir: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(stateFile(userDataDir), "utf8")).windowStates?.main?.left
  } catch {
    return undefined
  }
}

const size = ({ width, height }: Rect) => ({ width, height })

const wholly = (inner: Rect, outer: Rect) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height

test("opens at 1280x900 first, then where it was left, at three starts in a row, whatever the zoom", async ({
  launch,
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
  await first.app.close()

  for (const start of [1, 2, 3]) {
    const again = await launch()
    expect((await windowOf(again.app)).bounds, `start ${start}`).toEqual(left)
    await again.app.close()
  }
})

test("opens maximized once it has drawn, without coming to the front, and goes back to its earlier size", async ({
  launch,
}) => {
  const first = await launch()
  const earlier = await move(first.app, MOVED)
  await first.page.waitForTimeout(BOUNDS_NOTED)
  await change(first.app, "maximize")
  const maximized = await becomes(async () => (await windowOf(first.app)).maximized)
  test.skip(!maximized, "this screen has no window manager to maximize a window")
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
  await expect
    .poll(() =>
      readFromMain(again.app, () => Reflect.get(globalThis, "seen") as string[], undefined),
    )
    .toEqual(["ready-to-show, visible false", "maximize", "show"])
  expect((await windowOf(again.app)).maximized).toBe(true)
  if (process.platform === "darwin")
    expect(
      await readFromMain(again.app, ({ app: electronApp }) => electronApp.isActive(), undefined),
    ).toBe(false)

  await change(again.app, "unmaximize")
  await expect.poll(async () => (await windowOf(again.app)).bounds).toEqual(earlier)
})

test("opens in full screen again, and leaves it for the earlier size", async ({ launch }) => {
  test.skip(process.platform !== "linux", "full screen takes over the person's screen")
  const first = await launch()
  const earlier = await move(first.app, MOVED)
  await first.page.waitForTimeout(BOUNDS_NOTED)
  await change(first.app, "enter full screen")
  const full = await becomes(async () => (await windowOf(first.app)).fullScreen)
  test.skip(!full, "this screen has no window manager for full screen")
  await first.app.close()

  const again = await launch()
  await expect.poll(async () => (await windowOf(again.app)).fullScreen).toBe(true)
  await change(again.app, "leave full screen")
  await expect.poll(async () => (await windowOf(again.app)).bounds).toEqual(earlier)
})

test("after a forced quit, opens where it was shortly before", async ({ launch, userDataDir }) => {
  const first = await launch()
  const left = await move(first.app, MOVED)
  await expect.poll(() => savedLeft(userDataDir), { timeout: 30_000 }).toBe(left.x)
  const closed = first.app.waitForEvent("close")
  first.app.process().kill("SIGKILL")
  await closed

  const again = await launch()
  expect((await windowOf(again.app)).bounds).toEqual(left)
})

test("keeps a size for each user data folder", async ({ launch }, testInfo) => {
  const made = testInfo.outputPath("other-user-data")
  fs.mkdirSync(made, { recursive: true })
  const other = { defaultUserData: { env: {} }, args: [`--user-data-dir=${fs.realpathSync(made)}`] }

  const first = await launch()
  const left = await move(first.app, MOVED)
  await first.app.close()

  const elsewhere = await launch(other)
  expect(size((await windowOf(elsewhere.app)).bounds)).toEqual(WIDE_WINDOW)
  await move(elsewhere.app, { ...MOVED, width: 1040, height: 620 })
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

interface Saved {
  readonly name: string
  readonly contents: (screens: Screens) => string
  readonly opens: (screens: Screens) => { readonly width: number; readonly height: number }
}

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

for (const { name, contents, opens } of SAVED)
  test(`saved: ${name}`, async ({ launch, userDataDir }) => {
    const first = await launch()
    const screens = await screensOf(first)
    await first.app.close()
    fs.writeFileSync(stateFile(userDataDir), contents(screens))

    const again = await launch()
    const { bounds, workArea } = await windowOf(again.app)
    expect(size(bounds)).toEqual(opens(screens))
    expect(wholly(bounds, workArea), JSON.stringify({ bounds, workArea })).toBe(true)
  })
