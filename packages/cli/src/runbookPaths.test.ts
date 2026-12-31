import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { EXIT } from "./contract.ts"
import { findRunbooks } from "./runbookPaths.ts"
import { runCliForTest } from "./test-utils/runCliForTest.ts"

let cwd = ""

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-paths-")))
})

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true })
})

const find = (...patterns: ReadonlyArray<string>) =>
  Effect.runPromise(
    Effect.flip(findRunbooks(patterns, cwd)).pipe(Effect.provide(NodeFileSystemLive)),
  )

// A link to itself can't be followed (ELOOP), for root too.
describe("a path that names a runbook", () => {
  it("names nothing where nothing is", async () => {
    expect(await find("none")).toEqual({ _tag: "PathNotFound", path: "none" })
    mkdirSync(path.join(cwd, "empty"))
    expect(await find("empty")).toEqual({
      _tag: "PathNotFound",
      path: path.join(cwd, "empty", "runbook.mdx"),
    })
  })

  it("can't be read, saying why, where something is there that can't be followed", async () => {
    symlinkSync("loop", path.join(cwd, "loop"))
    const inside = await find("loop/inside")
    expect(inside).toMatchObject({ _tag: "Unreadable", path: path.join(cwd, "loop", "inside") })
    expect(inside._tag === "Unreadable" && inside.message).toStartWith("ELOOP")

    mkdirSync(path.join(cwd, "rb"))
    symlinkSync("runbook.mdx", path.join(cwd, "rb", "runbook.mdx"))
    writeFileSync(path.join(cwd, "rb", "runbook_test.yml"), "version: 1\n")
    expect(await find("rb")).toMatchObject({
      _tag: "Unreadable",
      path: path.join(cwd, "rb", "runbook.mdx"),
    })
  })
})

describe("an address given in place of a path", () => {
  it.each([
    ["https://Zebrafish/@github.com/o/r", "https://github.com/o/r"],
    ["git::https://bob:Walrus@github.com/o/r/...", "git::https://github.com/o/r/..."],
    ["ftp:/bob:Walrus@example.com/r", "ftp:/example.com/r"],
    ["https:\\\\bob:Walrus@github.com\\o\\r", "https:\\\\github.com\\o\\r"],
    ["github.com/o/r?sshkey=Walrus", "github.com/o/r?sshkey=[REDACTED]"],
  ])("is named without its login: %s", async (address, shown) => {
    expect(await find(address)).toEqual({ _tag: "PathNotFound", path: shown })
  })

  it("is named without a login too long for the system to look up", async () => {
    expect(await find(`https://bob:${"Walrus".repeat(1000)}@github.com/o/r`)).toEqual({
      _tag: "PathNotFound",
      path: "https://github.com/o/r",
    })
  })

  it.each(["a:b@c/d", "C:/me@corp/x", "github.com/o/r "])(
    "is told from a path, which is named as it was typed: %p",
    async (typed) => {
      expect(await find(typed)).toEqual({ _tag: "PathNotFound", path: typed })
    },
  )

  it.each([[["validate", "--output", "json"]], [["test", "--output", "junit"]], [["mcp"]]])(
    "shows no login in what runbooks %p prints",
    async (command) => {
      const ran = await runCliForTest([...command, "https://bob:Walrus@github.com/o/r"], {
        registry: TOY_REGISTRY,
        cwd,
      })
      expect(ran.code).toBe(EXIT.failure)
      expect(ran.stderr).toContain("https://github.com/o/r")
      expect(ran.stdout + ran.stderr).not.toMatch(/bob|Walrus/)
    },
  )
})
