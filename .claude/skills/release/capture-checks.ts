import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

export const BASE_ENV = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  SHELL: "/bin/bash",
  TMPDIR: "/tmp",
  LANG: "en_US.UTF-8",
  RUNBOOKS_FAKE_CREDENTIALS: "1",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "ada@example.com",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "ada@example.com",
} as const

export const ID_WORD = /^[A-Za-z0-9_-]+$/

export const frameIdOf = (block: string): string => `runbook-block-${block.replaceAll("-", "_")}`

interface Electron {
  readonly BrowserWindow: { readonly prototype: { show: () => void; showInactive: () => void } }
}

/** Playwright sends it to the app as source text, so it names nothing outside itself. */
export function startHidden({ BrowserWindow }: Electron): void {
  BrowserWindow.prototype.show = () => {}
  BrowserWindow.prototype.showInactive = () => {}
  const start: unknown = Reflect.get(globalThis, "runbooksE2eStart")
  if (typeof start !== "function") throw new Error("e2e/start-gate.mjs did not load")
  start()
}

const ENABLED_MS = 10_000

export interface Clock {
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<unknown>
}

const SYSTEM_CLOCK: Clock = { now: () => Date.now(), sleep: (ms) => sleep(ms) }

export async function enabledInTime(
  isEnabled: () => Promise<boolean>,
  clock: Clock = SYSTEM_CLOCK,
): Promise<boolean> {
  const deadline = clock.now() + ENABLED_MS
  while (!(await isEnabled())) {
    if (clock.now() > deadline) return false
    await clock.sleep(100)
  }
  return true
}

export interface PrivateText {
  readonly what: string
  readonly pattern: RegExp
}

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

export function refuseLines(
  lines: ReadonlyArray<string>,
  refused: ReadonlyArray<PrivateText>,
): void {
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

export interface PatternSource {
  readonly source: string
  readonly flags: string
}

/** page.evaluate sends only its source to the page, so this may use only the page's globals. */
export function watchPage(patterns: ReadonlyArray<PatternSource>): void {
  const tests = patterns.map(({ source, flags }) => new RegExp(source, flags))
  const seen = new Set<string>()
  const read = (text: string) => {
    for (const line of text.split("\n")) if (tests.some((test) => test.test(line))) seen.add(line)
  }
  const values = () =>
    Array.from(document.querySelectorAll("input, textarea"), (field) =>
      field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : "",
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
}

export function stopPageWatch(): unknown {
  const stop: unknown = Reflect.get(window, "captureStopWatch")
  return typeof stop === "function" ? stop() : undefined
}

export function requireTool(tool: "ffmpeg" | "cwebp", picture: string): void {
  try {
    execFileSync(tool, ["-version"], { stdio: "ignore" })
  } catch {
    throw new Error(
      `${tool} doesn't run, and ${picture} is made with it: install it (media.md, "Before taking any") and run again.`,
    )
  }
}

const FOLDERS = new Set<string>()
const MADE = new Set<string>()
const remove = (folder: string): void =>
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
process.on("exit", () => {
  for (const folder of FOLDERS) remove(folder)
})

export function scratchFolder(prefix: string): string {
  const folder = fs.realpathSync(fs.mkdtempSync(prefix))
  FOLDERS.add(folder)
  MADE.add(folder)
  return folder
}

export function removeScratch(folder: string): void {
  remove(folder)
  FOLDERS.delete(folder)
}

const STOPS = [
  { signal: "SIGHUP", exit: 129 },
  { signal: "SIGINT", exit: 130 },
  { signal: "SIGTERM", exit: 143 },
] as const

const PKILL_MILLIS = 2_000

export function endProcessesIn(folder: string): void {
  if (!MADE.has(folder))
    throw new Error(`${JSON.stringify(folder)} isn't a scratch folder this capture made.`)
  const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  try {
    execFileSync("pkill", ["-KILL", "-f", `${escaped}/`], {
      stdio: "ignore",
      timeout: PKILL_MILLIS,
    })
  } catch (error) {
    // pkill exits 1 when no process names the folder, as before the app starts.
    if (Reflect.get(Object(error), "status") === 1) return
    const why = Reflect.get(Object(error), "code") ?? Reflect.get(Object(error), "status")
    console.error(
      `pkill didn't end the app's processes in ${folder} (${String(why)}). End them by hand: pkill -KILL -f '${escaped}/'`,
    )
  }
}

const STOPPING = new Set<string>()
let stopHandlers: ReadonlyArray<{ signal: NodeJS.Signals; handler: () => void }> = []

export function endOnStop(folder: string): () => void {
  if (!FOLDERS.has(folder))
    throw new Error(`${JSON.stringify(folder)} isn't a scratch folder this capture made and holds.`)
  STOPPING.add(folder)
  if (stopHandlers.length === 0)
    stopHandlers = STOPS.map(({ signal, exit }) => {
      const handler = () => {
        try {
          for (const stopping of STOPPING) endProcessesIn(stopping)
        } finally {
          process.exit(exit)
        }
      }
      process.on(signal, handler)
      return { signal, handler }
    })
  return () => {
    STOPPING.delete(folder)
    if (STOPPING.size > 0) return
    for (const { signal, handler } of stopHandlers) process.off(signal, handler)
    stopHandlers = []
  }
}
