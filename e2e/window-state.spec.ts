import fs from "node:fs"
import type { ElectronApplication } from "@playwright/test"
import { expect, type Launched, test, WIDE_WINDOW } from "./fixtures.ts"
import { entry, placed, type Rect, saves, stateFile } from "./window-state.ts"
import { readFromMain, runInMain } from "./main-process.ts"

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

const change = (app: ElectronApplication, how: "maximize" | "unmaximize" | "leave full screen") =>
  runInMain(
    app,
    ({ BrowserWindow }, asked) => {
      const [win] = BrowserWindow.getAllWindows()
      if (asked === "maximize") win?.maximize()
      else if (asked === "unmaximize") win?.unmaximize()
      else win?.setFullScreen(false)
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

const size = ({ width, height }: Rect) => ({ width, height })

const wholly = (inner: Rect, outer: Rect) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height

test("opens at 1280x900 first, then where it was left, whatever the zoom", async ({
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

  const again = await launch()
  expect((await windowOf(again.app)).bounds).toEqual(left)
})

const primaryOf = ({ app }: Launched): Promise<Rect> =>
  readFromMain(app, ({ screen }) => screen.getPrimaryDisplay().workArea, undefined)

const stateOf = (main: unknown) => JSON.stringify({ windowStates: { main } })

test("opens maximized once it has drawn, or in full screen, and goes back to the saved size", async ({
  launch,
  windowManager,
  userDataDir,
}) => {
  await windowManager.start()
  const first = await launch()
  test.skip(!(await managesWindows(first.app)), "this screen has no window manager")
  const primary = await primaryOf(first)
  await first.app.close()
  const save = (flag: { readonly maximized: true } | { readonly fullscreen: true }) =>
    fs.writeFileSync(stateFile(userDataDir), stateOf({ ...entry(MOVED, primary), ...flag }))

  save({ maximized: true })
  const maximized = await launch({
    beforeStart: (app) =>
      runInMain(
        app,
        ({ app: electronApp }) => {
          electronApp.once("browser-window-created", (_event, win) => {
            win.once("ready-to-show", () =>
              Object.assign(globalThis, { visibleOnceDrawn: win.isVisible() }),
            )
          })
        },
        undefined,
      ),
  })
  await expect
    .poll(() =>
      readFromMain(
        maximized.app,
        () => Reflect.get(globalThis, "visibleOnceDrawn") as unknown,
        undefined,
      ),
    )
    .toBe(false)
  await expect.poll(async () => (await windowOf(maximized.app)).maximized).toBe(true)
  if (process.platform === "darwin")
    expect(
      await readFromMain(
        maximized.app,
        ({ app: electronApp }) => electronApp.isActive(),
        undefined,
      ),
    ).toBe(false)
  await change(maximized.app, "unmaximize")
  await expect.poll(async () => (await windowOf(maximized.app)).bounds).toEqual(MOVED)
  await maximized.app.close()

  // Full screen takes over a person's screen.
  if (process.platform !== "linux") return
  save({ fullscreen: true })
  const full = await launch()
  await expect.poll(async () => (await windowOf(full.app)).fullScreen).toBe(true)
  await change(full.app, "leave full screen")
  await expect.poll(async () => (await windowOf(full.app)).bounds).toEqual(MOVED)
})

test("saves a later size after opening maximized with an earlier one that filled the screen", async ({
  launch,
  windowManager,
  userDataDir,
}) => {
  test.skip(process.platform !== "darwin", "only macOS takes a window that fills it for maximized")
  await windowManager.start()
  const first = await launch()
  const managed = await managesWindows(first.app)
  test.skip(!managed, "this screen has no window manager")
  const primary = await primaryOf(first)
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
  readonly contents: (primary: Rect) => string
  readonly opens: { readonly width: number; readonly height: number }
}

const SAVED: ReadonlyArray<Saved> = [
  {
    name: "a place outside every screen",
    contents: (primary) => stateOf(entry({ ...MOVED, x: 30_000, y: 30_000 }, primary)),
    opens: size(MOVED),
  },
  {
    name: "a file that isn't JSON",
    contents: () => '{"windowStates": {"main": {"left": 1',
    opens: WIDE_WINDOW,
  },
  {
    name: "a place that isn't numbers",
    contents: (primary) => stateOf({ ...entry(MOVED, primary), left: "a", right: "b" }),
    opens: WIDE_WINDOW,
  },
  {
    name: "states that aren't an object",
    contents: () => JSON.stringify({ windowStates: 5 }),
    opens: WIDE_WINDOW,
  },
]

test("opens on a screen from a saved place outside every screen, and at 1280x900 from a damaged file", async ({
  launch,
  userDataDir,
}) => {
  const first = await launch()
  const primary = await primaryOf(first)
  await first.app.close()

  for (const { name, contents, opens } of SAVED) {
    fs.writeFileSync(stateFile(userDataDir), contents(primary))
    const again = await launch()
    const { bounds, workArea } = await windowOf(again.app)
    expect(size(bounds), name).toEqual(opens)
    expect(wholly(bounds, workArea), `${name}: ${JSON.stringify({ bounds, workArea })}`).toBe(true)
    await again.app.close()
  }
})
