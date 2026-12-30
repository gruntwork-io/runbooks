import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Stream } from "effect"
import type { TaskEvent } from "@runbooks/blocks-core/contract"
import { type Naming, writeRendered } from "@runbooks/core/domain/files/writeRendered"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

let root = ""
const at = (...parts: string[]) => nodePath.join(root, ...parts)

const NAMING: Naming = {
  root: "generated",
  noun: "template's file",
  renderer: "the template",
  shown: (name) => name,
}

beforeEach(() => {
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-render-")))
  nodeFs.mkdirSync(at("render"))
  nodeFs.mkdirSync(at("out"))
})

afterEach(() => {
  nodeFs.rmSync(root, { recursive: true, force: true })
})

const rendered = () =>
  nodeFs
    .readdirSync(at("render"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      nodePath
        .relative(at("render"), nodePath.join(entry.parentPath, entry.name))
        .split(nodePath.sep)
        .join("/"),
    )

const run = (removed: ReadonlyArray<string>) =>
  Effect.runPromise(
    Stream.runCollect(
      writeRendered({ folder: at("render"), files: rendered(), removed }, at("out"), NAMING),
    ).pipe(Effect.provide(NodeFileSystemLive)),
  )

const changes = (events: ReadonlyArray<TaskEvent<never>>) =>
  events.flatMap((event) =>
    event._tag === "File" ? [[nodePath.basename(event.path), event.change]] : [],
  )

describe("writing a file over one there", () => {
  it("replaces a file its owner may only read, as a template's 0444 file is kept, with the render's bits", async () => {
    nodeFs.writeFileSync(at("render", "ro.txt"), "new\n")
    nodeFs.chmodSync(at("render", "ro.txt"), 0o444)
    nodeFs.writeFileSync(at("out", "ro.txt"), "old\n")
    nodeFs.chmodSync(at("out", "ro.txt"), 0o444)
    expect(changes(await run([]))).toEqual([["ro.txt", "modified"]])
    expect(nodeFs.readFileSync(at("out", "ro.txt"), "utf8")).toBe("new\n")
    expect(nodeFs.statSync(at("out", "ro.txt")).mode & 0o777).toBe(0o444)
  })
})

describe("writing a file in a folder", () => {
  it("gives the one file, and logs nothing of the folder", async () => {
    nodeFs.mkdirSync(at("render", "sub"))
    nodeFs.writeFileSync(at("render", "sub", "new.txt"), "new\n")
    expect(await run([])).toEqual([
      { _tag: "File", path: at("out", "sub", "new.txt"), change: "created" },
    ])
  })
})

describe("removing a file a run's render no longer gives", () => {
  it("removes it", async () => {
    nodeFs.writeFileSync(at("render", "new.txt"), "new\n")
    nodeFs.writeFileSync(at("out", "old.txt"), "old\n")
    expect(changes(await run(["old.txt"]))).toEqual([
      ["new.txt", "created"],
      ["old.txt", "deleted"],
    ])
    expect(nodeFs.readdirSync(at("out"))).toEqual(["new.txt"])
  })

  it("keeps a file that is the one the run wrote under another name, a hard link to it", async () => {
    nodeFs.writeFileSync(at("render", "b.txt"), "new\n")
    nodeFs.writeFileSync(at("out", "a.txt"), "old\n")
    nodeFs.linkSync(at("out", "a.txt"), at("out", "b.txt"))
    expect(changes(await run(["a.txt"]))).toEqual([["b.txt", "modified"]])
    expect(nodeFs.readFileSync(at("out", "a.txt"), "utf8")).toBe("new\n")
    expect(nodeFs.readFileSync(at("out", "b.txt"), "utf8")).toBe("new\n")
  })
})

const renderOnly = (file: string) => {
  nodeFs.rmSync(at("render"), { recursive: true, force: true })
  nodeFs.mkdirSync(nodePath.dirname(at("render", file)), { recursive: true })
  nodeFs.writeFileSync(at("render", file), `${file}\n`)
}

describe("writing a file where an earlier run's render made a folder", () => {
  it.each(["app/main.tf", "app/a/b.tf"])(
    "writes app, then %s, then app again",
    async (inFolder) => {
      renderOnly("app")
      await run([])
      renderOnly(inFolder)
      await run(["app"])
      expect(nodeFs.readFileSync(at("out", inFolder), "utf8")).toBe(`${inFolder}\n`)
      renderOnly("app")
      expect(changes(await run([inFolder]))).toEqual([
        [nodePath.basename(inFolder), "deleted"],
        ["app", "created"],
      ])
      expect(nodeFs.readFileSync(at("out", "app"), "utf8")).toBe("app\n")
    },
  )

  it("follows and removes no link that stands in the file's place", async () => {
    nodeFs.mkdirSync(at("out", "real"))
    nodeFs.writeFileSync(at("out", "real", "main.tf"), "old\n")
    nodeFs.symlinkSync(at("out", "real"), at("out", "app"), "junction")
    renderOnly("app")
    expect(await run(["app/main.tf"]).catch(String)).toContain("Runbooks could not write app.")
    expect(nodeFs.lstatSync(at("out", "app")).isSymbolicLink()).toBe(true)
    expect(nodeFs.readFileSync(at("out", "real", "main.tf"), "utf8")).toBe("old\n")
  })
})
