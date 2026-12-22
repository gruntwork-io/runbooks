import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Result } from "effect"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { checkWrites } from "./boilerplateWrites.ts"
import { NodeFileSystemLive } from "./NodeFileSystem.ts"

let root = ""

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-writes-")))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const checked = (config: string) => {
  const template = path.join(root, "template")
  mkdirSync(path.join(template, "x"), { recursive: true })
  writeFileSync(path.join(template, "boilerplate.yml"), config)
  writeFileSync(path.join(template, "x", "boilerplate.yml"), "variables: []\n")
  return Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        return yield* checkWrites(fs, template, path.join(root, "out"), {})
      }).pipe(Effect.provide(NodeFileSystemLive)),
    ),
  )
}

describe("the check of what a template writes, reading its boilerplate.yml", () => {
  it("passes a dependency written as a local folder", async () => {
    const result = await checked(
      ["dependencies:", "  - name: a", "    template-url: ./x", "    output-folder: ./a"].join(
        "\n",
      ),
    )
    expect(Result.isSuccess(result)).toBe(true)
  })

  it("passes a file named by a variable called `__proto__` that has a default", async () => {
    const template = path.join(root, "template")
    mkdirSync(template)
    writeFileSync(path.join(template, "{{ .__proto__ }}.txt"), "x")
    const result = await checked(
      ["variables:", "  - name: __proto__", "    type: string", "    default: named"].join("\n"),
    )
    expect(Result.isSuccess(result)).toBe(true)
  })

  it("refuses a config whose alias names a node that holds it, naming the file", async () => {
    const result = await checked(
      [
        "dependencies:",
        "  - &dependency",
        "    name: a",
        "    template-url: ./x",
        "    output-folder: ./a",
        "    again: *dependency",
      ].join("\n"),
    )
    expect(Result.isFailure(result) ? result.failure._tag : "passed").toBe("RenderError")
    if (Result.isFailure(result)) expect(result.failure.message).toContain("boilerplate.yml")
  })
})
