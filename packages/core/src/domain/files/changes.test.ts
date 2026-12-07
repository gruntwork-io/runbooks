import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { RepositoryChanges, LIMITS } from "../../engine/protocol.ts"
import { FileReadError, GitError } from "../../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import type { DiffEntry, GitClientShape, StatusEntry } from "../../services/GitClient.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../../test-utils/TestLayer.ts"
import { readRepositoryChanges } from "./changes.ts"

const FOLDER = "/work/s1/infra"

const MAIN_TF = 'provider "aws" {\n  region = "us-east-1"\n}\n'

/** A tracked file's entry in git's diff against the commit, as GitClient gives it. */
const tracked = (path: string, committed: string | undefined, counts = [0, 0]): DiffEntry => ({
  path,
  changeType: "modified",
  additions: counts[0] ?? 0,
  deletions: counts[1] ?? 0,
  originalContent: committed,
  isBinary: false,
})

interface Repository {
  /** The files on disk, by their path in the repository. */
  readonly files: Record<string, string | Uint8Array>
  readonly status: ReadonlyArray<StatusEntry>
  /** git's diff against the commit, of the whole repository or of one path. */
  readonly diff?: GitClientShape["diff"]
  readonly change?: (fs: FileSystemShape) => Partial<FileSystemShape>
}

/** What the engine reads of a repository holding `files`, of which git says `status` changed. */
const read = ({ files, status, diff, change = () => ({}) }: Repository) => {
  const base = testFileSystem(
    Object.fromEntries(
      Object.entries(files).map(([path, content]) => [`${FOLDER}/${path}`, content]),
    ),
    [FOLDER],
  )
  return Effect.runPromise(
    readRepositoryChanges(FOLDER).pipe(
      Effect.provide(
        Layer.merge(
          Layer.succeed(FileSystem, { ...base, ...change(base) }),
          makeTestGitClient({
            status: (folder) =>
              folder === FOLDER ? Effect.succeed([...status]) : Effect.die(`status of ${folder}`),
            diff: diff ?? (() => Effect.die("no tracked file changed, so no diff")),
          }),
        ),
      ),
    ),
  )
}

/** Each file's path, change and diff's tag. */
const tags = (changes: RepositoryChanges) =>
  changes.files.map(({ path, change, diff }) => [path, change, diff._tag])

describe("reading a repository's changed files", () => {
  it("lists each changed file in path order, against the commit, with every line of both versions and their counts", async () => {
    const changes = await read({
      files: {
        "main.tf": MAIN_TF.replace("us-east-1", "eu-west-1"),
        "added.txt": "new file\n",
        "README.md": "# Infra\n",
      },
      status: [
        { path: "old.txt", status: "D" },
        { path: "main.tf", status: "M" },
        { path: "added.txt", status: "??" },
      ],
      diff: (folder, only) =>
        folder === FOLDER && JSON.stringify(only) === JSON.stringify(["main.tf", "old.txt"])
          ? Effect.succeed([tracked("main.tf", MAIN_TF), tracked("old.txt", "remove me\n")])
          : Effect.die("one diff, of the tracked files shown"),
    })
    expect(changes).toEqual({
      folder: FOLDER,
      files: [
        {
          path: "added.txt",
          change: "created",
          additions: 1,
          deletions: 0,
          diff: { _tag: "Lines", lines: [{ kind: "addition", text: "new file" }] },
        },
        {
          path: "main.tf",
          change: "modified",
          additions: 1,
          deletions: 1,
          diff: {
            _tag: "Lines",
            lines: [
              { kind: "context", text: 'provider "aws" {' },
              { kind: "deletion", text: '  region = "us-east-1"' },
              { kind: "addition", text: '  region = "eu-west-1"' },
              { kind: "context", text: "}" },
            ],
          },
        },
        {
          path: "old.txt",
          change: "deleted",
          additions: 0,
          deletions: 1,
          diff: { _tag: "Lines", lines: [{ kind: "deletion", text: "remove me" }] },
        },
      ],
      total: 3,
    })
    // What the engine gives, the protocol takes.
    expect(Schema.decodeUnknownSync(RepositoryChanges)(changes)).toEqual(changes)
  })

  it("is empty for a repository with nothing changed, and runs no diff for files git doesn't track", async () => {
    expect(await read({ files: {}, status: [] })).toEqual({ folder: FOLDER, files: [], total: 0 })
    const changes = await read({
      files: { "a.txt": "a\n", "staged.txt": "s\n" },
      status: [
        { path: "a.txt", status: "??" },
        { path: "staged.txt", status: "A" },
      ],
    })
    expect(tags(changes)).toEqual([
      ["a.txt", "created", "Lines"],
      ["staged.txt", "created", "Lines"],
    ])
  })

  it("reads a file in a folder of the repository by the path git lists it by, `/` between the parts", async () => {
    const changes = await read({
      files: { "modules/vpc/main.tf": 'module "vpc" {}\n' },
      status: [{ path: "modules/vpc/main.tf", status: "??" }],
    })
    expect(changes.files).toEqual([
      {
        path: "modules/vpc/main.tf",
        change: "created",
        additions: 1,
        deletions: 0,
        diff: { _tag: "Lines", lines: [{ kind: "addition", text: 'module "vpc" {}' }] },
      },
    ])
  })

  it("takes a rename in the index as its new path created and its old path deleted, and a copy as its new path created", async () => {
    const changes = await read({
      files: { "new.txt": "kept\n", "copy.txt": "kept\n", "kept.txt": "kept\n" },
      status: [
        { path: "new.txt", status: "R", origPath: "was.txt" },
        { path: "copy.txt", status: "C", origPath: "kept.txt" },
      ],
      diff: () => Effect.succeed([tracked("was.txt", "kept\n")]),
    })
    expect(tags(changes)).toEqual([
      ["copy.txt", "created", "Lines"],
      ["new.txt", "created", "Lines"],
      ["was.txt", "deleted", "Lines"],
    ])
    expect(changes.total).toBe(3)
  })

  it("lists a path once, as its first entry has it, when a rename leaves its old path made again", async () => {
    const changes = await read({
      files: { "new.txt": "kept\n", "was.txt": "again\n" },
      status: [
        { path: "new.txt", status: "R", origPath: "was.txt" },
        { path: "was.txt", status: "??" },
      ],
      diff: () => Effect.succeed([tracked("was.txt", "kept\n")]),
    })
    expect(tags(changes)).toEqual([
      ["new.txt", "created", "Lines"],
      ["was.txt", "deleted", "Lines"],
    ])
    expect(changes.total).toBe(2)
  })

  it("gives a folder git lists as one entry, a repository of its own, as unreadable, by its path", async () => {
    const changes = await read({ files: {}, status: [{ path: "vendor/lib/", status: "??" }] })
    expect(changes.files).toEqual([
      {
        path: "vendor/lib",
        change: "created",
        additions: 0,
        deletions: 0,
        diff: {
          _tag: "Unreadable",
          reason: "It is a folder git lists as one entry: a repository of its own.",
        },
      },
    ])
  })

  it("gives a binary file, either version, and one too large, without lines, with git's counts where it has them", async () => {
    const large = "x".repeat(LIMITS.maxRepositoryFileBytes + 1)
    const changes = await read({
      files: {
        "binary.png": "png",
        "nul.txt": "a\0b",
        "grew.log": large,
        "shrank.log": "small\n",
        "nul-before.txt": "text\n",
      },
      status: ["binary.png", "nul.txt", "grew.log", "shrank.log", "nul-before.txt"].map((path) => ({
        path,
        status: "M",
      })),
      diff: () =>
        Effect.succeed([
          { ...tracked("binary.png", undefined, [9, 9]), isBinary: true },
          tracked("nul.txt", "ab\n", [1, 1]),
          tracked("grew.log", "small\n", [1, 1]),
          tracked("shrank.log", large, [1, 1]),
          tracked("nul-before.txt", "a\0b", [1, 1]),
        ]),
    })
    expect(
      changes.files.map(({ path, diff, additions, deletions }) => [
        path,
        diff._tag,
        additions,
        deletions,
      ]),
    ).toEqual([
      ["binary.png", "Binary", 0, 0],
      ["grew.log", "TooLarge", 1, 1],
      ["nul-before.txt", "Binary", 1, 1],
      ["nul.txt", "Binary", 1, 1],
      ["shrank.log", "TooLarge", 1, 1],
    ])
  })

  it("gives a file whose committed text git's diff held none of, for its length, as too large, with git's counts", async () => {
    const changes = await read({
      files: { "long.log": "x\n" },
      status: [{ path: "long.log", status: "M" }],
      diff: () =>
        Effect.succeed([{ ...tracked("long.log", undefined, [3, 2]), originalTooLarge: true }]),
    })
    expect(
      changes.files.map(({ path, diff, additions, deletions }) => [
        path,
        diff._tag,
        additions,
        deletions,
      ]),
    ).toEqual([["long.log", "TooLarge", 3, 2]])
  })

  it("counts a version's bytes, not its characters, against the bound", async () => {
    // Two bytes a character in UTF-8: half the bound in characters is the bound in bytes.
    const wide = "é".repeat(LIMITS.maxRepositoryFileBytes / 2 + 1)
    const changes = await read({
      files: { "wide.txt": "x\n" },
      status: [{ path: "wide.txt", status: "M" }],
      diff: () => Effect.succeed([tracked("wide.txt", wide)]),
    })
    expect(tags(changes)).toEqual([["wide.txt", "modified", "TooLarge"]])
  })

  it("lists the first files up to the bound, in path order, and counts every one", async () => {
    const count = LIMITS.maxRepositoryChanges + 1
    const paths = Array.from({ length: count }, (_, i) => `f${String(i).padStart(3, "0")}.txt`)
    const changes = await read({
      files: Object.fromEntries(paths.map((path) => [path, ""])),
      // git's order, which is not path order.
      status: [...paths].reverse().map((path) => ({ path, status: "??" })),
    })
    expect(changes.total).toBe(count)
    expect(changes.files.map(({ path }) => path)).toEqual(paths.slice(0, -1))
  })

  it("asks git for the committed versions of the files it lists only, however many changed", async () => {
    const count = LIMITS.maxRepositoryChanges + 20
    const paths = Array.from({ length: count }, (_, i) => `f${String(i).padStart(3, "0")}.txt`)
    const asked: Array<ReadonlyArray<string> | undefined> = []
    const changes = await read({
      files: Object.fromEntries(paths.map((path) => [path, "after\n"])),
      status: [...paths].reverse().map((path) => ({ path, status: "M" })),
      diff: (_folder, only) => {
        asked.push(only)
        return Effect.succeed((only ?? paths).map((path) => tracked(path, "before\n", [1, 1])))
      },
    })
    expect(changes.total).toBe(count)
    expect(changes.files).toHaveLength(LIMITS.maxRepositoryChanges)
    expect(asked).toEqual([paths.slice(0, LIMITS.maxRepositoryChanges)])
  })

  it("leaves out lines that would take the answer past its bound, and gives a later file's that fit", async () => {
    // Files of 1,024-character lines, endings counted. Eight of the largest
    // fill the bound; the eighth here is one line short of it.
    const text = (lines: number) =>
      `${Array.from({ length: lines }, () => "x".repeat(1023)).join("\n")}\n`
    const largest = LIMITS.maxRepositoryFileBytes / 1024
    const filling = LIMITS.maxRepositoryDiffChars / LIMITS.maxRepositoryFileBytes
    const files: Record<string, string> = {}
    for (let i = 0; i < filling; i++)
      files[`a${i}.txt`] = text(i === filling - 1 ? largest - 1 : largest)
    files["b.txt"] = text(2)
    files["c.txt"] = "small\n"
    const changes = await read({
      files,
      status: Object.keys(files).map((path) => ({ path, status: "??" })),
    })
    expect(changes.files.map(({ path, diff, additions }) => [path, diff._tag, additions])).toEqual([
      ...Array.from({ length: filling }, (_, i) => [
        `a${i}.txt`,
        "Lines",
        i === filling - 1 ? largest - 1 : largest,
      ]),
      ["b.txt", "Skipped", 2],
      ["c.txt", "Lines", 1],
    ])
    expect(Schema.decodeUnknownSync(RepositoryChanges)(changes).files).toHaveLength(filling + 2)
  })

  it("diffs each path alone when the whole diff fails, so only a path git can't diff goes without its committed version", async () => {
    const diffed: Array<ReadonlyArray<string> | undefined> = []
    const changes = await read({
      files: { "a.txt": "a2\n", "outside-cone.txt": "o2\n" },
      status: [
        { path: "a.txt", status: "M" },
        { path: "outside-cone.txt", status: "M" },
      ],
      diff: (_folder, only) => {
        diffed.push(only)
        return JSON.stringify(only) === JSON.stringify(["a.txt"])
          ? Effect.succeed([tracked("a.txt", "a1\n")])
          : Effect.fail(
              new GitError({ command: "git diff", stderr: "missing blob", exitCode: 128 }),
            )
      },
    })
    expect(diffed).toEqual([["a.txt", "outside-cone.txt"], ["a.txt"], ["outside-cone.txt"]])
    expect(changes.files.map(({ path, diff }) => [path, diff])).toEqual([
      [
        "a.txt",
        {
          _tag: "Lines",
          lines: [
            { kind: "deletion", text: "a1" },
            { kind: "addition", text: "a2" },
          ],
        },
      ],
      [
        "outside-cone.txt",
        { _tag: "Unreadable", reason: "git could not give its committed version." },
      ],
    ])
  })

  it("does not read a file that leads outside the repository", async () => {
    const changes = await read({
      files: { "a.txt": "a\n", "leak.txt": "secret" },
      status: [
        { path: "a.txt", status: "??" },
        { path: "leak.txt", status: "??" },
      ],
      change: (fs) => ({
        isContainedInReal: (path, container) =>
          path.endsWith("/leak.txt")
            ? Effect.succeed(false)
            : fs.isContainedInReal(path, container),
        readFileUpTo: (path, maxBytes) =>
          path.endsWith("/leak.txt")
            ? Effect.die("read a file outside")
            : fs.readFileUpTo(path, maxBytes),
      }),
    })
    expect(changes.files.map(({ diff }) => diff)).toEqual([
      { _tag: "Lines", lines: [{ kind: "addition", text: "a" }] },
      { _tag: "Unreadable", reason: "It leads outside the repository." },
    ])
  })

  it("gives a file that went after git listed it, or can't be read, as unreadable, and reads the rest", async () => {
    const changes = await read({
      files: { "a.txt": "a\n", "locked.txt": "l\n" },
      status: ["a.txt", "gone.txt", "locked.txt"].map((path) => ({ path, status: "??" })),
      change: (fs) => ({
        readFileUpTo: (path, maxBytes) =>
          path.endsWith("/locked.txt")
            ? Effect.fail(new FileReadError({ path, cause: "permission denied" }))
            : fs.readFileUpTo(path, maxBytes),
      }),
    })
    expect(changes.files.map(({ path, diff }) => [path, diff])).toEqual([
      ["a.txt", { _tag: "Lines", lines: [{ kind: "addition", text: "a" }] }],
      ["gone.txt", { _tag: "Unreadable", reason: "It is no longer there." }],
      ["locked.txt", { _tag: "Unreadable", reason: "It could not be read." }],
    ])
  })

  it("fails with the folder, and git's words, when git can't list the changes", async () => {
    const failed = await Effect.runPromise(
      Effect.flip(
        readRepositoryChanges(FOLDER).pipe(
          Effect.provide(
            Layer.merge(
              Layer.succeed(FileSystem, testFileSystem({}, [FOLDER])),
              makeTestGitClient({
                status: () =>
                  Effect.fail(
                    new GitError({
                      command: "git status",
                      stderr: "fatal: not a git repository",
                      exitCode: 128,
                    }),
                  ),
              }),
            ),
          ),
        ),
      ),
    )
    expect(failed).toMatchObject({
      _tag: "RepositoryUnreadable",
      folder: FOLDER,
      message: `git could not list the changes in ${FOLDER}: fatal: not a git repository`,
    })
  })
})
