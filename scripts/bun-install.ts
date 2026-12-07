// The justfile's _bun-install recipe, which each recipe that runs the
// repository's code depends on (scripts/justfile.test.ts): install the
// dependencies bun.lock pins into node_modules, when package.json or bun.lock
// changed since the last install here.
//
// Frozen (--frozen-lockfile): a recipe installs only what bun.lock records and
// never rewrites it. A package.json change that bun.lock doesn't record fails
// it, and `bun install` run by hand updates bun.lock.
//
// Only on a change: after each install that succeeds, a stamp in node_modules
// holds the hash of package.json and bun.lock, and a run that finds the same
// hash installs nothing. Even an install with nothing to do relinks
// node_modules/.bin, so two at once in one checkout (two terminals, or two
// sessions) fail with EEXIST and leave .bin short.
//
// One at a time: an install runs holding a lock file in node_modules that
// names its process. A run that finds the lock waits, then reads the stamp
// again, so a recipe started beside another installs nothing once the other's
// install is done. A lock whose process is gone is taken over.
//
// It imports only Node's modules: it runs before node_modules holds anything.
import { createHash } from "node:crypto"
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** The stamp's name in node_modules: the hash of what the last install there installed from. */
export const STAMP = ".bun-install-stamp"

/** The lock's name in node_modules: the id of the process whose install runs. */
export const LOCK = ".bun-install-lock"

/** Runs an install in a folder and gives its exit code. */
export type Install = (root: string) => Promise<number>

/** How long a run waits for another's install before it gives up. */
const WAIT_MS = 10 * 60 * 1000

/** How often a waiting run looks at the lock again. */
const POLL_MS = 100

const NAME = "[_bun-install]"

/** A file's text, or "" when there is no such file. */
function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw error
  }
}

/** The hash of what an install in `root` installs from: its package.json and bun.lock. */
export function inputsHash(root: string): string {
  const hash = createHash("sha256")
  for (const name of ["package.json", "bun.lock"])
    hash.update(`${name}\0${textOf(path.join(root, name))}\0`)
  return hash.digest("hex")
}

/**
 * Whether a process with this id runs. True when that can't be told (EPERM:
 * another user's), so a lock is never taken from an install that runs.
 */
function runs(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/** The id of the process the lock names: undefined while it is still being written, or gone. */
function holderOf(lock: string): number | undefined {
  const pid = Number.parseInt(textOf(lock), 10)
  return Number.isNaN(pid) ? undefined : pid
}

/** Takes the lock: creates it, failing if it is there, and writes this process's id in it. */
function took(lock: string): boolean {
  let fd: number
  try {
    fd = openSync(lock, "wx")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
  try {
    writeSync(fd, String(process.pid))
  } finally {
    closeSync(fd)
  }
  return true
}

/** Lets the lock go, if it is still this process's. */
function release(lock: string): void {
  if (holderOf(lock) === process.pid) rmSync(lock, { force: true })
}

/** Waits until this run holds the lock; false if another install held it past `waitMs`. */
async function acquire(lock: string, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs
  let told = false
  while (!took(lock)) {
    const holder = holderOf(lock)
    if (holder !== undefined && !runs(holder)) {
      // Its process ended without letting it go (killed). Read again right
      // before removing it, so a lock another run has just taken in its place
      // is left alone.
      if (holderOf(lock) === holder) rmSync(lock, { force: true })
      continue
    }
    if (Date.now() > deadline) {
      console.error(
        `${NAME} process ${holder ?? "unknown"} has held ${lock} for ${waitMs / 60_000} minutes. If no install runs, delete that file.`,
      )
      return false
    }
    if (!told && holder !== undefined && holder !== process.pid) {
      console.error(`${NAME} waiting for the install that process ${holder} runs`)
      told = true
    }
    await Bun.sleep(POLL_MS)
  }
  return true
}

/**
 * `bun install --frozen-lockfile` in `root`. A signal this process gets goes on
 * to the install, and this process stays until the install ends, so the lock
 * is let go only once it has.
 */
const frozenInstall: Install = async (root) => {
  const child = Bun.spawn([process.execPath, "install", "--frozen-lockfile"], {
    cwd: root,
    stdio: ["inherit", "inherit", "inherit"],
  })
  const pass = (signal: NodeJS.Signals) => child.kill(signal)
  process.on("SIGINT", pass)
  process.on("SIGTERM", pass)
  try {
    return await child.exited
  } finally {
    process.off("SIGINT", pass)
    process.off("SIGTERM", pass)
  }
}

/**
 * Installs in `root` when its package.json or bun.lock changed since the last
 * install that succeeded there, one install at a time, and gives the exit code.
 */
export async function bunInstall(
  root: string,
  install: Install = frozenInstall,
  waitMs: number = WAIT_MS,
): Promise<number> {
  const modules = path.join(root, "node_modules")
  const stamp = path.join(modules, STAMP)
  if (textOf(stamp) === inputsHash(root)) return 0
  mkdirSync(modules, { recursive: true })
  const lockFile = path.join(modules, LOCK)
  if (!(await acquire(lockFile, waitMs))) return 1
  try {
    // Another run may have installed while this one waited.
    const hash = inputsHash(root)
    if (textOf(stamp) === hash) return 0
    const code = await install(root)
    if (code === 0) writeFileSync(stamp, hash)
    else
      console.error(
        `${NAME} bun install --frozen-lockfile failed (exit ${code}). If bun.lock doesn't record a change to package.json, run \`bun install\` and commit bun.lock.`,
      )
    return code
  } finally {
    release(lockFile)
  }
}

if (import.meta.main) process.exit(await bunInstall(fileURLToPath(new URL("..", import.meta.url))))
