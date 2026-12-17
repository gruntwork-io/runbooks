import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { homeFoldersOf } from "./files.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { runbookFilesContract, type Tree, treeEntries } from "../test-utils/runbookFilesContract.ts"

const FOLDER = "/w/rb"

const ancestors = (file: string): ReadonlyArray<string> => {
  const dirs: string[] = []
  for (let dir = path.posix.dirname(file); dir !== "/"; dir = path.posix.dirname(dir))
    dirs.push(dir)
  return dirs
}

runbookFilesContract("in memory", {
  lay: (tree: Tree) => {
    const at = (relative: string) => path.posix.join(FOLDER, relative)
    const entries = treeEntries(tree)
    const links = Object.fromEntries(
      entries.flatMap(([relative, entry]) =>
        entry.kind === "link" ? [[at(relative), at(entry.to)]] : [],
      ),
    )
    const specials = entries.flatMap(([relative, entry]) =>
      entry.kind === "special" ? [at(relative)] : [],
    )
    const fileSystem = testFileSystem({}, ["/"], links, specials)
    const made = Effect.gen(function* () {
      for (const [relative, entry] of entries) {
        if (entry.kind === "folder") {
          yield* fileSystem.mkdir(
            at(relative),
            entry.mode === undefined ? {} : { mode: entry.mode },
          )
        }
      }
      for (const [relative, entry] of entries) {
        if (entry.kind !== "file") continue
        const { content, mode } = entry
        yield* fileSystem.writeFile(
          at(relative),
          typeof content === "string" ? content : Buffer.from(content),
          mode === undefined ? {} : { mode },
        )
      }
      for (const [relative] of entries) {
        for (const dir of ancestors(at(relative))) yield* fileSystem.mkdir(dir, { recursive: true })
      }
      return { folder: FOLDER, fileSystem }
    })
    return Effect.runPromise(made)
  },
})

describe("homeFoldersOf", () => {
  it("holds each of HOME and USERPROFILE that is set and not empty, both when they differ", () => {
    const of = (environment: Readonly<Record<string, string>>) =>
      new Set(homeFoldersOf((name) => environment[name]))
    expect(of({ HOME: "/home/someone", USERPROFILE: "/Users/someone" })).toEqual(
      new Set(["/home/someone", "/Users/someone"]),
    )
    expect(of({ HOME: "/home/someone" })).toEqual(new Set(["/home/someone"]))
    expect(of({ USERPROFILE: "/Users/someone" })).toEqual(new Set(["/Users/someone"]))
    expect(of({ HOME: "", USERPROFILE: "/Users/someone" })).toEqual(new Set(["/Users/someone"]))
    expect(of({ HOME: "", USERPROFILE: "" })).toEqual(new Set())
    expect(of({})).toEqual(new Set())
  })
})
