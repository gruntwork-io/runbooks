import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { assertNoNestedNodeModules } from "./no-nested-node-modules.ts"

let root: string

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "no-nested-node-modules-"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const mkdir = (rel: string) => mkdirSync(path.join(root, rel), { recursive: true })

describe("assertNoNestedNodeModules", () => {
  it("passes on a fresh checkout, where only the root has a node_modules", () => {
    mkdir("app/src")
    mkdir("tool")
    mkdir("node_modules/react")
    expect(() => assertNoNestedNodeModules(root)).not.toThrow()
  })

  it("ignores dot-entries, which are tool caches rather than packages", () => {
    mkdir("app/node_modules/.vite/deps")
    mkdir("app/node_modules/.vite-temp")
    mkdir("app/node_modules/.tmp")
    mkdir("tool/node_modules/.cache")
    expect(() => assertNoNestedNodeModules(root)).not.toThrow()
  })

  it("passes when node_modules is a file rather than a directory", () => {
    mkdir("app")
    writeFileSync(path.join(root, "app/node_modules"), "")
    expect(() => assertNoNestedNodeModules(root)).not.toThrow()
  })

  it("leaves a folder with its own package.json alone, as a separate project", () => {
    mkdir("site/node_modules/astro")
    writeFileSync(path.join(root, "site/package.json"), "{}")
    expect(() => assertNoNestedNodeModules(root)).not.toThrow()
  })

  it("fails with the removal hint when a folder's node_modules holds a package", () => {
    mkdir("app/node_modules/react")
    expect(() => assertNoNestedNodeModules(root)).toThrow(
      "app/node_modules contains packages from an old per-directory install",
    )
    expect(() => assertNoNestedNodeModules(root)).toThrow("rm -rf app/node_modules")
  })

  it("fails for a scoped package", () => {
    mkdir("tool/node_modules/@effect/platform")
    expect(() => assertNoNestedNodeModules(root)).toThrow("rm -rf tool/node_modules")
  })

  it("names each folder that holds packages, in order", () => {
    mkdir("tool/node_modules/effect")
    mkdir("app/node_modules/react")
    expect(() => assertNoNestedNodeModules(root)).toThrow(
      "rm -rf app/node_modules tool/node_modules",
    )
  })
})

// Run directly, the script takes the repo root from its own location, so each
// case runs a copy of it placed in the temp root's scripts/ directory.
describe.each([
  ["bun", process.execPath],
  ["node", "node"],
])("run directly with %s", (_name, runtime) => {
  const run = () => {
    mkdir("scripts")
    const script = path.join(root, "scripts/no-nested-node-modules.ts")
    copyFileSync(path.join(import.meta.dirname, "no-nested-node-modules.ts"), script)
    const proc = spawnSync(runtime, [script], { encoding: "utf-8", env: process.env })
    expect(proc.error).toBeUndefined()
    return proc
  }

  it("exits 0 on a clean tree", () => {
    mkdir("app/src")
    const proc = run()
    expect(proc.stderr).not.toContain("error:")
    expect(proc.status).toBe(0)
  })

  it("exits 1 with the removal hint when a folder's node_modules holds a package", () => {
    mkdir("app/node_modules/react")
    const proc = run()
    expect(proc.stderr).toContain("rm -rf app/node_modules")
    expect(proc.status).toBe(1)
  })
})
