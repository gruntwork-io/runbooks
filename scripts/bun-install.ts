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
// sessions) fail with EEXIST and leave .bin short. The stamp is removed before
// each install, so one that fails or is stopped leaves none, and the next run
// installs whatever package.json and bun.lock then hold.
//
// One at a time: an install runs holding a lock file in node_modules that
// names its process and, once it has started, the install's. A run that finds
// the lock waits, then reads the stamp again, so a recipe started beside
// another installs nothing once the other's install is done. A lock whose
// processes are all gone, or that names none and is older than a few seconds,
// is taken over.
//
// It imports only Node's modules: it runs before node_modules holds anything.
import { createHash } from "node:crypto"
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** The stamp's name in node_modules: the hash of what the last install there installed from. */
export const STAMP = ".bun-install-stamp"

/** The lock's name in node_modules: the ids of the processes whose install runs. */
export const LOCK = ".bun-install-lock"

/** Runs an install in a folder, tells `started` its process's id, and gives its exit code. */
export type Install = (root: string, started: (pid: number) => void) => Promise<number>

export interface Options {
  readonly install?: Install
  /** How long a run waits for another's install before it gives up. */
  readonly waitMs?: number
  /** How old a lock that names no process must be before it is taken over. */
  readonly graceMs?: number
}

const WAIT_MS = 10 * 60 * 1000
const GRACE_MS = 5 * 1000

/** How often a waiting run looks at the lock again. */
const POLL_MS = 100

const NAME = "[_bun-install]"

const errnoOf = (error: unknown) => (error as NodeJS.ErrnoException).code

/** A file's text, or "" when there is no such file. */
function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return ""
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
    return errnoOf(error) !== "ESRCH"
  }
}

/**
 * What the lock holds: the processes it names, or, when it names none (empty,
 * not a file, or not ids), how old it is. `key` tells one lock from the next.
 * Undefined when there is no lock.
 */
type Holder =
  | { readonly key: string; readonly pids: ReadonlyArray<number> }
  | { readonly key: string; readonly ageMs: number }

function holderOf(lock: string): Holder | undefined {
  let stat
  try {
    stat = lstatSync(lock)
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return undefined
    throw error
  }
  const text = stat.isFile() ? textOf(lock).trim() : ""
  const pids = text === "" ? [] : text.split(/\s+/u).map(Number)
  if (pids.length > 0 && pids.every((pid) => Number.isInteger(pid) && pid > 0))
    return { key: text, pids }
  return { key: `${stat.ino}:${stat.mtimeMs}`, ageMs: Date.now() - stat.mtimeMs }
}

/** Whether the lock was left by an install that no longer runs. */
function isStale(holder: Holder, graceMs: number): boolean {
  return "pids" in holder ? !holder.pids.some(runs) : holder.ageMs > graceMs
}

/** Takes the lock: creates it, failing if it is there, and writes this process's id in it. */
function took(lock: string): boolean {
  let fd: number
  try {
    fd = openSync(lock, "wx")
  } catch (error) {
    if (errnoOf(error) === "EEXIST") return false
    throw error
  }
  try {
    writeSync(fd, String(process.pid))
  } finally {
    closeSync(fd)
  }
  return true
}

/** Whether this process holds the lock. */
function holds(lock: string): boolean {
  const holder = holderOf(lock)
  return holder !== undefined && "pids" in holder && holder.pids[0] === process.pid
}

/**
 * Adds the install's process to the lock, so a run that finds this process
 * gone (killed with SIGKILL) still waits for the install it started. Written
 * whole and renamed into place, so a waiter never reads half of it. If the
 * rename fails (a waiter has it open, on Windows), the lock names only this
 * process.
 */
function addToLock(lock: string, pid: number): void {
  if (!holds(lock)) return
  const next = `${lock}.${process.pid}`
  writeFileSync(next, `${process.pid} ${pid}`)
  try {
    renameSync(next, lock)
  } catch {
    rmSync(next, { force: true })
  }
}

/** Lets the lock go, if it is still this process's. */
function release(lock: string): void {
  if (holds(lock)) rmSync(lock, { force: true })
}

/** Waits until this run holds the lock; false if another install held it past `waitMs`. */
async function acquire(lock: string, waitMs: number, graceMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs
  let told = false
  while (!took(lock)) {
    const holder = holderOf(lock)
    if (holder === undefined) continue
    if (isStale(holder, graceMs)) {
      // Read again right before removing it, so a lock another run has just
      // taken in its place is left alone.
      if (holderOf(lock)?.key === holder.key) rmSync(lock, { recursive: true, force: true })
      continue
    }
    const names = "pids" in holder ? `process ${holder.pids.join(" and ")}` : "a process"
    if (Date.now() > deadline) {
      console.error(
        `${NAME} ${lock}, which names ${names}, has been there for ${Math.round(waitMs / 1000)} s. If no install runs, delete it.`,
      )
      return false
    }
    if (!told && !("pids" in holder && holder.pids[0] === process.pid)) {
      console.error(`${NAME} waiting for the install that ${names} runs`)
      told = true
    }
    await Bun.sleep(POLL_MS)
  }
  return true
}

/**
 * Runs `command` in `root` as an install. A signal this process gets goes on
 * to it, and this process stays until it ends, so the lock is let go only once
 * it has.
 */
export const spawnInstall =
  (command: ReadonlyArray<string>): Install =>
  async (root, started) => {
    const child = Bun.spawn([...command], { cwd: root, stdio: ["inherit", "inherit", "inherit"] })
    started(child.pid)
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

const frozenInstall = spawnInstall([process.execPath, "install", "--frozen-lockfile"])

/**
 * Installs in `root` when its package.json or bun.lock changed since the last
 * install that succeeded there, one install at a time, and gives the exit code.
 */
export async function bunInstall(root: string, options: Options = {}): Promise<number> {
  const { install = frozenInstall, waitMs = WAIT_MS, graceMs = GRACE_MS } = options
  const modules = path.join(root, "node_modules")
  const stamp = path.join(modules, STAMP)
  if (textOf(stamp) === inputsHash(root)) return 0
  mkdirSync(modules, { recursive: true })
  const lock = path.join(modules, LOCK)
  if (!(await acquire(lock, waitMs, graceMs))) return 1
  try {
    // Another run may have installed while this one waited.
    const hash = inputsHash(root)
    if (textOf(stamp) === hash) return 0
    rmSync(stamp, { force: true })
    const code = await install(root, (pid) => addToLock(lock, pid))
    // The hash from before the install: a change made while it ran is
    // installed by the next run.
    if (code === 0) writeFileSync(stamp, hash)
    else if (code < 128)
      console.error(
        `${NAME} bun install --frozen-lockfile failed (exit ${code}). If bun.lock doesn't record a change to package.json, run \`bun install\` and commit bun.lock.`,
      )
    return code
  } finally {
    release(lock)
  }
}

if (import.meta.main) process.exit(await bunInstall(fileURLToPath(new URL("..", import.meta.url))))
