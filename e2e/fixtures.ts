/**
 * How the app's specs launch it: the build in app-out/ (`just
 * build`), each launch on a user data folder of the test's own
 * (`--user-data-dir`), so no spec reads or writes the real one, and with
 * Chromium's sandbox kept (`chromiumSandbox: true`), so the renderer runs
 * as it does for a user. Every launch passes `--use-mock-keychain`
 * (`MOCK_KEYCHAIN`), so the app's safeStorage never opens the macOS
 * Keychain, whose prompt would block main. Each launch holds the app's start
 * until the fixture reads main's output (`START_GATE`).
 *
 * With `packagedApp` set (e2e/playwright.packaged.config.ts), each launch is
 * that packaged executable's instead, on the same switches.
 */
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
import { readFromMain, runInMain } from "./main-process.ts"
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

/**
 * Chromium's switch for an in-memory safeStorage key. macOS asks for the
 * login Keychain once the Electron binary changes, and that prompt blocks
 * main until someone answers it. Other platforms ignore it.
 */
const MOCK_KEYCHAIN = "--use-mock-keychain"

/** Loaded into main ahead of the app: `app.whenReady()` waits for `runbooksE2eStart()`. */
const START_GATE = path.join(import.meta.dirname, "start-gate.mjs")

/** The renderer's page, as the window shows it: from the app's own scheme (packages/app-main/src/pageScheme.ts). */
export const PAGE = `${APP_PAGES}index.html`

export interface Launched {
  readonly app: ElectronApplication
  readonly page: Page
  /**
   * What the main process has written to its standard output and error so
   * far, from when its app starts: all of it but what main writes as it
   * loads, before `app.whenReady()`. A packaged launch's throws: with no
   * start gate the fixture listens only once the app runs, so it can miss
   * any of main's output, and an assertion that output holds no secret
   * would pass on nothing. It holds what Chromium's processes write to the
   * same streams too, which on Linux CI can land between two lines of one
   * message of main's: read a message of several lines with `mainOutput`.
   */
  readonly output: () => string
  /**
   * What main's own code has written to its standard output and error so
   * far, in order, from where main starts (start-gate.mjs), and none of
   * what other processes wrote to the same streams. It reads through main,
   * so it settles later, as `expect.poll` takes it. A packaged launch has
   * no start gate: it rejects.
   */
  readonly mainOutput: () => Promise<string>
  /**
   * The errors this app's page has logged so far, as the teardown's check
   * counts them (`consoleErrors`), in the order Playwright heard them.
   */
  readonly errors: () => ReadonlyArray<LoggedError>
}

/**
 * How a test launches the app. By default it passes `--user-data-dir`
 * naming the test's folder. `defaultUserData` launches without it, with the
 * environment added, to see where the app keeps its user data by itself.
 * `env` adds to the app's environment, `args` to its command line, as a
 * runbook to open, and `cwd` is the folder it starts in. `settings` are
 * written to the settings file in `userDataDir` before the launch, as the
 * app saves them: the settings a person changed, the rest their defaults.
 * `beforeStart` runs once the app's top level has run and before its start is
 * released (start-gate.mjs), so a test can do what the OS does to an app
 * that is not ready yet, as macOS's `open-file` for a double-click that
 * starts it. A packaged app has no start gate, so it takes none.
 */
export interface LaunchOptions {
  readonly defaultUserData?: { readonly env: Readonly<Record<string, string>> }
  readonly env?: Readonly<Record<string, string>>
  readonly args?: ReadonlyArray<string>
  readonly cwd?: string
  readonly settings?: Readonly<Record<string, unknown>>
  readonly beforeStart?: (app: ElectronApplication) => Promise<void>
}

/** The settings file's version (SETTINGS_VERSION in packages/core/src/engine/settings.ts). */
const SETTINGS_VERSION = 1

/** How a launch that opens no window ended. */
export interface Ended {
  /** The exit code, or null when a signal ended it. */
  readonly code: number | null
  /** What it wrote to its standard output and error. */
  readonly output: string
}

/** How long a launch that opens no window may take to end. */
const ENDED_WITHIN = 30_000

/**
 * The wait for a page's first draw after it loads. Its first render, which
 * draws the title bar, waits for the settings' theme or 2 seconds
 * (FIRST_THEME_WAIT_MILLIS, packages/app-renderer/src/main.tsx), and the
 * runbook follows the engine's answer; on a cold start under CI's Xvfb that
 * render can come past expect's 5 seconds. The old kitchen-sink spec gave
 * its first heading 60 (electron/e2e/kitchen-sink.spec.ts:75), which here
 * is the whole test's (e2e/playwright.config.ts); half leaves the rest of
 * the test its time, and a page that never draws still fails.
 */
export const FIRST_DRAW = { timeout: 30_000 }

/** What the teardown's check of the window's errors says when it fails. */
const CONSOLE_CHECK =
  "The window logged errors the test doesn't expect (unexpected), or didn't log ones it does (unmatched). Fix the window, or name each error the test logs on purpose with test.use({ consoleErrors: { named: [...] } })"

export const test = base.extend<{
  /**
   * The packaged app's executable to launch in place of the build in
   * app-out/, from a config's `use`; none unless set. A packaged app loads
   * no `-r` module, so its launches have no start gate: `output` throws,
   * and the window's first page may log before the fixture hears it.
   */
  packagedApp: string | undefined
  /**
   * The errors the window logs on purpose in this test, each a pattern its
   * text matches, set with `test.use({ consoleErrors: { named: [...] } })`
   * in a describe of the test's own; none unless set. After the test, each
   * error the app's page logged in an app it launched (a console message
   * of type "error", or an exception nothing caught) must match one, and
   * each must match one. The patterns sit in an object: Playwright would
   * misread a list of them (`NamedErrors`).
   */
  consoleErrors: NamedErrors
  /**
   * A user data folder of the test's own, in its output folder, removed
   * after it. A worker killed mid-test (a teardown past its timeout) leaves
   * it to the next run, which empties the output folder.
   */
  userDataDir: string
  /** Launches the app, on `userDataDir` unless told otherwise, and waits for its page. Each app still open is closed after the test. */
  launch: (options?: LaunchOptions) => Promise<Launched>
  /**
   * Launches the app again on `userDataDir` with `args`, from `cwd` (this
   * process's folder unless told otherwise), as a person would while it
   * runs, and waits for that launch to end. It opens no window, so
   * Playwright does not drive it.
   */
  launchAgain: (args: ReadonlyArray<string>, options?: { readonly cwd?: string }) => Promise<Ended>
}>({
  packagedApp: [undefined, { option: true }],
  consoleErrors: CONSOLE_ERRORS_OPTION,
  userDataDir: async ({}, use, testInfo) => {
    const made = testInfo.outputPath("user-data")
    fs.mkdirSync(made, { recursive: true })
    // Electron reports the folder with symlinks resolved.
    const dir = fs.realpathSync(made)
    await use(dir)
    fs.rmSync(dir, { recursive: true, force: true })
  },
  launch: async ({ userDataDir, consoleErrors, packagedApp }, use) => {
    const named = namedIn(consoleErrors)
    const open = new Set<ElectronApplication>()
    const logged: LoggedError[] = []
    await use(async (options = {}) => {
      const { defaultUserData, env, args = [], cwd, settings, beforeStart } = options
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
      const added = { ...defaultUserData?.env, ...env }
      const switches = defaultUserData
        ? [MOCK_KEYCHAIN, ...args]
        : [MOCK_KEYCHAIN, `--user-data-dir=${userDataDir}`, ...args]
      // On Linux, Playwright adds --no-sandbox unless it's told to keep Chromium's sandbox.
      const app = await electron.launch({
        ...(packagedApp === undefined
          ? { args: ["-r", START_GATE, MAIN, ...switches] }
          : { executablePath: packaged(packagedApp), args: switches }),
        ...(Object.keys(added).length > 0 && { env: { ...definedEnvironment(), ...added } }),
        ...(cwd !== undefined && { cwd }),
        chromiumSandbox: true,
      })
      open.add(app)
      app.on("close", () => open.delete(app))
      // Heard from before the start, so the window's first page load is too.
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
      if (packagedApp === undefined) {
        if (beforeStart !== undefined) {
          // Settles once the app's top level has run, and so registered what it listens for.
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
    // A page's console messages reach Playwright over that page's own
    // session, and what a test reads through main (runAsPage) over another,
    // so a test can end before the last message its page logged is heard.
    // A round trip on each app page's session hands over every message the
    // page logged before it. A page that can't answer (closed, crashed, or
    // between documents) has nothing more to hand over on it.
    for (const app of open)
      for (const shown of app.windows())
        if (shown.url().startsWith(APP_PAGES))
          await shown.evaluate(() => undefined).catch(() => undefined)
    // Read before the apps close: what a window logs as the teardown closes it is no test's.
    const verdict = verdictOf(logged, named)
    for (const app of open) await app.close()
    expect(verdict, CONSOLE_CHECK).toEqual({ unexpected: [], unmatched: [] })
  },
  launchAgain: async ({ userDataDir, packagedApp }, use) => {
    await use(
      (args, options = {}) =>
        new Promise((resolve, reject) => {
          const switches = [MOCK_KEYCHAIN, `--user-data-dir=${userDataDir}`, ...args]
          // Chromium's sandbox stays on: nothing here passes --no-sandbox.
          const child = spawn(
            packagedApp === undefined ? electronBinary() : packaged(packagedApp),
            packagedApp === undefined ? [MAIN, ...switches] : switches,
            {
              stdio: ["ignore", "pipe", "pipe"],
              env: definedEnvironment(),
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

/** `executable`, a packaged app's, once it is there. */
function packaged(executable: string): string {
  if (!fs.existsSync(executable))
    throw new Error(`No packaged app at ${executable}: \`just package-local\` makes it.`)
  return executable
}

/** The Electron binary, as Playwright finds it: the electron package's main export. */
function electronBinary(): string {
  const binary: unknown = createRequire(import.meta.url)("electron")
  if (typeof binary !== "string") throw new Error("The electron package did not name its binary.")
  return binary
}

/** This process's environment, less the names it holds no value for. */
function definedEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}

/**
 * What `script` gives when it runs as the page's own script. Code that
 * page.evaluate runs is DevTools code, which Chromium lets evaluate strings
 * whatever the page's CSP says, so this runs it through the window's
 * executeJavaScript.
 */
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

/**
 * Clicks the native menu item at `labels`, a top-level menu and then an
 * item in it, as a click in the menu bar does: with the app's window
 * focused.
 */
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

/**
 * A heading in the runbook's own text, by its name. `getByRole`'s `name`
 * matches any heading whose name holds it, case aside, and a note or prompt
 * outside the runbook's body may have one. So this looks in the body alone.
 */
export const runbookHeading = (page: Page, name: string): Locator =>
  page.locator(".runbook-body").getByRole("heading", { name })

/** Waits for `page`'s first draw after it loads: the window launched or reloaded, or another opened. */
export async function expectFirstDraw(page: Page): Promise<void> {
  await expect(
    page.getByRole("banner").getByRole("img", { name: "Gruntwork Runbooks" }),
    "the window drew its title bar",
  ).toBeVisible(FIRST_DRAW)
}

/** Trusts the runbook through the trust prompt. */
export async function trust(page: Page) {
  const prompt = page.getByRole("region", { name: "Trust this runbook" })
  await prompt.getByRole("button", { name: "I trust this runbook" }).click()
  await expect(prompt).toHaveCount(0)
}

/**
 * Asserts the window draws the runbook it has open with nothing wrong in
 * it, once it has drawn the runbook or failed to: not the Failed view
 * (app.tsx), in its Warnings list exactly `warnings`, in order, none unless
 * given, no note on parts it can't show (runbook.tsx), and no block's
 * Configuration errors (frame.tsx). It waits `timeout` for the draw,
 * expect's own unless given.
 */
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
    page.getByRole("list", { name: "Warnings" }).getByRole("listitem"),
    "Warnings",
  ).toHaveText(warnings)
  await expect(page.locator(".unknown-parts"), "the parts the window can't show").toHaveText([])
  // A chapter not shown hides its blocks, and their errors count too.
  await expect(
    page
      .getByRole("list", { name: "Configuration errors", includeHidden: true })
      .getByRole("listitem", { includeHidden: true }),
    "Configuration errors",
  ).toHaveText([])
}

/** Has main record every message it sends the app's window, and returns a reader of them. */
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

/** A message the page's preload got from main, as `recordReceivedByPage` records it. */
export interface Received {
  /** How it came: to a listener on a channel, or as the reply to an `invoke` or a `sendSync`. */
  readonly via: "message" | "invoke" | "sendSync"
  readonly channel: string
  /** The MessagePorts it carried: a port would bring further messages past the recorder. */
  readonly ports: number
  /** Each of its arguments, or the reply: a string, or what kind of value it was instead. */
  readonly args: ReadonlyArray<string | { readonly notAString: string }>
}

/** What the page's preload got from main, and each listener on `ipcRenderer` the recorder did not wrap. */
export interface ReceivedByPage {
  readonly received: ReadonlyArray<Received>
  /** The channel of each such listener: a message to it would reach the preload unrecorded. */
  readonly unwrapped: ReadonlyArray<string>
}

/**
 * The recorder, as a preload of the window's session: it runs in the
 * preload's world before the app's preload, on the same `ipcRenderer`.
 * Electron hands a message on a public channel, whatever sent it
 * (`webContents.send`, `sendToFrame`, a frame's `send`, `postMessage`), to
 * the listeners on `ipcRenderer` for that channel, so the recorder wraps
 * every way to add one, and the two ways a preload gets a reply, `invoke`
 * and `sendSync`. It does not wrap `ipcRenderer.emit`: Electron's
 * dispatch does not call it.
 */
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

/**
 * Has the window's page record every message it gets from main, where its
 * preload gets it, and returns a reader of them. The page has no
 * `ipcRenderer` (sandbox and context isolation), so what main sends reaches
 * it only through its preload. This registers the recorder as a preload of
 * the window's session, in `folder`, and reloads the page; main keeps its
 * sessions across the reload.
 */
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

/**
 * How far a press moves before the divider drags: the window's
 * `DRAG_THRESHOLD` (packages/app-renderer/src/files/width.ts), which
 * e2e/dragThreshold.test.ts holds this to.
 */
const DRAG_THRESHOLD = 4

/** How far inside the handle's edge `dragBy` presses: past any rounding of the point to a whole pixel. */
const PRESS_INSET = 2

/**
 * Drags `handle` `dx` pixels to the right, or to the left when negative.
 * Each move lands on the handle even once it has lost the pointer capture:
 * on the Linux CI runner the X server sends a move with no button held, at
 * its own pointer, mid-drag, which releases it. The handle stays put until
 * a press moves past `DRAG_THRESHOLD`, so the press starts `PRESS_INSET`
 * inside the edge the drag leaves from (at a device scale of 1, a point
 * half a pixel inside rounds onto the Files panel) and its first move goes
 * just past the threshold, still on the handle. From there the handle
 * follows the pointer, in steps of a quarter of its width.
 */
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
 * A copy of `runbook`, a folder under testdata/, in `folder`, with each of
 * `patches` (baseline/behaviour-changes/) applied: the runbook as this app
 * needs it, with the behaviour changes since 0.35 and earlier
 * (baseline/behaviour-changes.ts).
 * Returns the copy's folder, its symlinks resolved, as Electron reports
 * it. Each patch must change files of `runbook` alone. git applies them
 * outside any repository, reading no config of the person's: inside one,
 * as a test's output folder is, it skips each path outside its working
 * folder.
 */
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

/** Has main record each URL it would open in the browser, and returns a reader of that list. */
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

/**
 * Does `action`, then waits until `block`'s frame draws a new next run, its
 * version (`data-next-run`) another: a Run then sends the new one. For an
 * action that renews the version and changes nothing else the frame draws,
 * as a value typed in a form before its first Submit, whose readers get
 * its starting values until then. A Run clicked before would be refused.
 */
export async function renewing(block: Locator, action: () => Promise<unknown>): Promise<void> {
  const nextRun = block.locator(".next-run")
  const before = await nextRun.getAttribute("data-next-run")
  if (before === null) throw new Error("The block draws no next run.")
  await action()
  await expect(nextRun).not.toHaveAttribute("data-next-run", before)
}
