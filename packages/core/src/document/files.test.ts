import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { PermissionBits, RunbookPath } from "@runbooks/blocks-core/contract"
import { homeFoldersOf, readRunbookFile, type RunbookFolderRead, sameCopy } from "./files.ts"
import { FileSystem } from "../services/FileSystem.ts"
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

describe("readRunbookFile", () => {
  it("holds a file's permissions without the bits for its type, whatever its file system gives", async () => {
    const files = testFileSystem({}, [FOLDER])
    const read = Effect.gen(function* () {
      yield* files.writeFile(`${FOLDER}/run.sh`, "echo hi", { mode: 0o100755 })
      return yield* readRunbookFile(FOLDER, RunbookPath.make("run.sh"))
    }).pipe(Effect.provideService(FileSystem, files))
    expect(await Effect.runPromise(read)).toMatchObject({
      _tag: "Found",
      texts: [{ path: "run.sh", mode: 0o755 }],
    })
  })
})

describe("sameCopy", () => {
  type Read = Extract<RunbookFolderRead, { readonly _tag: "Read" }>
  const read = (
    files: Readonly<Record<string, readonly [text: string, mode: number]>>,
    leftOut: Read["leftOut"] = [],
  ): Read => ({
    _tag: "Read",
    files: new Map(
      Object.entries(files).map(([at, [text, mode]]) => [
        at,
        { bytes: new TextEncoder().encode(text), mode: PermissionBits.make(mode) },
      ]),
    ),
    leftOut,
  })
  const held = read({ "a.sh": ["one", 0o644], "b.sh": ["two", 0o755] })

  it("is so of two reads with the same files, bytes and modes, in any order, whatever each left out", () => {
    const again = read({ "b.sh": ["two", 0o755], "a.sh": ["one", 0o644] }, [
      { path: "link", why: "link" },
    ])
    expect(sameCopy(held, again)).toBe(true)
  })

  it("is not when a file is added, removed, renamed, or changed in its bytes or its mode", () => {
    const others = {
      added: read({ "a.sh": ["one", 0o644], "b.sh": ["two", 0o755], "c.sh": ["", 0o644] }),
      removed: read({ "a.sh": ["one", 0o644] }),
      renamed: read({ "a.sh": ["one", 0o644], "c.sh": ["two", 0o755] }),
      sameLength: read({ "a.sh": ["six", 0o644], "b.sh": ["two", 0o755] }),
      longer: read({ "a.sh": ["one!", 0o644], "b.sh": ["two", 0o755] }),
      mode: read({ "a.sh": ["one", 0o755], "b.sh": ["two", 0o755] }),
      groupMode: read({ "a.sh": ["one", 0o664], "b.sh": ["two", 0o755] }),
    }
    for (const [change, other] of Object.entries(others))
      expect([change, sameCopy(held, other), sameCopy(other, held)]).toEqual([change, false, false])
  })

  it("compares only a file's own bytes when they are part of a larger buffer", () => {
    const within = (buffer: string): Read => ({
      _tag: "Read",
      files: new Map([
        [
          "a.sh",
          {
            bytes: new TextEncoder().encode(buffer).subarray(3, 6),
            mode: PermissionBits.make(0o644),
          },
        ],
      ]),
      leftOut: [],
    })
    expect(sameCopy(within("...one"), within("!!!one"))).toBe(true)
    expect(sameCopy(within("...one"), within("...two"))).toBe(false)
  })

  it("is so of two reads that give no copy, whatever the reasons, and not of one that gives a copy, even an empty one", () => {
    const none: ReadonlyArray<RunbookFolderRead | undefined> = [
      undefined,
      { _tag: "Unreadable" },
      { _tag: "NotWalked", why: "home" },
      { _tag: "OverLimit", limit: "entries", path: "" },
    ]
    for (const a of none) {
      for (const b of none) expect(sameCopy(a, b)).toBe(true)
      expect(sameCopy(a, read({}))).toBe(false)
      expect(sameCopy(read({}), a)).toBe(false)
    }
  })
})
