import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { bunInstall, inputsHash, type Install, LOCK, STAMP } from "./bun-install.ts"

let root: string
/** What the run printed on stderr, one call each. */
let said: string[]
/** Processes a test started that must not outlive it. */
let started: number[]

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "bun-install-"))
  writeFileSync(path.join(root, "package.json"), `{ "name": "probe", "private": true }\n`)
  said = []
  spyOn(console, "error").mockImplementation((...args: ReadonlyArray<unknown>) => {
    said.push(String(args[0]))
  })
  started = []
})

afterEach(() => {
  for (const pid of started)
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  mock.restore()
  rmSync(root, { recursive: true, force: true })
})

const at = (name: string) => path.join(root, "node_modules", name)

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/** A process id that no process has: one that has just ended. */
const gonePid = () => Bun.spawnSync(["true"]).pid

/** An install that takes `ms`, counting its runs and the most that ran at once. */
function slowInstall(ms: number, code = 0, during?: () => void) {
  const seen = { runs: 0, running: 0, most: 0 }
  const install: Install = async () => {
    seen.runs++
    seen.running++
    seen.most = Math.max(seen.most, seen.running)
    during?.()
    await Bun.sleep(ms)
    seen.running--
    return code
  }
  return { install, seen }
}

/** Puts a lock in node_modules, as another run would. */
function lockWith(text: string) {
  mkdirSync(path.join(root, "node_modules"), { recursive: true })
  writeFileSync(at(LOCK), text)
}

/**
 * Starts this script in another process, on `root`, with `sleep 30` as its
 * install, and gives its process and the install's once the lock names both.
 */
async function startSleepingInstall() {
  const fixture = path.join(root, "fixture.ts")
  const script = path.join(import.meta.dir, "bun-install.ts")
  writeFileSync(
    fixture,
    `import { bunInstall, spawnInstall } from ${JSON.stringify(script)}\n` +
      `process.exit(await bunInstall(${JSON.stringify(root)}, { install: spawnInstall(["sleep", "30"]) }))\n`,
  )
  const runner = Bun.spawn([process.execPath, fixture], { stdio: ["ignore", "ignore", "ignore"] })
  started.push(runner.pid)
  for (let tries = 0; tries < 200; tries++) {
    const pids = existsSync(at(LOCK)) ? readFileSync(at(LOCK), "utf8").split(" ").map(Number) : []
    if (pids.length === 2) {
      started.push(pids[1]!)
      return { runner, install: pids[1]! }
    }
    await Bun.sleep(25)
  }
  throw new Error("the lock never named the install")
}

async function untilGone(pid: number) {
  for (let tries = 0; tries < 200 && runs(pid); tries++) await Bun.sleep(25)
  expect(runs(pid)).toBe(false)
}

describe("bunInstall", () => {
  it("installs once, then not again until package.json or bun.lock holds something else", async () => {
    const { install, seen } = slowInstall(0)
    expect(await bunInstall(root, { install })).toBe(0)
    expect(await bunInstall(root, { install })).toBe(0)
    expect(seen.runs).toBe(1)
    expect(readFileSync(at(STAMP), "utf8")).toBe(inputsHash(root))

    // Saved again unchanged, as a checkout of another branch and back does.
    const manifest = readFileSync(path.join(root, "package.json"), "utf8")
    writeFileSync(path.join(root, "package.json"), manifest)
    expect(await bunInstall(root, { install })).toBe(0)
    expect(seen.runs).toBe(1)

    writeFileSync(path.join(root, "bun.lock"), "{}\n")
    expect(await bunInstall(root, { install })).toBe(0)
    writeFileSync(path.join(root, "package.json"), `{ "name": "probe", "version": "1.0.0" }\n`)
    expect(await bunInstall(root, { install })).toBe(0)
    expect(seen.runs).toBe(3)
  })

  it("runs one install for runs started at once, and the others wait for it", async () => {
    const { install, seen } = slowInstall(200)
    const codes = await Promise.all([1, 2, 3, 4].map(() => bunInstall(root, { install })))
    expect(codes).toEqual([0, 0, 0, 0])
    expect(seen.runs).toBe(1)
    expect(seen.most).toBe(1)
    expect(existsSync(at(LOCK))).toBe(false)
  })

  it("leaves no stamp after a failed install, gives its exit code, and lets the lock go", async () => {
    const { install, seen } = slowInstall(0, 7)
    expect(await bunInstall(root, { install })).toBe(7)
    expect(await bunInstall(root, { install })).toBe(7)
    expect(seen.runs).toBe(2)
    expect(existsSync(at(STAMP))).toBe(false)
    expect(existsSync(at(LOCK))).toBe(false)
    expect(said.some((line) => line.includes("failed (exit 7)"))).toBe(true)
  })

  it("installs again when package.json goes back to what it was before an install that failed", async () => {
    const manifest = path.join(root, "package.json")
    const before = readFileSync(manifest, "utf8")
    const { install, seen } = slowInstall(0)
    expect(await bunInstall(root, { install })).toBe(0)
    // A checkout of another branch, whose install is stopped half done...
    writeFileSync(manifest, `${before}\n`)
    expect(await bunInstall(root, { install: slowInstall(0, 130).install })).toBe(130)
    // ...and a checkout back: node_modules is half the other branch's.
    writeFileSync(manifest, before)
    expect(await bunInstall(root, { install })).toBe(0)
    expect(seen.runs).toBe(2)
  })

  it("stamps the hash from before the install, so a change made while it runs installs next time", async () => {
    const manifest = path.join(root, "package.json")
    const { install, seen } = slowInstall(0, 0, () =>
      writeFileSync(manifest, `{ "name": "edited" }\n`),
    )
    expect(await bunInstall(root, { install })).toBe(0)
    expect(await bunInstall(root, { install })).toBe(0)
    expect(seen.runs).toBe(2)
  })

  it("lets go only of its own lock", async () => {
    const other = String(process.ppid)
    const { install } = slowInstall(0, 0, () => writeFileSync(at(LOCK), other))
    expect(await bunInstall(root, { install })).toBe(0)
    expect(readFileSync(at(LOCK), "utf8")).toBe(other)
  })

  it("takes over a lock whose processes are all gone", async () => {
    lockWith(`${gonePid()} ${gonePid()}`)
    const { install, seen } = slowInstall(0)
    expect(await bunInstall(root, { install, waitMs: 1_000 })).toBe(0)
    expect(seen.runs).toBe(1)
  })

  it("waits for a lock while any process it names runs, saying so, and gives up after the wait", async () => {
    // The runner gone (killed), its install still running.
    const lock = `${gonePid()} ${process.ppid}`
    lockWith(lock)
    const { install, seen } = slowInstall(0)
    expect(await bunInstall(root, { install, waitMs: 300 })).toBe(1)
    expect(seen.runs).toBe(0)
    expect(readFileSync(at(LOCK), "utf8")).toBe(lock)
    expect(said.some((line) => line.includes(`waiting for the install that process`))).toBe(true)
    expect(said.some((line) => line.includes(`${at(LOCK)}`) && line.includes("delete it"))).toBe(
      true,
    )
  })

  it("counts a process it may not signal as running", async () => {
    // Process 1 always runs, and is root's: kill(1, 0) fails with EPERM
    // unless the tests run as root.
    lockWith("1")
    const { install, seen } = slowInstall(0)
    expect(await bunInstall(root, { install, waitMs: 300 })).toBe(1)
    expect(seen.runs).toBe(0)
  })

  it.each([
    ["empty", () => lockWith("")],
    ["not process ids", () => lockWith("junk")],
    ["a folder", () => mkdirSync(at(LOCK), { recursive: true })],
    [
      "a link to nothing",
      () => {
        mkdirSync(path.join(root, "node_modules"), { recursive: true })
        symlinkSync(path.join(root, "nothing"), at(LOCK))
      },
    ],
  ])(
    "waits for a lock that is %s while it is new, and takes it over once it is old",
    async (_, put) => {
      put()
      const { install, seen } = slowInstall(0)
      expect(await bunInstall(root, { install, waitMs: 300, graceMs: 60_000 })).toBe(1)
      expect(seen.runs).toBe(0)
      expect(await bunInstall(root, { install, waitMs: 1_000, graceMs: 0 })).toBe(0)
      expect(seen.runs).toBe(1)
    },
  )

  it("passes a signal on to the install, and lets the lock go once the install has ended", async () => {
    const { runner, install } = await startSleepingInstall()
    runner.kill("SIGTERM")
    expect(await runner.exited).toBe(128 + 15)
    await untilGone(install)
    expect(existsSync(at(LOCK))).toBe(false)
    expect(existsSync(at(STAMP))).toBe(false)
  })

  it("waits for an install whose runner was killed outright, until the install ends", async () => {
    const { runner, install } = await startSleepingInstall()
    runner.kill("SIGKILL")
    await runner.exited
    expect(runs(install)).toBe(true)
    const { install: next, seen } = slowInstall(0)
    expect(await bunInstall(root, { install: next, waitMs: 300 })).toBe(1)
    expect(seen.runs).toBe(0)
    process.kill(install, "SIGKILL")
    await untilGone(install)
    expect(await bunInstall(root, { install: next, waitMs: 1_000 })).toBe(0)
    expect(seen.runs).toBe(1)
  })

  // No network: bun finds a dependency bun.lock records and package.json no
  // longer names before it resolves anything.
  it("installs frozen: a package.json change bun.lock doesn't record fails it, and bun.lock stays", async () => {
    const lock = `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "probe",
      "dependencies": {
        "left-pad": "1.3.0",
      },
    },
  },
  "packages": {
    "left-pad": ["left-pad@1.3.0", "", {}, "sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQGinBN9yTQT3bFlCBy/aVx2HrNcqQGsdot8ghrjyrvMCoEA=="],
  }
}
`
    writeFileSync(path.join(root, "bun.lock"), lock)
    expect(await bunInstall(root)).not.toBe(0)
    expect(readFileSync(path.join(root, "bun.lock"), "utf8")).toBe(lock)
    expect(existsSync(at(STAMP))).toBe(false)
  })
})
