import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { findRunbooks } from "./runbookPaths.ts"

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

// API audit B7: any failure to stat a path read as nothing there. A link to
// itself can't be followed (ELOOP), for root too.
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
