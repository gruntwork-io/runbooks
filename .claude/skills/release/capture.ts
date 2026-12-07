/**
 * Takes a picture for the release notes from the build in app-out/ (`just
 * build`): a still of one block, or a recording of one block's run. Run it
 * from the repository's root under Node, which Playwright's Electron needs:
 *
 *   mise x node -- node .claude/skills/release/capture.ts <runbook> <block-id> <out>
 *     [--run <block-id>]... [--env NAME=VALUE]... [--theme light|dark]
 *
 * - `<out>`'s extension picks the picture. `.png`, or `.webp` (lossless,
 *   through cwebp): the block at 2x, laid out in a page 1440 wide. `.mp4`
 *   (H.264 through ffmpeg): the page at 1440x810 and 30 fps, a pointer
 *   gliding to the block's Run, Check or Generate button and clicking it,
 *   and the run to its end.
 * - Each `--run` block, in order, is run to Done first: its Run, Check or
 *   Generate button is clicked when it has one, and a block without one,
 *   such as a sign-in the fakes finish by themselves, is waited for.
 * - The window is never shown, so it never comes in front or takes focus:
 *   e2e/start-gate.mjs holds the app's start, and this patches the window's
 *   show before it lets the app go. The app runs with --use-mock-keychain,
 *   so it never opens the Keychain, on a folder of its own under /tmp that
 *   holds its user data and an empty home folder, removed when it closes.
 * - The app's environment is that empty HOME, PATH=/usr/bin:/bin:/usr/sbin:/sbin,
 *   SHELL=/bin/bash, TMPDIR=/tmp, LANG and RUNBOOKS_FAKE_CREDENTIALS=1, so
 *   AwsAuth, GoogleAuth and AzureAuth sign in against their fakes
 *   (blocks/fakes.ts), GitAuth takes a token at face value, and a script
 *   the runbook runs reads none of your dotfiles, such as git's identity.
 *   `--env` adds a variable or replaces one, HOME too.
 * - It refuses to write a picture whose text holds your home folder, user
 *   name or host name, and says where it saw it. It reads a still's block
 *   as it is shot, and a recording's whole page at every change to it,
 *   from before the first frame to after the last: the text shown and the
 *   fields' values.
 * - It checks that ffmpeg (a recording) or cwebp (a WebP) runs before it
 *   launches the app. A SIGINT or SIGTERM closes the app and removes its
 *   folder before the script exits.
 *
 * It prints the file it wrote, its size in pixels and its size in bytes,
 * tab-separated. Exit codes: 0 written, 1 failed, 2 usage.
 *
 * A picture that needs more steps than running blocks (typing in a form,
 * opening a tab) imports `openHidden`, `stillOf` and `record` from here
 * into a script of its own and does those steps between them.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { parseArgs } from "node:util"
import {
  _electron as electron,
  type CDPSession,
  type ElectronApplication,
  type Locator,
  type Page,
} from "@playwright/test"
import { runInMain } from "../../../e2e/main-process.ts"

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..")
const MAIN = path.join(ROOT, "app-out", "main", "index.js")
const START_GATE = path.join(ROOT, "e2e", "start-gate.mjs")

export const EXIT = { ok: 0, failed: 1, usage: 2 } as const

/** CSS pixels a picture's page is laid out in. A still's is tall, so that a long block is laid out whole. */
const STILL_PAGE = { width: 1440, height: 2400 } as const
const RECORDING_PAGE = { width: 1440, height: 810 } as const
/** Device pixels per CSS pixel. A recording's frames are scaled down to RECORDING_PAGE's size. */
const SCALE = 2
const FPS = 30

/** How long a pointer takes to glide to its target, and how long a recording holds after each step. */
const GLIDE_MS = 1300
const HOLD_MS = 1500

const FIRST_DRAW_MS = 30_000
const TRUST_MS = 10_000
const BUTTON_MS = 30_000
/** How long a block's run button may stay disabled after trust, while the engine settles the block. */
const ENABLED_MS = 10_000
/** How long one block's run may take before the capture gives up on it. */
const RUN_MS = 180_000
/** How long the app may take to close before it is killed. */
const CLOSE_MS = 5_000

/** The app's environment, but for HOME. `--env`, or `openHidden`'s `env`, adds to it or replaces. */
const BASE_ENV = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  SHELL: "/bin/bash",
  TMPDIR: "/tmp",
  LANG: "en_US.UTF-8",
  RUNBOOKS_FAKE_CREDENTIALS: "1",
} as const

/**
 * Chromium switches that keep a window that is never shown rendering as if
 * it were: its timers, animations and frames run at full rate.
 */
const RENDER_HIDDEN = [
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  "--disable-background-timer-throttling",
  "--hide-scrollbars",
]

/** The button that runs a block: a Command's Run, a Check's Check, a Template's Generate. */
const RUN_BUTTON = /^(Run|Check|Generate)$/

export type Theme = "light" | "dark"

/** What a block's id may hold (`ID_WORD` in blocks/core/contract.ts). */
const ID_WORD = /^[A-Za-z0-9_-]+$/

/**
 * The page's id for the frame of the block a runbook gives the id `block`:
 * the engine writes each `-` in a block's id as `_` (`BlockId` in
 * blocks/core/contract.ts, whose package name Node can't resolve).
 */
const frameIdOf = (block: string): string => `runbook-block-${block.replaceAll("-", "_")}`

/** The picture `<out>` names, by its extension. */
type Picture =
  | { readonly _tag: "Still"; readonly file: string; readonly format: "png" | "webp" }
  | { readonly _tag: "Recording"; readonly file: string }

/** A file written, with its size in pixels and in bytes. */
export interface Written {
  readonly file: string
  readonly width: number
  readonly height: number
  readonly bytes: number
}

/** Text a picture must not show, by what it is. */
export interface PrivateText {
  readonly what: string
  readonly pattern: RegExp
}

/** The app, launched and trusted, and how to close it. */
export interface Opened {
  readonly app: ElectronApplication
  readonly page: Page
  /** Closes the app and removes its folder. */
  readonly close: () => Promise<void>
}

/** A pointer drawn into the page, which a recording shows, and the clicks it makes. */
export interface Pointer {
  readonly click: (target: Locator) => Promise<void>
}

/** The frame of the block a runbook gives the id `block`. */
export const frameOf = (page: Page, block: string): Locator =>
  page.locator(`[id="${frameIdOf(block)}"]`)

/**
 * The close of each app open now, which a SIGINT or SIGTERM runs before the
 * script exits, and each scratch folder the script holds, which any exit
 * removes.
 */
const OPEN = new Set<() => Promise<void>>()
const FOLDERS = new Set<string>()
process.on("exit", () => {
  for (const folder of FOLDERS) fs.rmSync(folder, { recursive: true, force: true })
})
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void Promise.allSettled(Array.from(OPEN, (close) => close())).then(() =>
      process.exit(128 + os.constants.signals[signal]),
    )
  })

/**
 * Closes `app`, or kills it and the processes it started when it hasn't
 * closed in CLOSE_MS: Playwright starts it as the leader of its own
 * process group.
 */
async function closeApp(app: ElectronApplication): Promise<void> {
  // Read first: Playwright no longer knows the process once the app has closed.
  const { pid } = app.process()
  const closed = await Promise.race([
    app.close().then(
      () => true,
      () => false,
    ),
    // Unreferenced, so the script needn't wait it out once the app has closed.
    sleep(CLOSE_MS, undefined, { ref: false }).then(() => false),
  ])
  if (!closed && pid !== undefined)
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      // It exited meanwhile.
    }
}

/**
 * Launches the build in app-out/ with `runbook` open, its window never
 * shown, on a folder of its own under /tmp that holds its user data, with
 * the `theme` setting, and an empty home folder; lays the page out at
 * `size`, 2x; and trusts the runbook. The app's environment is BASE_ENV,
 * HOME that home folder, and `env` over them.
 */
export async function openHidden(
  runbook: string,
  options: {
    readonly env?: Readonly<Record<string, string>>
    readonly theme: Theme
    readonly size: { readonly width: number; readonly height: number }
  },
): Promise<Opened> {
  if (!fs.existsSync(MAIN))
    throw new Error(`No build at ${path.relative(ROOT, MAIN)}: run \`just build\` first.`)
  // Under /tmp, not the per-user temporary folder macOS names, which a block may show.
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/runbooks-capture-"))
  FOLDERS.add(root)
  const userData = path.join(root, "user-data")
  // Empty, so a script the runbook runs reads none of your dotfiles, such as git's identity.
  const home = path.join(root, "home")
  fs.mkdirSync(userData)
  fs.mkdirSync(home)
  fs.writeFileSync(
    path.join(userData, "settings.json"),
    `${JSON.stringify({ version: 1, settings: { theme: options.theme } })}\n`,
  )
  const launching = electron.launch({
    args: [
      "-r",
      START_GATE,
      MAIN,
      "--use-mock-keychain",
      `--user-data-dir=${userData}`,
      ...RENDER_HIDDEN,
      runbook,
    ],
    env: { HOME: home, ...BASE_ENV, ...options.env },
    chromiumSandbox: true,
  })
  let closing: Promise<void> | undefined
  // Once, though both the caller and a SIGTERM may ask; a launch under way is waited for, then closed.
  const close = () => {
    closing ??= (async () => {
      const launched = await launching.catch(() => undefined)
      if (launched) await closeApp(launched)
      fs.rmSync(root, { recursive: true, force: true })
      FOLDERS.delete(root)
      OPEN.delete(close)
    })()
    return closing
  }
  OPEN.add(close)
  try {
    const app = await launching
    // The app makes its window only once start-gate.mjs lets it start, so the patch is in place first.
    await runInMain(
      app,
      ({ BrowserWindow }) => {
        BrowserWindow.prototype.show = () => {}
        BrowserWindow.prototype.showInactive = () => {}
        const start: unknown = Reflect.get(globalThis, "runbooksE2eStart")
        if (typeof start !== "function") throw new Error("e2e/start-gate.mjs did not load")
        start()
      },
      undefined,
    )
    const page = await app.firstWindow()
    await page
      .getByRole("banner")
      .getByRole("img", { name: "Gruntwork Runbooks" })
      .waitFor({ timeout: FIRST_DRAW_MS })
    const cdp = await page.context().newCDPSession(page)
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      ...options.size,
      deviceScaleFactor: SCALE,
      mobile: false,
    })
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    await prompt.getByRole("button", { name: "I trust this runbook" }).click({ timeout: TRUST_MS })
    await prompt.waitFor({ state: "detached", timeout: TRUST_MS })
    return { app, page, close }
  } catch (error) {
    await close()
    throw error
  }
}

/** Fails, naming the ids the runbook has, unless each of `blocks` is one of them. */
export async function expectBlocks(page: Page, blocks: ReadonlyArray<string>): Promise<void> {
  const ids = await page
    .locator('section[id^="runbook-block-"]')
    .evaluateAll((frames) => frames.map((frame) => frame.id))
  const missing = blocks.filter((block) => !ids.includes(frameIdOf(block)))
  if (missing.length > 0)
    throw new Error(
      `The runbook has no block ${missing.join(", ")}. Its blocks: ${
        ids.map((id) => id.slice("runbook-block-".length)).join(", ") || "none"
      }.`,
    )
}

/** Waits for `block` to end its run, Done or Failed, and gives which. */
async function ended(page: Page, block: string): Promise<string> {
  const frame = `[id="${frameIdOf(block)}"]`
  await page
    .locator(`${frame}[data-status="Done"], ${frame}[data-status="Failed"]`)
    .waitFor({ timeout: RUN_MS })
  return (await frameOf(page, block).getAttribute("data-status")) ?? "no status"
}

/**
 * `block`'s Run, Check or Generate button once it is enabled, or undefined
 * when the block has none. Fails, with the block's status, when it stays
 * disabled: the block waits for something no click of it gives.
 */
export async function runButtonOf(page: Page, block: string): Promise<Locator | undefined> {
  const button = frameOf(page, block).getByRole("button", { name: RUN_BUTTON }).first()
  if ((await button.count()) === 0) return undefined
  const deadline = Date.now() + ENABLED_MS
  while (!(await button.isEnabled())) {
    if (Date.now() > deadline) {
      const status = (await frameOf(page, block).getAttribute("data-status")) ?? "no status"
      throw new Error(
        `Block ${block} can't run: its ${await button.innerText()} button stays disabled, with the block ${status}. A block that waits for a form or a sign-in needs a script of its own (media.md, "More steps than running blocks").`,
      )
    }
    await sleep(100)
  }
  return button
}

/**
 * Runs `block` to Done: clicks its Run, Check or Generate button when it
 * has one, and waits. A block that ends Failed fails the capture.
 */
export async function runToDone(page: Page, block: string): Promise<void> {
  if ((await frameOf(page, block).getAttribute("data-status")) !== "Done")
    await (await runButtonOf(page, block))?.click({ timeout: BUTTON_MS })
  const status = await ended(page, block)
  if (status !== "Done") throw new Error(`Block ${block} ended ${status}, not Done.`)
}

/** What a picture must not show of this machine's: its home folder, user name and host name. */
export function privateTextOf(machine: {
  readonly home: string
  readonly user: string
  readonly host: string
}): ReadonlyArray<PrivateText> {
  const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const word = (text: string) => new RegExp(`\\b${escaped(text)}\\b`, "i")
  const shortHost = machine.host.split(".")[0] ?? ""
  return [
    { what: "home folder", pattern: new RegExp(escaped(machine.home)) },
    ...(machine.user.length >= 3 ? [{ what: "user name", pattern: word(machine.user) }] : []),
    ...(shortHost.length >= 3 ? [{ what: "host name", pattern: word(shortHost) }] : []),
  ]
}

/** Fails, with each of `lines` that holds any of `refused`, the private text masked. */
function refuseLines(lines: ReadonlyArray<string>, refused: ReadonlyArray<PrivateText>): void {
  const found = refused.flatMap(({ what, pattern }) =>
    lines
      .filter((line) => pattern.test(line))
      .map((line) => `  your ${what}: ${line.replace(new RegExp(pattern, "gi"), `<${what}>`)}`),
  )
  if (found.length > 0)
    throw new Error(
      `The picture would show what is private to this machine, so it isn't written:\n${[...new Set(found)].join("\n")}`,
    )
}

/** Fails, as refuseLines does, if `target`'s text or the values of its fields hold any of `refused`. */
async function refusePrivate(target: Locator, refused: ReadonlyArray<PrivateText>): Promise<void> {
  const text = await target.evaluate((element) => {
    const fields = Array.from(element.querySelectorAll("input, textarea"), (field) =>
      field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : "",
    )
    const shown = element instanceof HTMLElement ? element.innerText : (element.textContent ?? "")
    return [shown, ...fields].join("\n")
  })
  refuseLines(text.split("\n"), refused)
}

/**
 * Watches the page's text, as refusePrivate reads it, for any of `refused`,
 * from now until the returned function stops the watch and gives each line
 * seen that held one. A MutationObserver reads it after each change to the
 * page, in the microtask before the browser can draw the change; an input
 * event, after each keystroke; and each animation frame reads the fields'
 * values, which a script can set with no change to the page.
 */
async function watchText(
  page: Page,
  refused: ReadonlyArray<PrivateText>,
): Promise<() => Promise<ReadonlyArray<string>>> {
  await page.evaluate(
    (patterns) => {
      const tests = patterns.map(({ source, flags }) => new RegExp(source, flags))
      const seen = new Set<string>()
      const read = (text: string) => {
        for (const line of text.split("\n"))
          if (tests.some((test) => test.test(line))) seen.add(line)
      }
      const values = () =>
        Array.from(document.querySelectorAll("input, textarea"), (field) =>
          field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
            ? field.value
            : "",
        ).join("\n")
      const check = () => read(`${document.body.innerText}\n${values()}`)
      const observer = new MutationObserver(check)
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      })
      document.addEventListener("input", check, true)
      let frame = requestAnimationFrame(function everyFrame() {
        read(values())
        frame = requestAnimationFrame(everyFrame)
      })
      check()
      Reflect.set(window, "captureStopWatch", () => {
        observer.disconnect()
        document.removeEventListener("input", check, true)
        cancelAnimationFrame(frame)
        check()
        return [...seen]
      })
    },
    refused.map(({ pattern }) => ({ source: pattern.source, flags: pattern.flags })),
  )
  return async () => {
    const seen: unknown = await page.evaluate(() => {
      const stop: unknown = Reflect.get(window, "captureStopWatch")
      return typeof stop === "function" ? stop() : undefined
    })
    if (!Array.isArray(seen)) throw new Error("The watch of the page's text was lost.")
    return seen.filter((line): line is string => typeof line === "string")
  }
}

/** Fails, before the app is launched, when `tool` doesn't run: `picture` is made with it. */
export function requireTool(tool: "ffmpeg" | "cwebp", picture: string): void {
  try {
    execFileSync(tool, ["-version"], { stdio: "ignore" })
  } catch {
    throw new Error(
      `${tool} doesn't run, and ${picture} is made with it: install it (media.md, "Before taking any") and run again.`,
    )
  }
}

/** Scrolls the runbook so `block`'s top sits just below the title bar, which would cover it. */
export async function scrollTo(page: Page, block: string): Promise<void> {
  await frameOf(page, block).evaluate((element) => {
    element.scrollIntoView({ block: "start" })
    const below = document.querySelector('[role="banner"]')?.getBoundingClientRect().bottom ?? 0
    let scroller = element.parentElement
    while (
      scroller &&
      !(
        scroller.scrollHeight > scroller.clientHeight &&
        /(auto|scroll)/.test(getComputedStyle(scroller).overflowY)
      )
    )
      scroller = scroller.parentElement
    scroller?.scrollBy(0, -(below + 24))
  })
}

/**
 * Writes a still of `block` to `picture.file`: a PNG at 2x, or that PNG
 * made a lossless WebP by cwebp. The block sits below the title bar, with
 * no pointer over it.
 */
export async function stillOf(
  page: Page,
  block: string,
  picture: { readonly file: string; readonly format: "png" | "webp" },
  refused: ReadonlyArray<PrivateText>,
): Promise<Written> {
  if (picture.format === "webp") requireTool("cwebp", "a WebP still")
  const frame = frameOf(page, block)
  await scrollTo(page, block)
  await page.mouse.move(0, 0)
  await page.evaluate(() => document.fonts.ready)
  await refusePrivate(frame, refused)
  const png = await frame.screenshot({ type: "png", animations: "disabled" })
  // A PNG's IHDR chunk holds its width and height at bytes 16 and 20.
  const size = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
  // Written beside it, then renamed, so a reader never sees half a file.
  const staged = `${picture.file}.partial`
  if (picture.format === "png") fs.writeFileSync(staged, png)
  else {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-still-"))
    FOLDERS.add(scratch)
    try {
      const source = path.join(scratch, "still.png")
      fs.writeFileSync(source, png)
      execFileSync("cwebp", ["-quiet", "-lossless", "-z", "9", source, "-o", staged])
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
      FOLDERS.delete(scratch)
    }
  }
  fs.renameSync(staged, picture.file)
  return { file: picture.file, ...size, bytes: fs.statSync(picture.file).size }
}

/** Draws the pointer in the page, in its middle, and gives its clicks. */
async function pointerIn(page: Page): Promise<Pointer> {
  await page.evaluate((glide) => {
    const pointer = document.createElement("div")
    pointer.id = "capture-pointer"
    Object.assign(pointer.style, {
      position: "fixed",
      left: "50%",
      top: "50%",
      width: "22px",
      height: "22px",
      margin: "-11px 0 0 -11px",
      borderRadius: "50%",
      background: "rgba(0, 0, 0, 0.35)",
      border: "2px solid white",
      boxShadow: "0 1px 4px rgba(0, 0, 0, 0.4)",
      zIndex: "2147483647",
      pointerEvents: "none",
      transition: `left ${glide}ms ease-in-out, top ${glide}ms ease-in-out, transform 150ms`,
    })
    document.body.append(pointer)
  }, GLIDE_MS)
  const style = (changes: Readonly<Record<string, string>>) =>
    page.evaluate((to) => {
      const pointer = document.getElementById("capture-pointer")
      if (pointer) Object.assign(pointer.style, to)
    }, changes)
  return {
    click: async (target) => {
      await target.scrollIntoViewIfNeeded()
      const box = await target.boundingBox()
      if (!box) throw new Error(`The pointer has nothing to click: ${String(target)} isn't shown.`)
      await style({ left: `${box.x + box.width / 2}px`, top: `${box.y + box.height / 2}px` })
      await sleep(GLIDE_MS + 100)
      await style({ transform: "scale(0.7)" })
      await sleep(150)
      await style({ transform: "" })
      await target.click({ timeout: BUTTON_MS })
      await sleep(HOLD_MS)
    },
  }
}

/**
 * Records the page while `act` runs, with a pointer `act` clicks with, and
 * writes it to `file` as H.264 at 30 fps, RECORDING_PAGE's size: the
 * screencast's frames, each held until the next, so the clip runs as long
 * as the capture did.
 */
export async function record(
  page: Page,
  file: string,
  refused: ReadonlyArray<PrivateText>,
  act: (pointer: Pointer) => Promise<void>,
): Promise<Written> {
  requireTool("ffmpeg", "a recording")
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-recording-"))
  FOLDERS.add(scratch)
  let cdp: CDPSession | undefined
  try {
    const pointer = await pointerIn(page)
    // Before the first frame, so no frame shows text the watch hasn't read.
    const stopWatch = await watchText(page, refused)
    cdp = await page.context().newCDPSession(page)
    const session = cdp
    const frames: Array<{ readonly file: string; readonly at: number }> = []
    session.on("Page.screencastFrame", ({ data, sessionId }) => {
      const frame = path.join(scratch, `${frames.length}.jpg`)
      fs.writeFileSync(frame, Buffer.from(data, "base64"))
      frames.push({ file: frame, at: performance.now() })
      void session.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined)
    })
    await session.send("Page.startScreencast", {
      format: "jpeg",
      quality: 92,
      maxWidth: RECORDING_PAGE.width,
      maxHeight: RECORDING_PAGE.height,
    })
    await sleep(HOLD_MS)
    await act(pointer)
    await sleep(HOLD_MS)
    await session.send("Page.stopScreencast")
    const end = performance.now()
    refuseLines(await stopWatch(), refused)
    const [first] = frames
    if (!first) throw new Error("The screencast gave no frames.")
    const sequence = path.join(scratch, "sequence")
    fs.mkdirSync(sequence)
    let shown = 0
    let count = 0
    for (let at = first.at; at <= end; at += 1000 / FPS) {
      while (shown + 1 < frames.length && (frames[shown + 1]?.at ?? Infinity) <= at) shown++
      const frame = frames[shown]
      if (!frame) break
      fs.linkSync(frame.file, path.join(sequence, `${String(count++).padStart(6, "0")}.jpg`))
    }
    const staged = `${file}.partial`
    execFileSync("ffmpeg", [
      "-y",
      "-loglevel",
      "error",
      "-framerate",
      String(FPS),
      "-i",
      path.join(sequence, "%06d.jpg"),
      "-vf",
      `scale=${RECORDING_PAGE.width}:${RECORDING_PAGE.height}`,
      "-c:v",
      "libx264",
      "-crf",
      "20",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      staged,
    ])
    fs.renameSync(staged, file)
    return { file, ...RECORDING_PAGE, bytes: fs.statSync(file).size }
  } finally {
    await cdp?.detach().catch(() => undefined)
    fs.rmSync(scratch, { recursive: true, force: true })
    FOLDERS.delete(scratch)
  }
}

/**
 * Records the pointer clicking `block`'s Run, Check or Generate button and
 * the run to its end, with the block scrolled just below the title bar
 * before the recording starts.
 */
async function recordRun(
  page: Page,
  block: string,
  file: string,
  refused: ReadonlyArray<PrivateText>,
): Promise<Written> {
  await scrollTo(page, block)
  return record(page, file, refused, async (pointer) => {
    const button = await runButtonOf(page, block)
    if (!button) throw new Error(`Block ${block} has no Run, Check or Generate button to record.`)
    await pointer.click(button)
    await ended(page, block)
  })
}

/** What a capture needs from outside: this machine's private text, and where lines go. */
export interface Context {
  readonly refused: ReadonlyArray<PrivateText>
  readonly out: (line: string) => void
  readonly err: (line: string) => void
}

const USAGE = `usage: mise x node -- node .claude/skills/release/capture.ts <runbook> <block-id> <out>
         [--run <block-id>]... [--env NAME=VALUE]... [--theme light|dark]
<out> ends in .png or .webp for a still of the block, .mp4 for a recording of its run.`

interface Request {
  readonly runbook: string
  readonly block: string
  readonly picture: Picture
  readonly run: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
  readonly theme: Theme
}

const ENV_ENTRY = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s

/** The request `argv` makes, or every problem with it. */
function requestOf(
  argv: ReadonlyArray<string>,
):
  | { readonly _tag: "Request"; readonly request: Request }
  | { readonly _tag: "Usage"; readonly problems: ReadonlyArray<string> } {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        run: { type: "string", multiple: true, default: [] },
        env: { type: "string", multiple: true, default: [] },
        theme: { type: "string", default: "light" },
      },
    })
  } catch (error) {
    return { _tag: "Usage", problems: [error instanceof Error ? error.message : String(error)] }
  }
  const { positionals, values } = parsed
  const problems: string[] = []
  if (positionals.length !== 3)
    problems.push(`expected <runbook> <block-id> <out>, got ${positionals.length} arguments`)
  const [runbook = "", rawBlock = "", out = ""] = positionals
  if (runbook !== "" && !fs.existsSync(runbook))
    problems.push(`<runbook>: no file or folder ${runbook}`)
  const blockOf = (raw: string, where: string): string | undefined => {
    if (ID_WORD.test(raw)) return raw
    problems.push(`${where}: "${raw}" is no block id: letters, digits, - and _, such as deploy-vpc`)
    return undefined
  }
  const block = rawBlock === "" ? undefined : blockOf(rawBlock, "<block-id>")
  const run = values.run.flatMap((raw) => blockOf(raw, "--run") ?? [])
  const extension = path.extname(out).toLowerCase()
  const picture: Picture | undefined =
    extension === ".png" || extension === ".webp"
      ? { _tag: "Still", file: path.resolve(out), format: extension === ".png" ? "png" : "webp" }
      : extension === ".mp4"
        ? { _tag: "Recording", file: path.resolve(out) }
        : undefined
  if (out !== "" && !picture)
    problems.push(`<out>: ${out} ends in "${extension}": expected .png, .webp or .mp4`)
  if (out !== "" && !fs.existsSync(path.dirname(path.resolve(out))))
    problems.push(`<out>: no folder ${path.dirname(out)} to write it in`)
  const env: Record<string, string> = {}
  for (const entry of values.env) {
    const match = ENV_ENTRY.exec(entry)
    if (match?.[1] === undefined)
      problems.push(`--env: "${entry.split("=")[0]}..." is not NAME=VALUE`)
    else env[match[1]] = match[2] ?? ""
  }
  const theme = values.theme === "light" || values.theme === "dark" ? values.theme : undefined
  if (theme === undefined) problems.push(`--theme: "${values.theme}" is not light or dark`)
  if (problems.length > 0 || block === undefined || picture === undefined || theme === undefined)
    return { _tag: "Usage", problems }
  return {
    _tag: "Request",
    request: { runbook: path.resolve(runbook), block, picture, run, env, theme },
  }
}

/** Takes the picture `argv` asks for. */
export async function main(argv: ReadonlyArray<string>, context: Context): Promise<number> {
  const parsed = requestOf(argv)
  if (parsed._tag === "Usage") {
    for (const problem of parsed.problems) context.err(problem)
    context.err(USAGE)
    return EXIT.usage
  }
  const { request } = parsed
  const { picture } = request
  let opened: Opened | undefined
  try {
    if (picture._tag === "Recording") requireTool("ffmpeg", "a recording")
    else if (picture.format === "webp") requireTool("cwebp", "a WebP still")
    opened = await openHidden(request.runbook, {
      env: request.env,
      theme: request.theme,
      size: picture._tag === "Still" ? STILL_PAGE : RECORDING_PAGE,
    })
    const { page } = opened
    await expectBlocks(page, [...request.run, request.block])
    for (const block of request.run) await runToDone(page, block)
    const written = await (picture._tag === "Still"
      ? stillOf(page, request.block, picture, context.refused)
      : recordRun(page, request.block, picture.file, context.refused))
    context.out(`${written.file}\t${written.width}x${written.height}\t${written.bytes}`)
    return EXIT.ok
  } catch (error) {
    context.err(error instanceof Error ? error.message : String(error))
    return EXIT.failed
  } finally {
    await opened?.close()
  }
}

if (import.meta.main) {
  const home = os.homedir()
  process.exitCode = await main(process.argv.slice(2), {
    refused: privateTextOf({ home, user: os.userInfo().username, host: os.hostname() }),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  })
}
