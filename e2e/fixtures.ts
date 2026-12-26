import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import {
  _electron as electron,
  expect,
  test as base,
  type ElectronApplication,
  type Locator,
  type Page,
} from "@playwright/test"
import { readFromMain, resizeMainWindow, runInMain } from "./main-process.ts"
import { type Running, startScreen, startWindowManager } from "./screen.ts"
import {
  APP_PAGES,
  CONSOLE_ERRORS_OPTION,
  type LoggedError,
  type NamedErrors,
  namedIn,
  ofTheApp,
  verdictOf,
} from "./console-errors.ts"

export { expect }

const OUT = path.join(import.meta.dirname, "..", "app-out")
const MAIN = path.join(OUT, "main", "index.js")

/** Chromium's in-memory safeStorage key: macOS otherwise prompts for the login Keychain and blocks main. */
const MOCK_KEYCHAIN = "--use-mock-keychain"

const START_GATE = path.join(import.meta.dirname, "start-gate.mjs")

const switchesOf = (userDataDir: string | undefined, args: ReadonlyArray<string>) => [
  MOCK_KEYCHAIN,
  ...(userDataDir === undefined ? [] : [`--user-data-dir=${userDataDir}`]),
  ...args,
]

export const PAGE = `${APP_PAGES}index.html`

export interface Launched {
  readonly app: ElectronApplication
  readonly page: Page
  readonly output: () => string
  readonly mainOutput: () => Promise<string>
  readonly errors: () => ReadonlyArray<LoggedError>
}

export interface LaunchOptions {
  readonly defaultUserData?: { readonly env: Readonly<Record<string, string>> }
  readonly env?: Readonly<Record<string, string>>
  /** All the app gets but `env`, in place of what the test runs with. */
  readonly environment?: Readonly<Record<string, string>>
  readonly args?: ReadonlyArray<string>
  readonly cwd?: string
  readonly settings?: Readonly<Record<string, unknown>>
  /** Runs before the first window is awaited. A packaged app may be past its start by then. */
  readonly atLaunch?: (app: ElectronApplication) => Promise<void>
  readonly beforeStart?: (app: ElectronApplication) => Promise<void>
}

const SETTINGS_VERSION = 1

export interface Ended {
  readonly code: number | null
  readonly output: string
}

const ENDED_WITHIN = 30_000

/** On a cold start under CI's Xvfb, a page's first draw can come past expect's 5 seconds. */
export const FIRST_DRAW = { timeout: 30_000 }

export const WIDE_WINDOW = { width: 1280, height: 900 }

const CONSOLE_CHECK =
  "The window logged errors the test doesn't expect (unexpected), or didn't log ones it does (unmatched). Fix the window, or name each error the test logs on purpose with test.use({ consoleErrors: { named: [...] } })"

export const test = base.extend<
  {
    packagedApp: string | undefined
    consoleErrors: NamedErrors
    userDataDir: string
    /** `start` starts one on the worker's own screen, and leaves a person's screen as it is. */
    windowManager: { readonly start: () => Promise<void> }
    launch: (options?: LaunchOptions) => Promise<Launched>
    launchAgain: (
      args: ReadonlyArray<string>,
      options?: { readonly cwd?: string },
    ) => Promise<Ended>
  },
  { ownScreen: boolean }
>({
  ownScreen: [
    async ({}, use, { workerIndex }) => {
      const { DISPLAY, WAYLAND_DISPLAY } = process.env
      if (process.platform !== "linux" || (DISPLAY ?? WAYLAND_DISPLAY) !== undefined)
        return use(false)
      const screen = await startScreen(workerIndex)
      process.env.DISPLAY = screen.display
      await use(true)
      await screen.stop()
    },
    { scope: "worker", auto: true },
  ],
  windowManager: async ({ ownScreen }, use) => {
    const started: Running[] = []
    await use({
      start: async () => {
        if (ownScreen) started.push(await startWindowManager())
      },
    })
    for (const manager of started) await manager.stop()
  },
  packagedApp: [undefined, { option: true }],
  consoleErrors: CONSOLE_ERRORS_OPTION,
  userDataDir: async ({}, use, testInfo) => {
    const made = testInfo.outputPath("user-data")
    fs.mkdirSync(made, { recursive: true })
    // Electron reports the folder with symlinks resolved.
    const dir = fs.realpathSync(made)
    await use(dir)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  },
  launch: async ({ userDataDir, consoleErrors, packagedApp }, use) => {
    const named = namedIn(consoleErrors)
    const open = new Set<ElectronApplication>()
    const logged: LoggedError[] = []
    await use(async (options = {}) => {
      const {
        defaultUserData,
        env,
        environment,
        args = [],
        cwd,
        settings,
        atLaunch,
        beforeStart,
      } = options
      if (beforeStart !== undefined && packagedApp !== undefined)
        throw new Error("A packaged launch has no start gate, so it can't run `beforeStart`.")
      if (settings !== undefined) {
        if (defaultUserData)
          throw new Error("`settings` are written to the test's own user data folder.")
        fs.writeFileSync(
          path.join(userDataDir, "settings.json"),
          `${JSON.stringify({ version: SETTINGS_VERSION, settings })}\n`,
        )
      }
      const added = { ...INSECURE_SESSION_KEY, ...defaultUserData?.env, ...env }
      const switches = switchesOf(defaultUserData ? undefined : userDataDir, args)
      // On Linux, Playwright adds --no-sandbox unless it's told to keep Chromium's sandbox.
      const app = await electron.launch({
        ...(packagedApp === undefined
          ? { args: ["-r", START_GATE, MAIN, ...switches] }
          : { executablePath: packaged(packagedApp), args: switches }),
        env: { ...(environment ?? definedEnvironment()), ...added },
        ...(cwd !== undefined && { cwd }),
        chromiumSandbox: true,
      })
      open.add(app)
      app.on("close", () => open.delete(app))
      const heard: LoggedError[] = []
      const hear = (error: LoggedError) => {
        heard.push(error)
        logged.push(error)
      }
      const context = app.context()
      context.on("console", (message) => {
        if (message.type() === "error")
          hear({
            kind: "console",
            text: message.text(),
            url: message.location().url,
            page: message.page()?.url() ?? "",
          })
      })
      context.on("weberror", (error) => {
        hear({
          kind: "uncaught",
          text: String(error.error()),
          url: error.location().url,
          page: error.page()?.url() ?? "",
        })
      })
      let output = ""
      const keep = (chunk: Buffer) => {
        output += chunk.toString()
      }
      app.process().stdout?.on("data", keep)
      app.process().stderr?.on("data", keep)
      await atLaunch?.(app)
      if (packagedApp === undefined) {
        if (beforeStart !== undefined) {
          await readFromMain(
            app,
            async () => {
              await Reflect.get(globalThis, "runbooksE2eLoaded")
              return true
            },
            undefined,
          )
          await beforeStart(app)
        }
        await runInMain(
          app,
          () => {
            const start: unknown = Reflect.get(globalThis, "runbooksE2eStart")
            if (typeof start !== "function") throw new Error("start-gate.mjs did not load")
            start()
          },
          undefined,
        )
      }
      if (
        packagedApp !== undefined &&
        !(await readFromMain(app, ({ app: electronApp }) => electronApp.isPackaged, undefined))
      )
        throw new Error(`${packagedApp} started an app that is not packaged.`)
      const page = await app.firstWindow()
      await expectFirstDraw(page)
      return {
        app,
        page,
        output: () => {
          if (packagedApp !== undefined)
            throw new Error(
              "A packaged launch has no start gate, so its output() may miss any of main's output: read it in a spec that isn't tagged @packaged.",
            )
          return output
        },
        mainOutput: async () => {
          if (packagedApp !== undefined)
            throw new Error(
              "A packaged launch has no start gate, so it keeps nothing of what main writes: read it in a spec that isn't tagged @packaged.",
            )
          return readFromMain(
            app,
            () => {
              const writes: unknown = Reflect.get(globalThis, "runbooksE2eWrites")
              if (typeof writes !== "function") throw new Error("start-gate.mjs did not load")
              const written: unknown = writes()
              if (typeof written !== "string") throw new Error("start-gate.mjs kept no text")
              return written
            },
            undefined,
          )
        },
        errors: () => ofTheApp(heard),
      }
    })
    // Console messages arrive over each page's own session, so a round trip on it hands over any still unheard.
    for (const app of open)
      for (const shown of app.windows())
        if (shown.url().startsWith(APP_PAGES))
          await shown.evaluate(() => undefined).catch(() => undefined)
    const verdict = verdictOf(logged, named)
    for (const app of open) await app.close()
    expect(verdict, CONSOLE_CHECK).toEqual({ unexpected: [], unmatched: [] })
  },
  launchAgain: async ({ userDataDir, packagedApp }, use) => {
    await use(
      (args, options = {}) =>
        new Promise((resolve, reject) => {
          const switches = switchesOf(userDataDir, args)
          const child = spawn(
            packagedApp === undefined ? electronBinary() : packaged(packagedApp),
            packagedApp === undefined ? [MAIN, ...switches] : switches,
            {
              stdio: ["ignore", "pipe", "pipe"],
              env: { ...definedEnvironment(), ...INSECURE_SESSION_KEY },
              ...(options.cwd !== undefined && { cwd: options.cwd }),
            },
          )
          let output = ""
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()))
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()))
          const timer = setTimeout(() => {
            child.kill("SIGKILL")
            reject(new Error(`The second launch did not end within ${ENDED_WITHIN} ms:\n${output}`))
          }, ENDED_WITHIN)
          child.on("error", reject)
          child.on("exit", (code) => {
            clearTimeout(timer)
            resolve({ code, output })
          })
        }),
    )
  },
})

function packaged(executable: string): string {
  if (!fs.existsSync(executable))
    throw new Error(`No packaged app at ${executable}: \`just package-local\` makes it.`)
  return executable
}

function electronBinary(): string {
  const binary: unknown = createRequire(import.meta.url)("electron")
  if (typeof binary !== "string") throw new Error("The electron package did not name its binary.")
  return binary
}

function definedEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}

/** Code page.evaluate runs is DevTools code, which Chromium lets evaluate strings whatever the CSP says. */
export function runAsPage(app: ElectronApplication, script: string): Promise<unknown> {
  return readFromMain(
    app,
    ({ BrowserWindow }, code) => {
      const [appWindow] = BrowserWindow.getAllWindows()
      if (!appWindow) throw new Error("the app has no window")
      return appWindow.webContents.executeJavaScript(code)
    },
    script,
  )
}

export function clickMenuItem(app: ElectronApplication, labels: readonly string[]): Promise<void> {
  return runInMain(
    app,
    ({ BrowserWindow, Menu }, itemPath) => {
      let items = Menu.getApplicationMenu()?.items ?? []
      let item: Electron.MenuItem | undefined
      for (const label of itemPath) {
        item = items.find((candidate) => candidate.label === label)
        if (!item) throw new Error(`no menu item ${itemPath.join(" > ")}`)
        items = item.submenu?.items ?? []
      }
      const [win] = BrowserWindow.getAllWindows()
      if (!item || !win) throw new Error(`no window to click ${itemPath.join(" > ")} in`)
      item.click(undefined, win, win.webContents)
    },
    labels,
  )
}

export async function chooseInSessionMenu(page: Page, item: string): Promise<void> {
  await page.locator(".title-bar-session").click()
  await page.getByRole("menuitem", { name: item, exact: true }).click()
}

/** Keeps what the window copies in the page, off the clipboard every app shares. */
export const standInForClipboard = (page: Page): Promise<void> =>
  page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: (text: string) => {
        document.body.dataset["copied"] = text
        return Promise.resolve()
      },
    })
  })

export const copiedBy = (page: Page): Promise<string | undefined> =>
  page.evaluate(() => document.body.dataset["copied"])

/** The event macOS emits when Finder opens a file with the app; a click in Finder shows only in a packaged app. */
export async function openFileEvent(app: ElectronApplication, file: string): Promise<void> {
  await runInMain(
    app,
    ({ app: electronApp }, opened) => {
      const event = new Event("open-file", { cancelable: true })
      electronApp.emit("open-file", event, opened)
      const earlier: unknown = Reflect.get(globalThis, "openFilePrevented")
      Object.assign(globalThis, {
        openFilePrevented: [...(Array.isArray(earlier) ? earlier : []), event.defaultPrevented],
      })
    },
    file,
  )
}

/** getByRole's `name` matches any heading whose name holds it, so a note or prompt outside the body could match. */
export const runbookHeading = (page: Page, name: string): Locator =>
  page.locator(".runbook-body").getByRole("heading", { name })

export async function expectFirstDraw(page: Page): Promise<void> {
  await expect(
    page.getByRole("banner").getByRole("button", { name: "Menu" }),
    "the window drew its title bar",
  ).toBeVisible(FIRST_DRAW)
}

/** The contents panel, opened over the page where it isn't beside it. */
export async function contentsPanel(page: Page): Promise<Locator> {
  const panel = page.getByRole("navigation", { name: "Contents", exact: true })
  const button = page
    .getByRole("navigation", { name: "Chapters", exact: true })
    .getByRole("button", { name: "Contents" })
  // A window on its way to a new width can bring the panel and take the button away.
  await expect(async () => {
    if (!(await panel.isVisible())) await button.click({ timeout: 2_000 })
    await expect(panel).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  return panel
}

export async function trust(page: Page) {
  const prompt = page.getByRole("region", { name: "Trust this runbook" })
  await prompt.getByRole("button", { name: "I trust this runbook" }).click()
  await expect(prompt).toHaveCount(0)
}

export async function expectCleanRunbook(
  page: Page,
  {
    warnings = [],
    timeout,
  }: { readonly warnings?: ReadonlyArray<string | RegExp>; readonly timeout?: number } = {},
): Promise<void> {
  await expect(page.locator("article.runbook, p.failed")).toBeVisible(
    timeout === undefined ? {} : { timeout },
  )
  await expect(page.locator("p.failed"), "the Failed view").toHaveText([])
  await expect(
    page.getByRole("list", { name: "Warnings" }).locator(".issues-message"),
    "Warnings",
  ).toHaveText(warnings)
  await expect(page.locator(".unknown-parts"), "the parts the window can't show").toHaveText([])
  await expect(
    page
      .getByRole("list", { name: "Configuration errors", includeHidden: true })
      .getByRole("listitem", { includeHidden: true }),
    "Configuration errors",
  ).toHaveText([])
}

export async function recordSentToPage(app: ElectronApplication): Promise<() => Promise<string[]>> {
  await runInMain(
    app,
    ({ BrowserWindow }) => {
      const [appWindow] = BrowserWindow.getAllWindows()
      if (!appWindow) throw new Error("the app has no window")
      const sent: string[] = []
      Object.assign(globalThis, { sentToPage: sent })
      const send = appWindow.webContents.send.bind(appWindow.webContents)
      appWindow.webContents.send = (channel, ...args) => {
        sent.push(String(args[0]))
        send(channel, ...args)
      }
    },
    undefined,
  )
  return () =>
    readFromMain(app, () => [...(Reflect.get(globalThis, "sentToPage") as string[])], undefined)
}

export interface Received {
  readonly via: "message" | "invoke" | "sendSync"
  readonly channel: string
  readonly ports: number
  readonly args: ReadonlyArray<string | { readonly notAString: string }>
}

export interface ReceivedByPage {
  readonly received: ReadonlyArray<Received>
  readonly unwrapped: ReadonlyArray<string>
}

/** Electron's dispatch never calls `ipcRenderer.emit`, so the recorder wraps each way to add a listener. */
const RECORDER = `"use strict"
const { contextBridge, ipcRenderer } = require("electron")
const received = []
const wrappers = new WeakSet()
const wrapped = new Map()
const asText = (value) =>
  typeof value === "string" ? value : { notAString: Object.prototype.toString.call(value) }
const record = (via, channel, ports, args) =>
  received.push({ via, channel: String(channel), ports, args: args.map(asText) })
const wrapperOf = (channel, listener) => {
  if (!wrapped.has(channel)) wrapped.set(channel, new WeakMap())
  const made = wrapped.get(channel)
  if (!made.has(listener)) {
    const wrapper = function (event, ...args) {
      const ports = event !== null && typeof event === "object" && Array.isArray(event.ports) ? event.ports.length : 0
      record("message", channel, ports, args)
      return listener.call(this, event, ...args)
    }
    wrappers.add(wrapper)
    made.set(listener, wrapper)
  }
  return made.get(listener)
}
for (const name of ["on", "addListener", "once", "prependListener", "prependOnceListener"]) {
  const add = ipcRenderer[name]
  ipcRenderer[name] = function (channel, listener) {
    return add.call(this, channel, typeof listener === "function" ? wrapperOf(channel, listener) : listener)
  }
}
for (const name of ["off", "removeListener"]) {
  const remove = ipcRenderer[name]
  ipcRenderer[name] = function (channel, listener) {
    return remove.call(this, channel, wrapped.get(channel)?.get(listener) ?? listener)
  }
}
const invoke = ipcRenderer.invoke
ipcRenderer.invoke = function (channel, ...args) {
  return invoke.call(this, channel, ...args).then((reply) => {
    record("invoke", channel, 0, [reply])
    return reply
  })
}
const sendSync = ipcRenderer.sendSync
ipcRenderer.sendSync = function (channel, ...args) {
  const reply = sendSync.call(this, channel, ...args)
  record("sendSync", channel, 0, [reply])
  return reply
}
contextBridge.exposeInMainWorld("receivedByPage", {
  read: () => ({
    received: received.slice(),
    unwrapped: ipcRenderer
      .eventNames()
      .flatMap((channel) =>
        ipcRenderer.listeners(channel).filter((listener) => !wrappers.has(listener)).map(() => String(channel)),
      ),
  }),
})
`

/** The page has no `ipcRenderer` (sandbox, context isolation), so only its preload gets what main sends. */
export async function recordReceivedByPage(
  launched: Launched,
  folder: string,
): Promise<() => Promise<ReceivedByPage>> {
  const filePath = path.join(folder, "record-received.cjs")
  fs.writeFileSync(filePath, RECORDER)
  await runInMain(
    launched.app,
    ({ BrowserWindow }, file) => {
      const [appWindow] = BrowserWindow.getAllWindows()
      if (!appWindow) throw new Error("the app has no window")
      appWindow.webContents.session.registerPreloadScript({ type: "frame", filePath: file })
    },
    filePath,
  )
  await launched.page.reload()
  await expectFirstDraw(launched.page)
  return () =>
    launched.page.evaluate(() =>
      (Reflect.get(window, "receivedByPage") as { read: () => ReceivedByPage }).read(),
    )
}

export async function sizeWindow(
  app: ElectronApplication,
  page: Page,
  width: number,
  height: number,
) {
  await resizeMainWindow(app, width, height)
  await expect
    .poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]), {
      message: `This test needs a ${width}x${height} window, which this screen may be too small for.`,
    })
    .toEqual([width, height])
  // The contents panel folds a frame after the window has its new width.
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
      }),
  )
}

export async function topAbove(panel: Locator, field: Locator) {
  await panel.evaluate(async (drawn) => {
    await Promise.allSettled(drawn.getAnimations().map(({ finished }) => finished))
  })
  const [own, box] = [await panel.boundingBox(), await field.boundingBox()]
  if (own === null || box === null) throw new Error("It isn't drawn.")
  expect(own.y, "the list's top is inside the window").toBeGreaterThanOrEqual(0)
  expect(own.y + own.height, "the list is above its field").toBeLessThanOrEqual(box.y)
  expect(box.y, "the field is low in the window").toBeGreaterThan(400)
  expect(box.y, "the field is in the window").toBeLessThan(600)
  return own.y
}

export async function zoomTo200(app: ElectronApplication, page: Page) {
  const width = await page.evaluate(() => window.innerWidth)
  await runInMain(
    app,
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(2),
    undefined,
  )
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width / 2)
}

/** Once the page is at rest, how far the step is from where a landing on it ends. */
export const offItsPlace = (step: Locator) =>
  step.evaluate(
    (element) =>
      new Promise<number>((done) => {
        let top = element.getBoundingClientRect().top
        let still = 0
        const look = () => {
          const now = element.getBoundingClientRect().top
          still = now === top ? still + 1 : 0
          top = now
          if (still < 30) return void requestAnimationFrame(look)
          element.scrollIntoView({ block: "center", behavior: "instant" })
          done(Math.abs(element.getBoundingClientRect().top - top))
        }
        requestAnimationFrame(look)
      }),
  )

const DRAG_THRESHOLD = 4

/** How far inside the handle's edge `dragBy` presses: past any rounding of the point to a whole pixel. */
const PRESS_INSET = 2

/** Linux CI's X server sends a button-less move mid-drag that releases the handle, so each move lands on it. */
export async function dragBy(page: Page, handle: Locator, dx: number): Promise<void> {
  const box = await handle.boundingBox()
  if (!box) throw new Error("The handle isn't on screen")
  const past = DRAG_THRESHOLD + 0.5
  if (PRESS_INSET + past > box.width - PRESS_INSET)
    throw new Error(
      `The handle is ${box.width}px wide: a press can't pass the ${DRAG_THRESHOLD}px drag threshold on it`,
    )
  const x = dx < 0 ? box.x + box.width - PRESS_INSET : box.x + PRESS_INSET
  const y = box.y + box.height / 2
  const first = Math.abs(dx) > past ? Math.sign(dx) * past : 0
  await page.mouse.move(x, y)
  await page.mouse.down()
  if (first !== 0) await page.mouse.move(x + first, y)
  await page.mouse.move(x + dx, y, {
    steps: Math.max(1, Math.ceil(Math.abs(dx - first) / (box.width / 4))),
  })
  await page.mouse.up()
}

/**
 * Points at a row in several moves, as a hand does: lists and menus skip one that reports no movement,
 * as the first does after the pointer left the window. Another worker's window that opens or closes on
 * CI's X screen takes the pointer at any moment. Only then does this point again when `holds` fails.
 */
export async function pointAt(row: Locator, holds: () => Promise<void>): Promise<void> {
  const page = row.page()
  await row.hover()
  const box = await row.boundingBox()
  if (!box) throw new Error("The row isn't on screen")
  const pointer = await page.evaluateHandle(({ x, y, width, height }) => {
    const seen = { taken: false }
    const take = () => {
      seen.taken = true
    }
    document.documentElement.addEventListener("pointerleave", take)
    document.addEventListener(
      "pointermove",
      ({ clientX, clientY }) => {
        if (clientX < x || clientX > x + width || clientY < y || clientY > y + height) take()
      },
      { capture: true },
    )
    return seen
  }, box)
  await page.mouse.move(box.x + box.width / 2 + 8, box.y + box.height / 2, { steps: 4 })
  try {
    await holds()
  } catch (error) {
    if (!(await pointer.evaluate(({ taken }) => taken))) throw error
    await pointAt(row, holds)
  }
}

export function patchedTestdata(
  folder: string,
  runbook: string,
  patches: ReadonlyArray<string>,
): string {
  const root = path.join(import.meta.dirname, "..")
  fs.mkdirSync(folder, { recursive: true })
  const into = fs.realpathSync(folder)
  const copy = path.join(into, "testdata", runbook)
  fs.cpSync(path.join(root, "testdata", runbook), copy, { recursive: true })
  for (const patch of patches) {
    const file = path.join(root, "baseline", "behaviour-changes", patch)
    execFileSync("git", ["apply", file], {
      cwd: into,
      env: {
        PATH: process.env.PATH ?? "",
        GIT_CEILING_DIRECTORIES: path.dirname(into),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdio: "pipe",
    })
    // git skips a path it can't apply there, and still exits 0: each file the patch changes must differ.
    const named = [...fs.readFileSync(file, "utf8").matchAll(/^diff --git a\/(\S+) /gmu)]
    const unchanged = named
      .map(([, name = ""]) => name)
      .filter((name) =>
        fs.readFileSync(path.join(into, name)).equals(fs.readFileSync(path.join(root, name))),
      )
    if (unchanged.length > 0)
      throw new Error(`${patch} left ${unchanged.join(", ")} unchanged: git skipped it.`)
  }
  return copy
}

export async function recordBrowserOpens(
  app: ElectronApplication,
): Promise<() => Promise<unknown>> {
  await runInMain(
    app,
    ({ shell }) => {
      const opened: string[] = []
      Object.assign(globalThis, { opened })
      shell.openExternal = async (url) => void opened.push(url)
    },
    undefined,
  )
  return () => readFromMain(app, () => Reflect.get(globalThis, "opened"), undefined)
}

export async function renewing(block: Locator, action: () => Promise<unknown>): Promise<void> {
  const nextRun = block.locator(".next-run")
  const before = await nextRun.getAttribute("data-next-run")
  if (before === null) throw new Error("The block draws no next run.")
  await action()
  await expect(nextRun).not.toHaveAttribute("data-next-run", before)
}

/** Lets Linux's hardcoded key encrypt, where there is no secret service. */
export const INSECURE_SESSION_KEY = { RUNBOOKS_TEST_INSECURE_SESSION_KEY: "1" }

export const NO_SESSION_KEY = { RUNBOOKS_TEST_INSECURE_SESSION_KEY: "" }

/** Makes the OS's open dialog, which can't be driven, pick `picked` at each open from now on. */
export const dialogPicks = (app: ElectronApplication, picked: string) =>
  runInMain(
    app,
    ({ dialog }, folder) => {
      const shown: Array<unknown> = []
      Object.assign(globalThis, { dialogShown: shown })
      dialog.showOpenDialog = (async (_window: unknown, options: unknown) => {
        shown.push(options)
        return { canceled: false, filePaths: [folder] }
      }) as never
    },
    picked,
  )

export const dialogShown = (app: ElectronApplication) =>
  readFromMain(app, () => Reflect.get(globalThis, "dialogShown") as unknown, undefined)

/** The narrow layout's hidden copy of the panel stays in the page, so matches are limited to what is on screen. */
export const panelText = (within: Page | Locator, text: string | RegExp): Locator =>
  within.getByText(text, { exact: true }).filter({ visible: true })

function recordRefusals() {
  const refused: string[] = []
  Object.assign(globalThis, { refusedByPolicy: refused })
  document.addEventListener("securitypolicyviolation", (event) => {
    refused.push(`${event.effectiveDirective} ${event.blockedURI}`)
  })
}

export const refusalsOf =
  (page: Page): (() => Promise<string[]>) =>
  () =>
    page.evaluate(() => [...(Reflect.get(globalThis, "refusedByPolicy") as string[])])

export async function watchPolicy(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(recordRefusals)
  return refusalsOf(page)
}

export async function watchPolicyFromStart(app: ElectronApplication): Promise<void> {
  await app.context().addInitScript(recordRefusals)
}

export const filesNamed = (folder: string, name: string): string[] =>
  fs
    .readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => path.basename(file) === name)

export const writtenNamed = (userData: string, name: string): string[] =>
  filesNamed(userData, name).filter((file) =>
    file.startsWith(path.join("v1", "sessions", "dirs") + path.sep),
  )

/** The window shows a new width or panel before the file has it: wait for it here before the app closes. */
export const savedSetting = (userDataDir: string, setting: string): unknown => {
  const file = path.join(userDataDir, "settings.json")
  return fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, "utf8")).settings?.[setting]
    : undefined
}

export const cardOf = (page: Page, id: string): Locator =>
  page.locator(`#runbook-block-${id}`).getByLabel("Signed in as").locator("dt, dd")

export const pageHolds = (page: Page, value: string, besides?: string): Promise<boolean> =>
  page.evaluate(
    ([held, left]) => {
      const copy = document.documentElement.cloneNode(true) as Element
      if (left !== undefined) for (const node of copy.querySelectorAll(left)) node.remove()
      const typed = [...document.querySelectorAll("input, textarea, select")]
        .filter((field) => left === undefined || field.closest(left) === null)
        .map((field) => (field as HTMLInputElement).value)
      return [document.title, copy.outerHTML, ...typed].some((text) => text.includes(held))
    },
    [value, besides] as const,
  )
