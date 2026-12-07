import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { bunInstall, inputsHash, type Install, LOCK, STAMP } from "./bun-install.ts"

let root: string

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "bun-install-"))
  writeFileSync(path.join(root, "package.json"), `{ "name": "probe", "private": true }\n`)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const at = (name: string) => path.join(root, "node_modules", name)

/** An install that takes `ms`, counting its runs and the most that ran at once. */
function slowInstall(ms: number, code = 0) {
  const seen = { runs: 0, running: 0, most: 0 }
  const install: Install = async () => {
    seen.runs++
    seen.running++
    seen.most = Math.max(seen.most, seen.running)
    await Bun.sleep(ms)
    seen.running--
    return code
  }
  return { install, seen }
}

describe("bunInstall", () => {
  it("installs once, then not again until package.json or bun.lock changes", async () => {
    const { install, seen } = slowInstall(0)
    expect(await bunInstall(root, install)).toBe(0)
    expect(await bunInstall(root, install)).toBe(0)
    expect(seen.runs).toBe(1)
    expect(readFileSync(at(STAMP), "utf8")).toBe(inputsHash(root))

    writeFileSync(path.join(root, "bun.lock"), "{}\n")
    expect(await bunInstall(root, install)).toBe(0)
    writeFileSync(path.join(root, "package.json"), `{ "name": "probe", "version": "1.0.0" }\n`)
    expect(await bunInstall(root, install)).toBe(0)
    expect(seen.runs).toBe(3)
  })

  it("runs one install for runs started at once, and the others wait for it", async () => {
    const { install, seen } = slowInstall(200)
    const codes = await Promise.all([1, 2, 3, 4].map(() => bunInstall(root, install)))
    expect(codes).toEqual([0, 0, 0, 0])
    expect(seen.runs).toBe(1)
    expect(seen.most).toBe(1)
    expect(existsSync(at(LOCK))).toBe(false)
  })

  it("writes no stamp after a failed install, gives its exit code, and lets the lock go", async () => {
    const { install, seen } = slowInstall(0, 1)
    expect(await bunInstall(root, install)).toBe(1)
    expect(await bunInstall(root, install)).toBe(1)
    expect(seen.runs).toBe(2)
    expect(existsSync(at(STAMP))).toBe(false)
    expect(existsSync(at(LOCK))).toBe(false)
  })

  it("takes over a lock whose process is gone", async () => {
    const gone = Bun.spawnSync(["true"]).pid
    mkdirSync(path.join(root, "node_modules"))
    writeFileSync(at(LOCK), String(gone))
    const { install, seen } = slowInstall(0)
    expect(await bunInstall(root, install, 1_000)).toBe(0)
    expect(seen.runs).toBe(1)
  })

  it("gives up, installing nothing, when an install that runs holds the lock past the wait", async () => {
    mkdirSync(path.join(root, "node_modules"))
    writeFileSync(at(LOCK), String(process.ppid))
    const { install, seen } = slowInstall(0)
    expect(await bunInstall(root, install, 300)).toBe(1)
    expect(seen.runs).toBe(0)
    expect(readFileSync(at(LOCK), "utf8")).toBe(String(process.ppid))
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
