import { describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { FileReadError } from "../../errors/index.ts"
import { keptIn, leftBy, NOTHING_KEPT, ownedAfter } from "../../engine/nextFiles.ts"
import { LIMITS, NEXT_FILE_UNREADABLE, NextFiles, type NextFile } from "../../engine/protocol.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { caseFoldingFileSystem } from "../../test-utils/CaseFoldingFileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { NO_FILE_HASH, type NextFilesRead, type Owned, readNextFiles } from "./nextFiles.ts"
import { writeRendered } from "./writeRendered.ts"

const RENDERED = "/tmp/runbooks-next-1"
const OUTPUT = "/work/s1/generated"

interface Folders {
  readonly rendered: Record<string, string | Uint8Array>
  readonly output?: Record<string, string | Uint8Array>
  readonly links?: Record<string, string>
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

const sha256 = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex")

const owns = (files: Record<string, string>): Owned =>
  new Map(Object.entries(files).map(([at, content]) => [at, sha256(content)]))

const NONE: Owned = new Map()

const readOn = (fs: FileSystemShape, owned: Owned = NONE, cut = false): Promise<NextFilesRead> =>
  Effect.runPromise(
    readNextFiles(RENDERED, OUTPUT, owned, cut).pipe(Effect.provide(Layer.succeed(FileSystem, fs))),
  )

const read = (folders: Folders, owned: Owned = NONE, cut = false) =>
  readOn(fileSystem(folders), owned, cut)

const listed = (next: NextFilesRead) =>
  next.files.map((file) => [file.path, file.change, file.diff._tag])

const lines = (file: NextFile | undefined) =>
  file?.diff._tag === "Lines" ? file.diff.lines.map(({ kind, text }) => `${kind} ${text}`) : []

const decodes = (next: NextFilesRead) =>
  Schema.decodeUnknownSync(NextFiles)({
    version: "0123456789abcdef0123456789abcdef",
    folder: OUTPUT,
    files: next.files,
    total: next.total,
    ...(next.edited.length === 0 ? {} : { edited: next.edited.length }),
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
      owns({
        "main.tf": 'region = "us-east-1"\nname = "vpc"\n',
        "README.md": "# VPC\n",
        "old.tf": "gone\n",
        "never-there.tf": "x\n",
      }),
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
    expect(next.removed).toEqual(["old.tf"])
    expect(next.writes).toEqual(["main.tf", "vpc/outputs.tf"])
    expect([next.edited, next.sides]).toEqual([[], new Map()])
    expect(next.files.some((file) => file.edited !== undefined)).toBe(false)
    expect(next.rendered).toEqual(
      owns({
        "main.tf": 'region = "eu-west-1"\nname = "vpc"\n',
        "vpc/outputs.tf": "output {}\n",
        "README.md": "# VPC\n",
      }),
    )
    expect(next.total).toBe(3)
    expect(decodes(next).files).toEqual(next.files)
  })

  describe("on a file system that ignores case and Unicode normalization", () => {
    const readFolding = (
      rendered: Record<string, string>,
      output: Record<string, string>,
      owned: Owned,
      folds = true,
    ) => {
      const files = { ...under(RENDERED, rendered), ...under(OUTPUT, output) }
      const folders = [RENDERED, OUTPUT]
      return readOn(
        folds ? caseFoldingFileSystem(files, folders) : testFileSystem(files, folders),
        owned,
      )
    }

    it("lists a file the render gives under other letters as the one it writes over, not also as one it removes, and as one the block never wrote", async () => {
      const next = await readFolding(
        { "README.txt": "new\n" },
        { "readme.txt": "old\n" },
        owns({ "readme.txt": "old\n" }),
      )
      expect(listed(next)).toEqual([["README.txt", "modified", "Lines"]])
      expect([next.removed, next.writes, next.total]).toEqual([[], ["README.txt"], 1])
      expect(next.edited).toEqual(["README.txt"])
    })

    it("tells a name written decomposed from the one composed, as the one file it is", async () => {
      const composed = "caf\u00e9.txt"
      const decomposed = "cafe\u0301.txt"
      const next = await readFolding(
        { [composed]: "new\n" },
        { [decomposed]: "old\n" },
        owns({ [decomposed]: "old\n" }),
      )
      expect(listed(next)).toEqual([[composed, "modified", "Lines"]])
      expect(next.removed).toEqual([])
    })

    it("still removes a file no name it writes reaches, and lists two names as two files where names differ by case", async () => {
      const apart = await readFolding(
        { "README.txt": "new\n" },
        { "readme.txt": "old\n", "other.txt": "o\n" },
        owns({ "readme.txt": "old\n", "other.txt": "o\n" }),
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
        owns({ "readme.txt": "old\n", "other.txt": "o\n" }),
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
    const next = await read({ rendered: same, output: same }, owns(same))
    expect(next).toEqual({
      files: [],
      total: 0,
      writes: [],
      removed: [],
      edited: [],
      sides: new Map(),
      rendered: owns(same),
      disk: next.disk,
    })
    expect(decodes(next).files).toEqual([])
  })

  it("lists a file as changed whose line endings alone differ, every line context, as the run writes it over", async () => {
    const next = await read(
      { rendered: { "a.txt": "x\n" }, output: { "a.txt": "x\r\n" } },
      owns({ "a.txt": "x\r\n" }),
    )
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

  it("tells a person's edit in the output folder: the read after it lists it as edited, as the run would write over it, and its disk differs", async () => {
    const fs = fileSystem({
      rendered: { "main.tf": "region = eu\n" },
      output: { "main.tf": "region = us\n" },
    })
    const owned = owns({ "main.tf": "region = us\n" })
    const before = await readOn(fs, owned)
    expect(await readOn(fs, owned)).toEqual(before)
    expect(before.edited).toEqual([])
    await Effect.runPromise(fs.writeFile(`${OUTPUT}/main.tf`, "region = us\n# mine\n"))
    const after = await readOn(fs, owned)
    expect(after.disk).not.toBe(before.disk)
    expect(lines(after.files[0])).toEqual([
      "deletion region = us",
      "deletion # mine",
      "addition region = eu",
    ])
    expect([after.edited, after.files[0]?.edited, after.sides]).toEqual([
      ["main.tf"],
      "changed",
      new Map([
        ["main.tf", { rendered: sha256("region = eu\n"), disk: sha256("region = us\n# mine\n") }],
      ]),
    ])
    expect(decodes(after).edited).toBe(1)
    await Effect.runPromise(fs.writeFile(`${OUTPUT}/main.tf`, "region = us\n"))
    expect((await readOn(fs, owned)).edited).toEqual([])
    await Effect.runPromise(fs.rm(`${OUTPUT}/main.tf`))
    const removed = await readOn(fs, owned)
    expect(listed(removed)).toEqual([["main.tf", "created", "Lines"]])
    expect([removed.edited, removed.files[0]?.edited, removed.sides]).toEqual([
      ["main.tf"],
      "deleted",
      new Map([["main.tf", { rendered: sha256("region = eu\n"), disk: "absent" }]]),
    ])
    expect(removed.disk).not.toBe(after.disk)
  })

  it("lists as edited each file there the block did not write as it is now: one a person changed, one the render no longer gives that a person changed, and one the block never wrote", async () => {
    const next = await read(
      {
        rendered: { "mine.tf": "render\n", "theirs.tf": "render\n", "same.tf": "render\n" },
        output: {
          "mine.tf": "changed by a person\n",
          "theirs.tf": "there before the block\n",
          "same.tf": "as written\n",
          "gone.tf": "changed too\n",
          "old.tf": "as written\n",
        },
      },
      owns({
        "mine.tf": "as written\n",
        "same.tf": "as written\n",
        "gone.tf": "as written\n",
        "old.tf": "as written\n",
      }),
    )
    expect(listed(next)).toEqual([
      ["gone.tf", "deleted", "Lines"],
      ["mine.tf", "modified", "Lines"],
      ["old.tf", "deleted", "Lines"],
      ["same.tf", "modified", "Lines"],
      ["theirs.tf", "modified", "Lines"],
    ])
    expect(next.edited).toEqual(["gone.tf", "mine.tf", "theirs.tf"])
    expect(next.files.map((file) => file.edited)).toEqual([
      "changed",
      "changed",
      undefined,
      undefined,
      "wasThere",
    ])
    expect([next.writes, next.removed]).toEqual([
      ["mine.tf", "same.tf", "theirs.tf"],
      ["gone.tf", "old.tf"],
    ])
    expect(decodes(next).edited).toBe(3)
  })

  it("says why each file there is edited: one the block wrote and a person changed, one there before it, one it holds under the zero hash, and, past a cut ownership, one it doesn't own", async () => {
    const folders = {
      rendered: { "mine.tf": "render\n", "theirs.tf": "render\n", "seeded.tf": "render\n" },
      output: {
        "mine.tf": "a person's\n",
        "theirs.tf": "there before\n",
        "seeded.tf": "written by whom, untold\n",
      },
    }
    const owned = new Map([
      ["mine.tf", sha256("as written\n")],
      ["seeded.tf", NO_FILE_HASH],
    ])
    const whole = await read(folders, owned)
    const cut = await read(folders, owned, true)
    expect(
      [whole, cut].map((next) => next.files.map(({ path, edited }) => [path, edited])),
    ).toEqual([
      [
        ["mine.tf", "changed"],
        ["seeded.tf", "untracked"],
        ["theirs.tf", "wasThere"],
      ],
      [
        ["mine.tf", "changed"],
        ["seeded.tf", "untracked"],
        ["theirs.tf", "untracked"],
      ],
    ])
    expect([cut.edited, Array.from(cut.sides.keys()), decodes(cut).edited]).toEqual([
      ["mine.tf", "seeded.tf", "theirs.tf"],
      ["mine.tf", "seeded.tf", "theirs.tf"],
      3,
    ])
  })

  it("lists a file the block wrote that is gone from its output folder as deleted, a person's edit, and as a plain create once the whole folder is gone", async () => {
    const owned = owns({ "a.txt": "a\n", "b.txt": "b\n" })
    const rendered = { "a.txt": "a\n", "b.txt": "b\n" }
    const gone = await read({ rendered, output: { "b.txt": "b\n" } }, owned)
    const folderless = await readOn(testFileSystem(under(RENDERED, rendered), [RENDERED]), owned)
    expect(
      [gone, folderless].map((next) => [
        next.files.map(({ path, change, edited }) => [path, change, edited]),
        next.edited,
      ]),
    ).toEqual([
      [[["a.txt", "created", "deleted"]], ["a.txt"]],
      [
        [
          ["a.txt", "created", undefined],
          ["b.txt", "created", undefined],
        ],
        [],
      ],
    ])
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
      owns({ "away.tf": "x", old: "x" }),
    )
    expect(next.files).toEqual([
      {
        path: "folder.tf",
        change: "modified",
        additions: 0,
        deletions: 0,
        diff: { _tag: "Unreadable", reason: "It is not a file." },
        edited: "wasThere",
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
        edited: "wasThere",
      },
    ])
    expect(next.removed).toEqual([])
    // One it can't read there is none the block wrote as it is: only a person writes over it.
    expect(next.edited).toEqual(["folder.tf", "linked.tf"])
  })

  it("says a file the OS refuses to read is denied permission, as POSIX or Windows says it, and that any other it could not read, never in the OS's words", async () => {
    const CAUSES: Record<string, unknown> = {
      "posix.tf": { code: "EACCES" },
      "windows.tf": { code: "EPERM" },
      "error.tf": Object.assign(new Error("EACCES: permission denied, open 'error.tf'"), {
        code: "EACCES",
      }),
      "io.tf": { code: "EIO" },
      "words.tf": "permission denied",
    }
    const names = Object.keys(CAUSES)
    const fs = fileSystem({
      rendered: Object.fromEntries(names.map((name) => [name, "template\n"])),
      output: Object.fromEntries(names.map((name) => [name, "yours\n"])),
    })
    const next = await readOn({
      ...fs,
      readFileRange: (at, start, end) => {
        const name = at.slice(OUTPUT.length + 1)
        return name in CAUSES
          ? Stream.fail(new FileReadError({ path: at, cause: CAUSES[name] }))
          : fs.readFileRange(at, start, end)
      },
    })
    expect<unknown>(next.files.map(({ path, diff }) => [path, diff])).toEqual(
      [
        ["error.tf", NEXT_FILE_UNREADABLE.permissionDenied],
        ["io.tf", NEXT_FILE_UNREADABLE.notRead],
        ["posix.tf", NEXT_FILE_UNREADABLE.permissionDenied],
        ["windows.tf", NEXT_FILE_UNREADABLE.permissionDenied],
        ["words.tf", NEXT_FILE_UNREADABLE.notRead],
      ].map(([path, reason]) => [path, { _tag: "Unreadable", reason }]),
    )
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
      expect([all.writes.length, all.edited]).toEqual([LIMITS.maxNextFiles + 2, []])
      const over = await read({
        rendered,
        output: Object.fromEntries(Object.keys(rendered).map((at) => [at, "y"])),
      })
      expect([over.files.length, over.edited.length]).toEqual([
        LIMITS.maxNextFiles,
        LIMITS.maxNextFiles + 2,
      ])
      expect(over.edited.at(-1)).toBe(`f${String(LIMITS.maxNextFiles + 1).padStart(4, "0")}`)
      expect(decodes(over).edited).toBe(LIMITS.maxNextFiles + 2)
      expect(decodes(all).total).toBe(LIMITS.maxNextFiles + 2)
    })

    it("giving lines until they reach `maxNextFilesChars`, a later smaller file's still", async () => {
      const largest = "x".repeat(LIMITS.maxNextFileBytes)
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
      const page = Array.from({ length: LIMITS.maxNextFileLines }, () => "x\n").join("")
      const whole = (await read({ rendered: { "b.txt": page } })).files[0]?.diff
      expect(whole?._tag === "Lines" && [whole.lines.length, whole.more]).toEqual([
        LIMITS.maxNextFileLines,
        undefined,
      ])
    })

    it("giving lines until they reach `maxNextFilesLines`, a file whose lines would pass it without them, a later smaller file's still", async () => {
      const rows = (count: number) => "x\n".repeat(count)
      const each = LIMITS.maxNextFilesLines / 5
      const next = await read({
        rendered: {
          a0: rows(each),
          a1: rows(each),
          a2: rows(each),
          a3: rows(each),
          b: rows(each + 1),
          c: rows(each),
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
          readNextFiles(RENDERED, OUTPUT, NONE).pipe(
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

describe("an update with a file where a new folder belongs", () => {
  const rendered = { "app/main.tf": "main\n", "other.txt": "new\n" }

  const update = (fs: FileSystemShape, owned: Owned, choice: "ask" | "mine") =>
    Effect.gen(function* () {
      const next = yield* readNextFiles(RENDERED, OUTPUT, owned)
      const left = leftBy(next, keptIn(next, NOTHING_KEPT), choice)
      const writes = (at: string) => !left.has(at)
      yield* Stream.runDrain(
        writeRendered(
          {
            folder: RENDERED,
            files: next.writes.filter(writes),
            removed: next.removed.filter(writes),
          },
          OUTPUT,
          { root: "generated", noun: "file", renderer: "the template", shown: (at) => at },
        ),
      )
      return { next, owned: ownedAfter(owned, next, left) }
    }).pipe(Effect.provide(Layer.succeed(FileSystem, fs)), Effect.runPromise)

  const textAt = (fs: FileSystemShape, at: string) =>
    Effect.runPromise(
      fs.readFileUpTo(`${OUTPUT}/${at}`, 100).pipe(
        Effect.map(({ text }) => text),
        Effect.option,
        Effect.map(Option.getOrUndefined),
      ),
    )

  const PERSONS = { owned: {}, listed: [], after: "was here\n" }
  const EARLIER_RENDERS = { owned: { app: "was here\n" }, listed: ["app"], after: undefined }

  it.each([
    ["ask", "a person's", PERSONS],
    ["ask", "an earlier render's", EARLIER_RENDERS],
    ["mine", "a person's", PERSONS],
    ["mine", "an earlier render's", EARLIER_RENDERS],
  ] as const)(
    "with '%s' and %s file, leaves out what goes below it, writes the rest and updates again",
    async (choice, _whose, inTheWay) => {
      const fs = fileSystem({ rendered, output: { app: "was here\n", "other.txt": "old\n" } })
      const first = await update(fs, owns({ ...inTheWay.owned, "other.txt": "old\n" }), choice)
      expect(first.next.files.map((file) => file.path)).toEqual([
        ...inTheWay.listed,
        "app/main.tf",
        "other.txt",
      ])
      expect(first.next.files.find((file) => file.path === "app/main.tf")).toMatchObject({
        diff: { _tag: "Unreadable", reason: NEXT_FILE_UNREADABLE.notRead },
        edited: "wasThere",
      })
      expect(await textAt(fs, "other.txt")).toBe("new\n")
      expect(await textAt(fs, "app")).toBe(inTheWay.after)

      await Effect.runPromise(fs.writeFile(`${RENDERED}/other.txt`, "newer\n"))
      await update(fs, first.owned, choice)
      expect(await textAt(fs, "other.txt")).toBe("newer\n")
      expect(await textAt(fs, "app")).toBe(inTheWay.after)
    },
  )
})
