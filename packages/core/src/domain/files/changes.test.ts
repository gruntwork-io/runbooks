import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { RepositoryChanges, LIMITS } from "../../engine/protocol.ts"
import { FileReadError, GitError } from "../../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import type { DiffEntry, GitClientShape, StatusEntry } from "../../services/GitClient.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../../test-utils/TestLayer.ts"
import { noRepositoryIn } from "../git/operations.ts"
import { readRepositoryChanges, repositoryChangeSummary } from "./changes.ts"

const FOLDER = "/work/s1/infra"

const notAGitRepository = makeTestGitClient({
  status: () =>
    Effect.fail(
      new GitError({
        command: "git status",
        stderr: "fatal: not a git repository",
        exitCode: 128,
        noRepository: true,
      }),
    ),
})

const MAIN_TF = 'provider "aws" {\n  region = "us-east-1"\n}\n'

const tracked = (path: string, committed: string | undefined, counts = [0, 0]): DiffEntry => ({
  path,
  changeType: "modified",
  additions: counts[0] ?? 0,
  deletions: counts[1] ?? 0,
  originalContent: committed,
  isBinary: false,
})

const counted = (path: string, [additions, deletions]: [number, number], isBinary = false) => ({
  path,
  additions,
  deletions,
  isBinary,
})

interface Repository {
  readonly files: Record<string, string | Uint8Array>
  readonly status: ReadonlyArray<StatusEntry>
  readonly diff?: GitClientShape["diff"]
  readonly change?: (fs: FileSystemShape) => Partial<FileSystemShape>
}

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

  it.each(["fatal: unable to read tree", "fatal: not a git repository: sub/../.git/modules/sub"])(
    "fails with the folder, and git's words, when git can't list the changes: %s",
    async (stderr) => {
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
                        stderr,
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
        message: `git could not list the changes in ${FOLDER}: ${stderr}`,
      })
    },
  )

  it("fails with what to do when git finds no repository in the folder", async () => {
    const failed = await Effect.runPromise(
      Effect.flip(
        readRepositoryChanges(FOLDER).pipe(
          Effect.provide(
            Layer.merge(Layer.succeed(FileSystem, testFileSystem({}, [FOLDER])), notAGitRepository),
          ),
        ),
      ),
    )
    expect(failed).toMatchObject({ noRepository: true, message: noRepositoryIn(FOLDER) })
  })
})

const summarize = (
  {
    files,
    status,
    counts,
  }: Pick<Repository, "files" | "status"> & { readonly counts?: GitClientShape["diffCounts"] },
  base: string | undefined,
  count: GitClientShape["countCommitsNotIn"] = () => Effect.die("no commits counted"),
  has: (ref: string) => boolean = () => true,
) => {
  const fs = testFileSystem(
    Object.fromEntries(
      Object.entries(files).map(([path, content]) => [`${FOLDER}/${path}`, content]),
    ),
    [FOLDER],
  )
  return Effect.runPromise(
    repositoryChangeSummary(FOLDER, base).pipe(
      Effect.provide(
        Layer.merge(
          Layer.succeed(FileSystem, fs),
          makeTestGitClient({
            status: () => Effect.succeed([...status]),
            diff: () => Effect.die("the summary reads no committed text"),
            diffCounts: counts ?? (() => Effect.die("no tracked file changed, so no counts")),
            hasRef: (_folder, ref) => Effect.succeed(has(ref)),
            countCommitsNotIn: count,
          }),
        ),
      ),
    ),
  )
}

describe("summarizing a repository's changed files", () => {
  const unreachable = (ref: string) =>
    Effect.fail(
      new GitError({ command: `git rev-list ${ref}..HEAD`, stderr: "bad ref", exitCode: 128 }),
    )

  it("counts the files the commit would carry and their lines, as the Changed files tab shows them, and the commits ahead of the base", async () => {
    const repository = {
      files: {
        "main.tf": MAIN_TF.replace("us-east-1", "eu-west-1"),
        "added.txt": "one\ntwo\n",
      },
      status: [
        { path: "old.txt", status: "D" },
        { path: "main.tf", status: "M" },
        { path: "added.txt", status: "??" },
      ],
      diff: () =>
        Effect.succeed([
          tracked("main.tf", MAIN_TF, [1, 1]),
          tracked("old.txt", "a\nb\nc\n", [0, 3]),
        ]),
      counts: () => Effect.succeed([counted("main.tf", [1, 1]), counted("old.txt", [0, 3])]),
    }
    const summary = await summarize(repository, "main", (_folder, ref) =>
      ref === "refs/remotes/origin/main" ? Effect.succeed(2) : Effect.die("origin's copy first"),
    )
    expect(summary).toEqual({
      files: 3,
      counted: 3,
      additions: 3,
      deletions: 4,
      nested: [],
      nestedCount: 0,
      listed: [
        { path: "added.txt", change: "created" },
        { path: "main.tf", change: "modified" },
        { path: "old.txt", change: "deleted" },
      ],
      ahead: 2,
    })
    const changes = await read(repository)
    expect(summary.additions).toBe(changes.files.reduce((total, file) => total + file.additions, 0))
    expect(summary.deletions).toBe(changes.files.reduce((total, file) => total + file.deletions, 0))
  })

  it("counts a tracked file's lines as git counts them, and reads neither its committed text nor the file", async () => {
    const summary = await summarize(
      {
        files: {},
        status: [
          { path: "big.log", status: "M" },
          { path: "gone.txt", status: "D" },
          { path: "staged.txt", status: "A" },
        ],
        counts: (folder, paths) =>
          folder === FOLDER &&
          JSON.stringify(paths) === JSON.stringify(["big.log", "gone.txt", "staged.txt"])
            ? Effect.succeed([
                counted("big.log", [40_000, 3]),
                counted("gone.txt", [0, 12]),
                counted("staged.txt", [7, 0]),
              ])
            : Effect.die("one call, of the tracked files shown"),
      },
      undefined,
    )
    expect(summary).toMatchObject({ files: 3, counted: 3, additions: 40_007, deletions: 15 })
  })

  it("counts a binary file as a file with no lines, as git does", async () => {
    const summary = await summarize(
      {
        files: {},
        status: [
          { path: "logo.png", status: "M" },
          { path: "main.tf", status: "M" },
        ],
        counts: () =>
          Effect.succeed([counted("logo.png", [0, 0], true), counted("main.tf", [2, 1])]),
      },
      undefined,
    )
    expect(summary).toMatchObject({ files: 2, counted: 2, additions: 2, deletions: 1 })
  })

  it("asks git for the counts of the first files it counts only, tracked ones, and of each path alone when the whole fails", async () => {
    const count = LIMITS.maxRepositoryChanges + 20
    const paths = Array.from({ length: count }, (_, i) => `f${String(i).padStart(3, "0")}.txt`)
    const asked: Array<ReadonlyArray<string>> = []
    const summary = await summarize(
      {
        files: { "new.txt": "a\nb\n" },
        status: [
          ...paths.map((path) => ({ path, status: "M" })),
          { path: "new.txt", status: "??" },
        ],
        counts: (_folder, only) => {
          asked.push(only)
          if (only.length > 1)
            return Effect.fail(
              new GitError({ command: "git diff", stderr: "no blob", exitCode: 128 }),
            )
          return only[0] === "f001.txt"
            ? Effect.fail(new GitError({ command: "git diff", stderr: "no blob", exitCode: 128 }))
            : Effect.succeed(only.map((path) => counted(path, [1, 0])))
        },
      },
      undefined,
    )
    expect(asked[0]).toHaveLength(LIMITS.maxRepositoryChanges)
    expect(asked[0]?.at(-1)).toBe(paths[LIMITS.maxRepositoryChanges - 1])
    expect(asked.slice(1).every((only) => only.length === 1)).toBe(true)
    expect(summary.files).toBe(count + 1)
    expect(summary.counted).toBe(LIMITS.maxRepositoryChanges)
    expect(summary.additions).toBe(LIMITS.maxRepositoryChanges - 1)
  })

  it("counts the lines of each untracked file as git would add them, however long the file: one past what the tab shows, one with no final line break, CRLF lines, an empty one", async () => {
    const bytes = (text: string) => new TextEncoder().encode(text)
    const big = bytes("0123456789\n".repeat(60_000))
    expect(big.length).toBeGreaterThan(LIMITS.maxRepositoryFileBytes)
    const summary = await summarize(
      {
        files: {
          "big.txt": big,
          "nofinal.txt": bytes("a\nb"),
          "crlf.txt": bytes("a\r\nb\r\n"),
          "empty.txt": bytes(""),
        },
        status: ["big.txt", "nofinal.txt", "crlf.txt", "empty.txt"].map((path) => ({
          path,
          status: "??",
        })),
      },
      undefined,
    )
    expect(summary).toMatchObject({
      files: 4,
      counted: 4,
      additions: 60_000 + 2 + 2 + 0,
      deletions: 0,
    })
  })

  it("counts an untracked file git takes for binary, a NUL byte in its first 8,000 bytes, as a file with no lines, and one with a NUL after them by its lines", async () => {
    const bytes = (text: string) => new TextEncoder().encode(text)
    const summary = await summarize(
      {
        files: {
          "early.bin": bytes(`${"line\n".repeat(10)}\0${"line\n".repeat(10)}`),
          // A NUL as the 8,000th byte, the last git looks at, and as the 8,001st, the first it doesn't.
          "edge.bin": bytes(`${"line\n".repeat(1_599)}abcd\0${"line\n".repeat(10)}`),
          "past.dat": bytes(`${"line\n".repeat(1_600)}\0${"line\n".repeat(10)}`),
          "late.dat": bytes(`${"line\n".repeat(2_000)}\0${"line\n".repeat(10)}`),
        },
        status: ["early.bin", "edge.bin", "past.dat", "late.dat"].map((path) => ({
          path,
          status: "??",
        })),
      },
      undefined,
    )
    expect(summary).toMatchObject({
      files: 4,
      counted: 4,
      additions: 1_610 + 2_010,
      deletions: 0,
    })
  })

  it("counts the lines of the files it reads up to a size for each and for all together, and says how many it counted when it stops", async () => {
    const line = new TextEncoder().encode("0123456789abcde\n")
    const sized = (bytes: number) => {
      const file = new Uint8Array(bytes)
      for (let at = 0; at < bytes; at += line.length)
        file.set(line.subarray(0, Math.min(line.length, bytes - at)), at)
      return file
    }
    const mebibytes = (count: number) => count * 1024 * 1024
    const exact = await summarize(
      {
        files: {
          "a.txt": sized(mebibytes(8)),
          "b.txt": sized(mebibytes(8) + 1),
          "c.txt": sized(16),
        },
        status: ["a.txt", "b.txt", "c.txt"].map((path) => ({ path, status: "??" })),
      },
      undefined,
    )
    expect(exact).toMatchObject({
      files: 3,
      counted: 1,
      additions: mebibytes(8) / line.length,
    })
    const names = ["f0.txt", "f1.txt", "f2.txt", "f3.txt"]
    const together = await summarize(
      {
        files: {
          ...Object.fromEntries(names.map((name) => [name, sized(mebibytes(8))])),
          "f4.txt": sized(1),
        },
        status: [...names, "f4.txt"].map((path) => ({ path, status: "??" })),
      },
      undefined,
    )
    expect(together).toMatchObject({
      files: 5,
      counted: 4,
      additions: (4 * mebibytes(8)) / line.length,
    })
  })

  it("is zero files and lines for a repository with nothing changed", async () => {
    expect(await summarize({ files: {}, status: [] }, "main", () => Effect.succeed(0))).toEqual({
      files: 0,
      counted: 0,
      additions: 0,
      deletions: 0,
      nested: [],
      nestedCount: 0,
      listed: [],
      ahead: 0,
    })
  })

  it("leaves out a folder that is a repository of its own, which the run does not commit, naming it", async () => {
    const summary = await summarize(
      {
        files: { "a.txt": "a\n" },
        status: [
          { path: "vendor/", status: "??" },
          { path: "a.txt", status: "??" },
          { path: "tools/cli/", status: "??" },
        ],
      },
      undefined,
    )
    expect(summary).toMatchObject({
      files: 1,
      counted: 1,
      additions: 1,
      nested: ["tools/cli", "vendor"],
      nestedCount: 2,
      listed: [{ path: "a.txt", change: "created" }],
    })
  })

  it("says how many files changed past the bound, counting lines over the first files only, and finds the nested folders after them", async () => {
    const count = LIMITS.maxRepositoryChanges + 20
    const paths = Array.from({ length: count }, (_, i) => `f${String(i).padStart(3, "0")}.txt`)
    const summary = await summarize(
      {
        files: Object.fromEntries(paths.map((path) => [path, "line\n"])),
        status: [
          ...paths.map((path) => ({ path, status: "??" })),
          { path: "z-lib/", status: "??" },
        ],
      },
      undefined,
    )
    expect(summary).toMatchObject({
      files: count,
      counted: LIMITS.maxRepositoryChanges,
      additions: LIMITS.maxRepositoryChanges,
      deletions: 0,
      nested: ["z-lib"],
      nestedCount: 1,
    })
    expect(summary.listed).toEqual(paths.slice(0, 50).map((path) => ({ path, change: "created" })))
  })

  it("names at most 20 nested folders, each cut to 255 characters, and counts them all", async () => {
    const folders = Array.from({ length: 25 }, (_, i) => `vendor/lib-${String(i).padStart(2, "0")}`)
    const long = `deep/${"x".repeat(300)}`
    const summary = await summarize(
      {
        files: {},
        status: [...folders, long].map((path) => ({ path: `${path}/`, status: "??" })),
      },
      undefined,
    )
    expect(summary.nestedCount).toBe(26)
    expect(summary.nested).toHaveLength(20)
    expect(summary.nested[0]).toBe(`${long.slice(0, 254)}…`)
    expect(summary.nested[0]).toHaveLength(255)
    expect(summary.nested.slice(1)).toEqual(folders.slice(0, 19))
    expect(summary.files).toBe(0)
  })

  it("names a changed file's path cut to 255 characters, as it names a nested folder's", async () => {
    const long = `deep/${"x".repeat(300)}.txt`
    const summary = await summarize(
      {
        files: {},
        status: [{ path: long, status: "D" }],
        counts: () => Effect.succeed([counted(long, [0, 1])]),
      },
      undefined,
    )
    expect(summary.listed).toEqual([{ path: `${long.slice(0, 254)}…`, change: "deleted" }])
  })

  it("counts the commits ahead of the local base where origin has none, and none where neither is there", async () => {
    const asked: string[] = []
    const count: GitClientShape["countCommitsNotIn"] = (_folder, ref) => {
      asked.push(ref)
      return Effect.succeed(4)
    }
    const local = await summarize(
      { files: {}, status: [] },
      "main",
      count,
      (ref) => ref !== "refs/remotes/origin/main",
    )
    expect(local.ahead).toBe(4)
    expect(asked).toEqual(["refs/heads/main"])
    expect((await summarize({ files: {}, status: [] }, "main", count, () => false)).ahead).toBe(0)
  })

  it("counts none ahead in a repository with no commit yet", async () => {
    const summary = await summarize(
      { files: {}, status: [] },
      "main",
      (_folder, ref) => unreachable(ref),
      (ref) => ref !== "HEAD",
    )
    expect(summary.ahead).toBe(0)
  })

  it("fails with git's command and words when git can't count the commits ahead of the base", async () => {
    const failed = summarize({ files: {}, status: [] }, "main", (_folder, ref) => unreachable(ref))
    expect(await failed.catch((error: unknown) => error)).toMatchObject({
      _tag: "RepositoryUnreadable",
      message: "git rev-list refs/remotes/origin/main..HEAD failed: bad ref",
    })
  })

  it("asks git for no commit count without a base, and counts none for an answer that is no count", async () => {
    expect((await summarize({ files: {}, status: [] }, undefined)).ahead).toBe(0)
    for (const answer of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])
      expect(
        (await summarize({ files: {}, status: [] }, "main", () => Effect.succeed(answer))).ahead,
      ).toBe(0)
  })

  it("fails with the folder, and git's words, when git can't list the changes", async () => {
    const exit = await Effect.runPromise(
      Effect.flip(
        repositoryChangeSummary(FOLDER, "main").pipe(
          Effect.provide(
            Layer.merge(
              Layer.succeed(FileSystem, testFileSystem({}, [FOLDER])),
              makeTestGitClient({
                status: () =>
                  Effect.fail(
                    new GitError({
                      command: "git status",
                      stderr: "fatal: unable to read tree",
                      exitCode: 128,
                    }),
                  ),
              }),
            ),
          ),
        ),
      ),
    )
    expect(exit._tag).toBe("RepositoryUnreadable")
    expect(exit.folder).toBe(FOLDER)
    expect(exit.message).toContain("fatal: unable to read tree")
  })

  it("fails with what to do when git finds no repository in the folder", async () => {
    const failed = await Effect.runPromise(
      Effect.flip(
        repositoryChangeSummary(FOLDER, "main").pipe(
          Effect.provide(
            Layer.merge(Layer.succeed(FileSystem, testFileSystem({}, [FOLDER])), notAGitRepository),
          ),
        ),
      ),
    )
    expect(failed).toMatchObject({ noRepository: true, message: noRepositoryIn(FOLDER) })
  })
})
