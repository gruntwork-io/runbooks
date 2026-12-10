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

export const STAMP = ".bun-install-stamp"

export const LOCK = ".bun-install-lock"

export type Install = (root: string, started: (pid: number) => void) => Promise<number>

export interface Options {
  readonly install?: Install
  readonly waitMs?: number
  readonly graceMs?: number
}

const WAIT_MS = 10 * 60 * 1000
const GRACE_MS = 5 * 1000

const POLL_MS = 100

const NAME = "[_bun-install]"

const errnoOf = (error: unknown) => (error as NodeJS.ErrnoException).code

function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return ""
    throw error
  }
}

export function inputsHash(root: string): string {
  const hash = createHash("sha256")
  for (const name of ["package.json", "bun.lock"])
    hash.update(`${name}\0${textOf(path.join(root, name))}\0`)
  return hash.digest("hex")
}

/** kill(pid, 0) fails with EPERM for another user's live process, so only ESRCH means gone. */
function runs(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errnoOf(error) !== "ESRCH"
  }
}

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

function isStale(holder: Holder, graceMs: number): boolean {
  return "pids" in holder ? !holder.pids.some(runs) : holder.ageMs > graceMs
}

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

function holds(lock: string): boolean {
  const holder = holderOf(lock)
  return holder !== undefined && "pids" in holder && holder.pids[0] === process.pid
}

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

function release(lock: string): void {
  if (holds(lock)) rmSync(lock, { force: true })
}

async function acquire(lock: string, waitMs: number, graceMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs
  let told = false
  while (!took(lock)) {
    const holder = holderOf(lock)
    if (holder === undefined) continue
    if (isStale(holder, graceMs)) {
      // Read again just before removing, so a lock another run has just taken is left alone.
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

/** Workaround: every bun 1.4.3 install relinks node_modules/.bin, so two at once hit EEXIST. */
export async function bunInstall(root: string, options: Options = {}): Promise<number> {
  const { install = frozenInstall, waitMs = WAIT_MS, graceMs = GRACE_MS } = options
  const modules = path.join(root, "node_modules")
  const stamp = path.join(modules, STAMP)
  if (textOf(stamp) === inputsHash(root)) return 0
  mkdirSync(modules, { recursive: true })
  const lock = path.join(modules, LOCK)
  if (!(await acquire(lock, waitMs, graceMs))) return 1
  try {
    const hash = inputsHash(root)
    if (textOf(stamp) === hash) return 0
    rmSync(stamp, { force: true })
    const code = await install(root, (pid) => addToLock(lock, pid))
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
