import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { LIMITS, NextFiles, type NextFile } from "../../engine/protocol.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { caseFoldingFileSystem } from "../../test-utils/CaseFoldingFileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { digestFiles, type NextFilesRead, readNextFiles } from "./nextFiles.ts"

const RENDERED = "/tmp/runbooks-next-1"
const OUTPUT = "/work/s1/generated"

interface Folders {
  /** What the render gave, by path in its folder. */
  readonly rendered: Record<string, string | Uint8Array>
  /** What is in the output folder, by path in it. */
  readonly output?: Record<string, string | Uint8Array>
  /** Links, each from its path in the output folder to where it leads. */
  readonly links?: Record<string, string>
  /** Folders in the output folder. */
  readonly folders?: ReadonlyArray<string>
}

const under = (folder: string, files: Record<string, string | Uint8Array>) =>
  Object.fromEntries(Object.entries(files).map(([at, content]) => [`${folder}/${at}`, content]))

const fileSystem = (folders: Folders) =>
  testFileSystem(
    { ...under(RENDERED, folders.rendered), ...under(OUTPUT, folders.output ?? {}) },
    [RENDERED, OUTPUT, ...(folders.folders ?? []).map((at) => `${OUTPUT}/${at}`)],
    Object.fromEntries(
      Object.entries(folders.links ?? {}).map(([from, to]) => [`${OUTPUT}/${from}`, to]),
    ),
  )

/** What a read finds, `previous` naming the files the run before wrote. */
const readOn = (
  fs: FileSystemShape,
  previous: ReadonlyArray<string> = [],
): Promise<NextFilesRead> =>
  Effect.runPromise(
    readNextFiles(RENDERED, OUTPUT, previous).pipe(Effect.provide(Layer.succeed(FileSystem, fs))),
  )

const read = (folders: Folders, previous: ReadonlyArray<string> = []) =>
  readOn(fileSystem(folders), previous)

/** Each file's path, change and diff's tag. */
const listed = (next: NextFilesRead) =>
  next.files.map((file) => [file.path, file.change, file.diff._tag])

const lines = (file: NextFile | undefined) =>
  file?.diff._tag === "Lines" ? file.diff.lines.map(({ kind, text }) => `${kind} ${text}`) : []

/** The protocol takes what the read gives, at a version, in the output folder. */
const decodes = (next: NextFilesRead) =>
  Schema.decodeUnknownSync(NextFiles)({
    version: "0123456789abcdef0123456789abcdef",
    folder: OUTPUT,
    files: next.files,
    total: next.total,
  })

describe("a task's next files", () => {
  it("lists each file the run would add, change or remove, in path order, with its lines, and not one it writes as it is", async () => {
    const next = await read(
      {
        rendered: {
          "main.tf": 'region = "eu-west-1"\nname = "vpc"\n',
          "vpc/outputs.tf": "output {}\n",
          "README.md": "# VPC\n",
        },
        output: {
          "main.tf": 'region = "us-east-1"\nname = "vpc"\n',
          "README.md": "# VPC\n",
          "old.tf": "gone\n",
          "theirs.txt": "kept\n",
        },
      },
      ["main.tf", "README.md", "old.tf", "never-there.tf"],
    )
    expect(listed(next)).toEqual([
      ["main.tf", "modified", "Lines"],
      ["old.tf", "deleted", "Lines"],
      ["vpc/outputs.tf", "created", "Lines"],
    ])
    expect(lines(next.files[0])).toEqual([
      'deletion region = "us-east-1"',
      'addition region = "eu-west-1"',
      'context name = "vpc"',
    ])
    expect(next.files.map(({ additions, deletions }) => [additions, deletions])).toEqual([
      [1, 1],
      [0, 1],
      [1, 0],
    ])
    expect(lines(next.files[1])).toEqual(["deletion gone"])
    expect(lines(next.files[2])).toEqual(["addition output {}"])
    // It removes only a file the run before wrote: never one it didn't, nor one not there.
    expect(next.removed).toEqual(["old.tf"])
    // What it writes over or removes there: never a file it creates, nor one it writes as it is.
    expect(next.overwrites).toEqual(["main.tf", "old.tf"])
    expect(next.total).toBe(3)
    expect(decodes(next).files).toEqual(next.files)
  })

  describe("on a file system that ignores case and Unicode normalization", () => {
    /** What a read finds with the render and the output folder on a system that folds names, or one that doesn't. */
    const readFolding = (
      rendered: Record<string, string>,
      output: Record<string, string>,
      previous: ReadonlyArray<string>,
      folds = true,
    ) => {
      const files = { ...under(RENDERED, rendered), ...under(OUTPUT, output) }
      const folders = [RENDERED, OUTPUT]
      return readOn(
        folds ? caseFoldingFileSystem(files, folders) : testFileSystem(files, folders),
        previous,
      )
    }

    it("lists a file the render gives under other letters as the one it writes over, not also as one it removes", async () => {
      const next = await readFolding({ "README.txt": "new\n" }, { "readme.txt": "old\n" }, [
        "readme.txt",
      ])
      expect(listed(next)).toEqual([["README.txt", "modified", "Lines"]])
      expect([next.removed, next.overwrites, next.total]).toEqual([[], ["README.txt"], 1])
    })

    it("tells a name written decomposed from the one composed, as the one file it is", async () => {
      const composed = "caf\u00e9.txt"
      const decomposed = "cafe\u0301.txt"
      const next = await readFolding({ [composed]: "new\n" }, { [decomposed]: "old\n" }, [
        decomposed,
      ])
      expect(listed(next)).toEqual([[composed, "modified", "Lines"]])
      expect(next.removed).toEqual([])
    })

    it("still removes a file no name it writes reaches, and lists two names as two files where names differ by case", async () => {
      const apart = await readFolding(
        { "README.txt": "new\n" },
        { "readme.txt": "old\n", "other.txt": "o\n" },
        ["readme.txt", "other.txt"],
        false,
      )
      expect(listed(apart)).toEqual([
        ["README.txt", "created", "Lines"],
        ["other.txt", "deleted", "Lines"],
        ["readme.txt", "deleted", "Lines"],
      ])
      const folding = await readFolding(
        { "README.txt": "new\n" },
        { "readme.txt": "old\n", "other.txt": "o\n" },
        ["readme.txt", "other.txt"],
      )
      expect(listed(folding)).toEqual([
        ["README.txt", "modified", "Lines"],
        ["other.txt", "deleted", "Lines"],
      ])
      expect(folding.removed).toEqual(["other.txt"])
    })
  })

  it("lists nothing when every file is there as the run would write it and it removes none", async () => {
    const same = { "main.tf": "a\n", "sub/b.txt": "b" }
    const next = await read({ rendered: same, output: same }, ["main.tf", "sub/b.txt"])
    expect(next).toEqual({ files: [], total: 0, removed: [], overwrites: [], disk: next.disk })
    expect(decodes(next).files).toEqual([])
  })

  it("lists a file as changed whose line endings alone differ, every line context, as the run writes it over", async () => {
    const next = await read({ rendered: { "a.txt": "x\n" }, output: { "a.txt": "x\r\n" } })
    expect(next.files).toEqual([
      {
        path: "a.txt",
        change: "modified",
        additions: 0,
        deletions: 0,
        diff: { _tag: "Lines", lines: [{ kind: "context", text: "x" }] },
      },
    ])
  })

  it("tells a person's edit in the output folder: the read after it lists it, as the run would write over it, and its digest differs", async () => {
    const fs = fileSystem({
      rendered: { "main.tf": "region = eu\n" },
      output: { "main.tf": "region = us\n" },
    })
    const before = await readOn(fs, ["main.tf"])
    expect(await readOn(fs, ["main.tf"])).toEqual(before)
    await Effect.runPromise(fs.writeFile(`${OUTPUT}/main.tf`, "region = us\n# mine\n"))
    const after = await readOn(fs, ["main.tf"])
    expect(after.disk).not.toBe(before.disk)
    expect(lines(after.files[0])).toEqual([
      "deletion region = us",
      "deletion # mine",
      "addition region = eu",
    ])
    // A file removed there is new again.
    await Effect.runPromise(fs.rm(`${OUTPUT}/main.tf`))
    const removed = await readOn(fs, ["main.tf"])
    expect(listed(removed)).toEqual([["main.tf", "created", "Lines"]])
    expect(removed.disk).not.toBe(after.disk)
  })

  it("compares a file past `maxNextFileBytes` by its hash: one the same is not listed, one that differs is, with no lines", async () => {
    const large = "x".repeat(LIMITS.maxNextFileBytes)
    const next = await read({
      rendered: { "same.log": `${large}!`, "differs.log": `${large}!`, "edge.log": large },
      output: { "same.log": `${large}!`, "differs.log": `${large}?`, "edge.log": "" },
    })
    expect(listed(next)).toEqual([
      ["differs.log", "modified", "TooLarge"],
      ["edge.log", "modified", "Lines"],
    ])
    expect(next.files[0]).toMatchObject({ additions: 0, deletions: 0 })
  })

  it("lists a binary file, one with a NUL in it or bytes that are not UTF-8, with no lines, the same one not at all", async () => {
    const next = await read({
      rendered: {
        "logo.png": new Uint8Array([0x89, 0, 1]),
        "same.bin": new Uint8Array([0, 2]),
        "latin.txt": new Uint8Array([0x41, 0xe9, 0x0a]),
        "new.txt": new Uint8Array([0x41, 0xff, 0x0a]),
        "same.txt": new Uint8Array([0x41, 0xff, 0x0a]),
      },
      output: {
        "logo.png": new Uint8Array([0x89, 0, 2]),
        "same.bin": new Uint8Array([0, 2]),
        "latin.txt": new TextEncoder().encode("A\n"),
        "same.txt": new Uint8Array([0x41, 0xff, 0x0a]),
      },
    })
    expect(listed(next)).toEqual([
      ["latin.txt", "modified", "Binary"],
      ["logo.png", "modified", "Binary"],
      ["new.txt", "created", "Binary"],
    ])
    expect(next.files.map(({ additions, deletions }) => [additions, deletions])).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ])
  })

  it("shows a byte order mark as part of its line, as UTF-8 text", async () => {
    const next = await read({ rendered: { "a.txt": "\ufeffA\n" }, output: { "a.txt": "A\n" } })
    expect(lines(next.files[0])).toEqual(["deletion A", "addition \ufeffA"])
  })

  it("never reads past the output folder through a link, nor anything but a file there: it lists it as one it can't read", async () => {
    const links = { "linked.tf": "/etc/passwd", "away.tf": "/etc/hosts" }
    const fs = fileSystem({
      rendered: { "linked.tf": "a\n", "folder.tf": "b\n", "gone.tf": "c\n" },
      output: {},
      links,
      folders: ["folder.tf", "old"],
    })
    // The test filesystem takes a path as written for the real one: here a link leads where it says.
    const outside = new Set(Object.keys(links).map((at) => `${OUTPUT}/${at}`))
    const next = await readOn(
      {
        ...fs,
        stat: (at) =>
          outside.has(at)
            ? Effect.succeed({
                size: 4,
                isFile: true,
                isDirectory: false,
                mtime: new Date(0),
                mode: Option.none(),
                identity: Option.none(),
              })
            : fs.stat(at),
        isContainedInReal: (at, folder) =>
          outside.has(at) ? Effect.succeed(false) : fs.isContainedInReal(at, folder),
      },
      ["away.tf", "old"],
    )
    expect(next.files).toEqual([
      {
        path: "folder.tf",
        change: "modified",
        additions: 0,
        deletions: 0,
        diff: { _tag: "Unreadable", reason: "It is not a file." },
      },
      {
        path: "gone.tf",
        change: "created",
        additions: 1,
        deletions: 0,
        diff: { _tag: "Lines", lines: [{ kind: "addition", text: "c" }] },
      },
      {
        path: "linked.tf",
        change: "modified",
        additions: 0,
        deletions: 0,
        diff: { _tag: "Unreadable", reason: "It leads outside its folder." },
      },
    ])
    // A file the run before wrote that is a folder now, or leads out, stays.
    expect(next.removed).toEqual([])
  })

  it("writes no link the render gave, so it lists none", async () => {
    const fs = fileSystem({ rendered: { "a.txt": "a" } })
    const next = await readOn({
      ...fs,
      walk: (dir) =>
        Stream.concat(
          fs.walk(dir),
          Stream.make({
            path: `${RENDERED}/link`,
            relativePath: "link",
            isFile: false,
            isDirectory: false,
            size: 0,
          }),
        ),
    })
    expect(listed(next)).toEqual([["a.txt", "created", "Lines"]])
  })

  it("digests files, a render's equal to the output folder's it was written to, until a file there changes, goes or comes", async () => {
    const fs = fileSystem({
      rendered: { "main.tf": "a\n", "sub/b.txt": "b" },
      output: { "main.tf": "a\n", "sub/b.txt": "b" },
    })
    const digest = (folder: string, paths: ReadonlyArray<string>) =>
      Effect.runPromise(
        digestFiles(folder, paths).pipe(Effect.provide(Layer.succeed(FileSystem, fs))),
      )
    // A file the run removed is absent from the render: so it is from the output folder, until it comes back.
    const paths = ["sub/b.txt", "main.tf", "gone.tf"]
    const written = await digest(RENDERED, paths)
    expect(await digest(OUTPUT, [...paths].reverse())).toBe(written)
    expect(await digest(OUTPUT, ["main.tf"])).not.toBe(written)
    await Effect.runPromise(fs.writeFile(`${OUTPUT}/gone.tf`, "mine"))
    expect(await digest(OUTPUT, paths)).not.toBe(written)
    await Effect.runPromise(fs.rm(`${OUTPUT}/gone.tf`))
    expect(await digest(OUTPUT, paths)).toBe(written)
    await Effect.runPromise(fs.writeFile(`${OUTPUT}/sub/b.txt`, "b2"))
    expect(await digest(OUTPUT, paths)).not.toBe(written)
    await Effect.runPromise(fs.writeFile(`${OUTPUT}/sub/b.txt`, "b"))
    await Effect.runPromise(fs.rm(`${OUTPUT}/main.tf`))
    expect(await digest(OUTPUT, paths)).not.toBe(written)
  })

  describe("is bounded", () => {
    it("listing the first `maxNextFiles` by path, and counting them all", async () => {
      const rendered = Object.fromEntries(
        Array.from({ length: LIMITS.maxNextFiles + 2 }, (_, i) => [
          `f${String(i).padStart(4, "0")}`,
          "x",
        ]),
      )
      const all = await read({ rendered })
      expect(all.files).toHaveLength(LIMITS.maxNextFiles)
      expect(all.files.at(-1)?.path).toBe(`f${String(LIMITS.maxNextFiles - 1).padStart(4, "0")}`)
      expect(all.total).toBe(LIMITS.maxNextFiles + 2)
      // It creates them all, so it writes over none.
      expect(all.overwrites).toEqual([])
      // Every file it writes over, past those listed: an agent's Update checks each.
      const over = await read({
        rendered,
        output: Object.fromEntries(Object.keys(rendered).map((at) => [at, "y"])),
      })
      expect([over.files.length, over.overwrites.length]).toEqual([
        LIMITS.maxNextFiles,
        LIMITS.maxNextFiles + 2,
      ])
      expect(over.overwrites.at(-1)).toBe(`f${String(LIMITS.maxNextFiles + 1).padStart(4, "0")}`)
      expect(decodes(all).total).toBe(LIMITS.maxNextFiles + 2)
    })

    it("giving lines until they reach `maxNextFilesChars`, a later smaller file's still", async () => {
      const largest = "x".repeat(LIMITS.maxNextFileBytes)
      // Each file's one line counts its text and its ending.
      const fit = Math.floor(LIMITS.maxNextFilesChars / (LIMITS.maxNextFileBytes + 1))
      const rendered = {
        ...Object.fromEntries(Array.from({ length: fit + 1 }, (_, i) => [`big${i}`, largest])),
        small: "y",
      }
      const next = await read({ rendered })
      expect(listed(next).map(([, , tag]) => tag)).toEqual([
        ...Array.from({ length: fit }, () => "Lines"),
        "Skipped",
        "Lines",
      ])
      expect(next.files[fit]).toMatchObject({ path: `big${fit}`, additions: 1, deletions: 0 })
      expect(decodes(next).files).toHaveLength(fit + 2)
    })

    it("cutting a file's lines at `maxNextFileLines`, saying how many more, and counting every line it adds and deletes", async () => {
      // A file of more lines than a page, its last changed: 6,999 lines the same, a deletion and an addition.
      const text = (last: string) =>
        `${Array.from({ length: LIMITS.maxNextFileLines + 1_999 }, (_, i) => `line ${i}\n`).join("")}${last}\n`
      const next = await read({
        rendered: { "a.txt": text("new") },
        output: { "a.txt": text("old") },
      })
      const diff = next.files[0]?.diff
      expect(diff?._tag === "Lines" && [diff.lines.length, diff.more]).toEqual([
        LIMITS.maxNextFileLines,
        LIMITS.maxNextFileLines + 1_999 + 2 - LIMITS.maxNextFileLines,
      ])
      expect(next.files[0]).toMatchObject({ additions: 1, deletions: 1 })
      expect(decodes(next).files).toHaveLength(1)
      // A file of exactly a page lists every line, and says nothing more.
      const page = Array.from({ length: LIMITS.maxNextFileLines }, () => "x\n").join("")
      const whole = (await read({ rendered: { "b.txt": page } })).files[0]?.diff
      expect(whole?._tag === "Lines" && [whole.lines.length, whole.more]).toEqual([
        LIMITS.maxNextFileLines,
        undefined,
      ])
    })

    it("giving lines until they reach `maxNextFilesLines`, a file whose lines would pass it without them, a later smaller file's still", async () => {
      const lines = (count: number) => "x\n".repeat(count)
      const each = LIMITS.maxNextFilesLines / 5
      const next = await read({
        rendered: {
          a0: lines(each),
          a1: lines(each),
          a2: lines(each),
          a3: lines(each),
          // Past the room that is left, within one file's limit.
          b: lines(each + 1),
          c: lines(each),
        },
      })
      expect(listed(next).map(([path, , tag]) => `${path} ${tag}`)).toEqual([
        "a0 Lines",
        "a1 Lines",
        "a2 Lines",
        "a3 Lines",
        "b Skipped",
        "c Lines",
      ])
      expect(next.files[4]).toMatchObject({ path: "b", additions: each + 1, deletions: 0 })
      expect(decodes(next).files).toHaveLength(6)
    })

    it("failing a render of more than `maxRenderedFiles` files, naming the limit", async () => {
      const fs = fileSystem({ rendered: {} })
      const many = Stream.fromIterable(
        Array.from({ length: LIMITS.maxRenderedFiles + 1 }, (_, i) => ({
          path: `${RENDERED}/f${i}`,
          relativePath: `f${i}`,
          isFile: true,
          isDirectory: false,
          size: 1,
        })),
      )
      const failed = await Effect.runPromise(
        Effect.flip(
          readNextFiles(RENDERED, OUTPUT, []).pipe(
            Effect.provide(Layer.succeed(FileSystem, { ...fs, walk: () => many })),
          ),
        ),
      )
      expect([failed._tag, failed.message]).toEqual([
        "TaskFailed",
        `The render gave more than ${LIMITS.maxRenderedFiles} files, more than Runbooks writes in one run.`,
      ])
    })
  })
})
