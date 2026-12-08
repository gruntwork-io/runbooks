/**
 * The parts of capture.ts that run without the app, apart from it so that
 * the release skill's tests (scripts/release-skill/) load them without
 * Playwright: the app's environment, how long a run button may stay
 * disabled, the text a picture must not show, the watch that reads the
 * page for it, the check for the tools a picture is made with, the
 * scratch folders any exit removes, and what a stop does.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

/**
 * The app's environment, but for HOME. `--env`, or `openHidden`'s `env`,
 * adds to it or replaces. A commit a runbook makes is by Ada
 * <ada@example.com>: the home folder holds no git identity, and git would
 * make one from the account's full name and the user name at the host.
 */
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

/** How long a block's run button may stay disabled after trust, while the engine settles the block. */
const ENABLED_MS = 10_000

/** The time and a wait, as `enabledInTime` reads them. */
export interface Clock {
  readonly now: () => number
  readonly sleep: (ms: number) => Promise<unknown>
}

const SYSTEM_CLOCK: Clock = { now: () => Date.now(), sleep: (ms) => sleep(ms) }

/** Whether `isEnabled` gives true within ENABLED_MS, asked every 100 ms. */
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

/** Text a picture must not show, by what it is. */
export interface PrivateText {
  readonly what: string
  readonly pattern: RegExp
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

/** A pattern as page.evaluate carries it to the page: a RegExp's source and flags. */
export interface PatternSource {
  readonly source: string
  readonly flags: string
}

/**
 * Watches the page's text for any of `patterns`, from now until
 * stopPageWatch. It runs in the app's page, which page.evaluate gives its
 * source, so it uses nothing but the page's own globals. A
 * MutationObserver reads the page's text and its fields' values after each
 * change to the page, in the microtask before the browser can draw the
 * change; an input event, after each keystroke; and each animation frame
 * reads the fields' values, which a script can set with no change to the
 * page.
 */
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

/**
 * Stops watchPage's watch, after one more read of the page, and gives each
 * line it saw that held one of its patterns, or undefined when watchPage
 * hasn't run on the page. It runs in the app's page, as watchPage does.
 */
export function stopPageWatch(): unknown {
  const stop: unknown = Reflect.get(window, "captureStopWatch")
  return typeof stop === "function" ? stop() : undefined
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

/**
 * Each scratch folder the script holds now, which any exit removes: a stop
 * (`endOnStop`) ends the script with process.exit, which runs no finally
 * block.
 */
const FOLDERS = new Set<string>()
/**
 * Each scratch folder the script has made, removed or not: the folders
 * whose processes a stop may end (`endProcessesIn`). Each is a new
 * mkdtemp path, which only the app started in it names.
 */
const MADE = new Set<string>()
/**
 * Removes `folder` and what is in it. A process that was ending may still
 * write into it, so a removal that finds it not empty is tried again.
 */
const remove = (folder: string): void =>
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
process.on("exit", () => {
  for (const folder of FOLDERS) remove(folder)
})

/** A new folder whose name starts with `prefix`, as mkdtempSync makes one, which any exit removes. */
export function scratchFolder(prefix: string): string {
  const folder = fs.realpathSync(fs.mkdtempSync(prefix))
  FOLDERS.add(folder)
  MADE.add(folder)
  return folder
}

/**
 * Removes `folder`, which scratchFolder made, now. A stop still ends the
 * processes of its app (`endOnStop`) until the function endOnStop gave
 * is called: an app may run on after its folder is gone.
 */
export function removeScratch(folder: string): void {
  remove(folder)
  FOLDERS.delete(folder)
}

/**
 * The signals that stop a capture, each with the exit code of a script it
 * stops, as a shell gives one: 128 and the signal's number.
 */
const STOPS = [
  { signal: "SIGHUP", exit: 129 },
  { signal: "SIGINT", exit: 130 },
  { signal: "SIGTERM", exit: 143 },
] as const

/** How long pkill may take before a stop gives up on it and exits anyway. */
const PKILL_MILLIS = 2_000

/**
 * Ends each process whose command line names `folder`, a folder
 * scratchFolder made, removed or not: the app's main process and its helpers,
 * started with --user-data-dir inside it. It needs no process id, so it
 * ends an app whose launch is still under way, which Playwright can't
 * close yet. Any other folder, such as "/" or "", would name processes
 * that aren't the app's, so it is refused before pkill runs. When pkill
 * doesn't run, or takes over PKILL_MILLIS, it says so on stderr and how
 * to end them by hand.
 */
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

/** The folders whose app a stop ends now (`endOnStop`), each one MADE holds. */
const STOPPING = new Set<string>()
/** The handlers a stop runs, installed while STOPPING holds a folder. */
let stopHandlers: ReadonlyArray<{ signal: NodeJS.Signals; handler: () => void }> = []

/**
 * Makes a SIGINT, SIGTERM or SIGHUP, at any moment from now, end the
 * processes of each app a capture holds open (`endProcessesIn`) and exit
 * with 128 and the signal's number, which removes each scratch folder, as
 * any exit does. `folder` is one scratchFolder made. Playwright installs
 * handlers of its own only when it launches the app, and until the launch
 * is done it can't close the app: a SIGTERM then does nothing, and a
 * SIGINT can leave the app's processes running and the script waiting.
 * One set of handlers serves every folder, installed first, and exits from
 * within, so Playwright's never run. Gives the function that takes
 * `folder` off again, and the handlers once no folder is left; removing
 * the folder (removeScratch) doesn't, as its app may run on.
 */
export function endOnStop(folder: string): () => void {
  if (!FOLDERS.has(folder))
    throw new Error(`${JSON.stringify(folder)} isn't a scratch folder this capture made and holds.`)
  STOPPING.add(folder)
  if (stopHandlers.length === 0)
    stopHandlers = STOPS.map(({ signal, exit }) => {
      const handler = () => {
        // The stop exits whatever ending the processes does: the exit removes the folders.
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
