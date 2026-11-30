import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import {
  LIMITS,
  RepositoryFile,
  RepositoryFolder,
  RepositoryInfo,
  RepositoryUnreadable,
} from "../../engine/protocol.ts"
import { FileNotFoundError, FileReadError, GitError } from "../../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import type { GitClient, GitClientShape } from "../../services/GitClient.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../../test-utils/TestLayer.ts"
import { readRepositoryFile, readRepositoryFolder, readRepositoryInfo } from "./repositoryFiles.ts"

const FOLDER = "/work/s1/infra"

interface Repository {
  /** The files on disk, by their path in the repository. */
  readonly files?: Record<string, string | Uint8Array>
  /** Folders with nothing in them, by their path in the repository. */
  readonly folders?: ReadonlyArray<string>
  /** Symbolic links, by their path in the repository, each to its target's path in it. */
  readonly links?: Readonly<Record<string, string>>
  readonly git?: Partial<GitClientShape>
  readonly change?: (fs: FileSystemShape) => Partial<FileSystemShape>
}

/** `effect`, against a repository at FOLDER holding `files`. */
const against = <A, E>(
  effect: Effect.Effect<A, E, FileSystem | GitClient>,
  { files = {}, folders = [], links = {}, git = {}, change = () => ({}) }: Repository = {},
) => {
  const inRepository = <V>(byPath: Readonly<Record<string, V>>, value: (v: V) => V = (v) => v) =>
    Object.fromEntries(Object.entries(byPath).map(([at, v]) => [`${FOLDER}/${at}`, value(v)]))
  const base = testFileSystem(
    inRepository(files),
    [FOLDER, ...folders.map((at) => `${FOLDER}/${at}`)],
    inRepository(links, (to) => `${FOLDER}/${to}`),
  )
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Layer.merge(
          Layer.succeed(FileSystem, { ...base, ...change(base) }),
          makeTestGitClient(git),
        ),
      ),
    ),
  )
}

const failed = <A, E>(effect: Effect.Effect<A, E, FileSystem | GitClient>, given?: Repository) =>
  against(Effect.flip(effect), given)

describe("what a repository has checked out", () => {
  it("is its branch, commit and origin, an http(s) origin without its token", async () => {
    const info = await against(readRepositoryInfo(FOLDER), {
      git: {
        getInfo: (folder) =>
          folder === FOLDER
            ? Effect.succeed({
                branch: "main",
                refType: "branch",
                commitSha: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
                remoteUrl: "https://x-access-token:ghp_secret@github.com/acme/infra.git",
              })
            : Effect.die(`info of ${folder}`),
      },
    })
    expect(info).toEqual({
      folder: FOLDER,
      ref: "main",
      refType: "branch",
      commit: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      remoteUrl: "https://github.com/acme/infra.git",
    })
    expect(Schema.decodeUnknownSync(RepositoryInfo)(info)).toEqual(info)
  })

  it("leaves out a commit and an origin git doesn't give", async () => {
    const info = await against(readRepositoryInfo(FOLDER), {
      git: {
        getInfo: () => Effect.succeed({ branch: "HEAD", refType: "detached", remoteUrl: "" }),
      },
    })
    expect(info).toEqual({ folder: FOLDER, ref: "HEAD", refType: "detached" })
  })

  it("is unreadable, saying git's reason, when git can't say", async () => {
    const error = await failed(readRepositoryInfo(FOLDER), {
      git: {
        getInfo: () =>
          Effect.fail(
            new GitError({
              command: "rev-parse",
              stderr: "fatal: ambiguous argument 'HEAD'",
              exitCode: 128,
            }),
          ),
      },
    })
    expect(error).toBeInstanceOf(RepositoryUnreadable)
    expect(error.message).toBe(
      `git could not say what ${FOLDER} has checked out: fatal: ambiguous argument 'HEAD'`,
    )
  })
})

describe("a repository's folder", () => {
  const FILES = {
    "main.tf": "# main\n",
    "README.md": "# Infra\n",
    "modules/vpc/vpc.tf": "# vpc\n",
    ".terraform/lock": "x",
    ".git/config": "[core]\n",
    ".gitignore": ".terraform/\n*.log\n",
    "debug.log": "x",
  }
  const FOLDERS = ["modules", "modules/vpc", ".terraform", ".git"]

  it("lists its entries in name order, with no .git, each ignored one marked, as git says of each path", async () => {
    const asked: string[][] = []
    const top = await against(readRepositoryFolder(FOLDER), {
      files: FILES,
      folders: FOLDERS,
      git: {
        checkIgnored: (folder, paths) => {
          asked.push(paths)
          return folder === FOLDER
            ? Effect.succeed(
                new Set(paths.filter((at) => at === ".terraform/" || at.endsWith(".log"))),
              )
            : Effect.die(`ignored in ${folder}`)
        },
      },
    })
    expect(top).toEqual({
      folder: FOLDER,
      entries: [
        { name: ".gitignore", kind: "file" },
        { name: ".terraform", kind: "folder", ignored: true },
        { name: "README.md", kind: "file" },
        { name: "debug.log", kind: "file", ignored: true },
        { name: "main.tf", kind: "file" },
        { name: "modules", kind: "folder" },
      ],
    })
    // A folder's path ends in `/`, as check-ignore matches a folder's pattern only so.
    expect(asked).toEqual([
      [".gitignore", ".terraform/", "README.md", "debug.log", "main.tf", "modules/"],
    ])
    expect(Schema.decodeUnknownSync(RepositoryFolder)(top)).toEqual(top)
  })

  it("lists a folder in it by its path, git asked from the top", async () => {
    const asked: string[][] = []
    const modules = await against(readRepositoryFolder(FOLDER, "modules/vpc"), {
      files: FILES,
      folders: FOLDERS,
      git: {
        checkIgnored: (_, paths) => {
          asked.push(paths)
          return Effect.succeed(new Set<string>())
        },
      },
    })
    expect(modules).toEqual({
      folder: FOLDER,
      path: "modules/vpc",
      entries: [{ name: "vpc.tf", kind: "file" }],
    })
    expect(asked).toEqual([["modules/vpc/vpc.tf"]])
  })

  it("lists every entry, none marked, when git can't say which it ignores", async () => {
    const top = await against(readRepositoryFolder(FOLDER), {
      files: { "debug.log": "x" },
      git: {
        checkIgnored: () =>
          Effect.fail(new GitError({ command: "check-ignore", stderr: "", exitCode: 128 })),
      },
    })
    expect(top.entries).toEqual([{ name: "debug.log", kind: "file" }])
  })

  it("lists the first entries in name order, and says the folder holds more", async () => {
    const files = Object.fromEntries(
      Array.from({ length: LIMITS.maxRepositoryEntries + 1 }, (_, i) => [
        `f${String(i).padStart(4, "0")}`,
        "",
      ]),
    )
    const top = await against(readRepositoryFolder(FOLDER), {
      files,
      git: { checkIgnored: () => Effect.succeed(new Set<string>()) },
    })
    expect(top.entries).toHaveLength(LIMITS.maxRepositoryEntries)
    expect(top.entries.at(-1)?.name).toBe(`f0${LIMITS.maxRepositoryEntries - 1}`)
    expect(top.truncated).toBe(true)
  })

  it("is unreadable when it is git's own, gone, not a folder, can't be listed, or leads outside the repository", async () => {
    const quiet = { checkIgnored: () => Effect.succeed(new Set<string>()) }
    const gits = await failed(readRepositoryFolder(FOLDER, "modules/.git"), {
      files: FILES,
      git: quiet,
    })
    expect(gits.message).toBe("modules/.git is git's own, which the panel doesn't list.")
    const gone = await failed(readRepositoryFolder(FOLDER, "gone"), { files: FILES, git: quiet })
    expect(gone.message).toBe("gone is no longer there.")
    const file = await failed(readRepositoryFolder(FOLDER, "main.tf"), { files: FILES, git: quiet })
    expect(file.message).toBe("main.tf is not a folder.")
    const denied = await failed(readRepositoryFolder(FOLDER, "modules"), {
      files: FILES,
      folders: FOLDERS,
      git: quiet,
      change: () => ({
        readdirWithTypes: (at) => Effect.fail(new FileReadError({ path: at, cause: "EACCES" })),
      }),
    })
    expect(denied.message).toBe("modules could not be listed.")
    const outside = await failed(readRepositoryFolder(FOLDER, "modules"), {
      files: FILES,
      folders: FOLDERS,
      git: quiet,
      change: (fs) => ({
        isContainedInReal: (at, container) =>
          at.endsWith("/modules") ? Effect.succeed(false) : fs.isContainedInReal(at, container),
      }),
    })
    expect(outside).toBeInstanceOf(RepositoryUnreadable)
    expect(outside.message).toBe("modules leads outside the repository.")
  })
})

describe("git's own folder, by another name", () => {
  const FILES = {
    "main.tf": "# main\n",
    ".git/config": '[remote "origin"]\n\turl = https://x:tok-SECRET@example.com/r.git\n',
    ".GIT/config": "[core]\n",
  }
  const FOLDERS = [".git", ".GIT", "modules"]
  const LINKS = { gitlink: ".git", "modules/configlink": ".git/config" }
  const given = {
    files: FILES,
    folders: FOLDERS,
    links: LINKS,
    git: { checkIgnored: () => Effect.succeed(new Set<string>()) },
  }

  // A link in the middle of a path (`gitlink/config`) is the real-git test's:
  // this file system follows a link only where a path ends.
  it("is no file to read: any case of .git, a link to it, a link into it", async () => {
    for (const at of [".GIT/config", "modules/.Git/x", "gitlink", "modules/configlink"]) {
      const file = await against(readRepositoryFile(FOLDER, at), given)
      expect(file.content, at).toEqual({
        _tag: "Unreadable",
        reason: "It is git's own, which the panel doesn't show.",
      })
    }
    expect((await against(readRepositoryFile(FOLDER, "main.tf"), given)).content).toEqual({
      _tag: "Text",
      text: "# main\n",
    })
  })

  it("is no folder to list, and is left out of the folder that holds it in any case", async () => {
    for (const at of [".GIT", "gitlink", "modules/.Git"]) {
      const error = await failed(readRepositoryFolder(FOLDER, at), given)
      expect(error.message, at).toBe(`${at} is git's own, which the panel doesn't list.`)
    }
    const top = await against(readRepositoryFolder(FOLDER), given)
    expect(top.entries.map(({ name }) => name)).toEqual(["gitlink", "main.tf", "modules"])
  })

  // Bun's realpath on macOS takes a `\` in a name for a separator: it
  // fails on such a name, or gives another file that has that path.
  it("is read at the real path it was judged at, and not at all when it has none", async () => {
    const linked = {
      ...given,
      files: { ...FILES, "a/b": "the a/b file\n", "e/f/inside.txt": "" },
      folders: [...FOLDERS, "a", "e", "e/f"],
      links: { ...LINKS, "a\\b": ".git/config", "e\\f": ".git" },
    }
    const noRealPath = {
      ...linked,
      change: (fs: FileSystemShape) => ({
        realpath: (at: string) =>
          at.includes("\\") ? Effect.fail(new FileNotFoundError({ path: at })) : fs.realpath(at),
      }),
    }
    expect((await against(readRepositoryFile(FOLDER, "a\\b"), noRealPath)).content).toEqual({
      _tag: "Unreadable",
      reason: "It is no longer there.",
    })
    expect((await failed(readRepositoryFolder(FOLDER, "e\\f"), noRealPath)).message).toBe(
      "e\\f is no longer there.",
    )
    // Another file's real path: that file is what is read, not the link.
    const another = {
      ...linked,
      change: (fs: FileSystemShape) => ({
        realpath: (at: string) => fs.realpath(at.replaceAll("\\", "/")),
      }),
    }
    const read = await against(readRepositoryFile(FOLDER, "a\\b"), another)
    expect(read.content).toEqual({ _tag: "Text", text: "the a/b file\n" })
    expect(JSON.stringify(read)).not.toContain("SECRET")
    const listed = await against(readRepositoryFolder(FOLDER, "e\\f"), another)
    expect(listed.entries).toEqual([{ name: "inside.txt", kind: "file" }])
    // A real path outside the repository, whatever the containment check said.
    const away = {
      ...linked,
      change: (fs: FileSystemShape) => ({
        realpath: (at: string) =>
          at.includes("\\") ? Effect.succeed("/elsewhere/secret") : fs.realpath(at),
        readFileUpTo: (at: string) => Effect.die(`read ${at}`),
      }),
    }
    expect((await against(readRepositoryFile(FOLDER, "a\\b"), away)).content).toEqual({
      _tag: "Unreadable",
      reason: "It leads outside the repository.",
    })
    expect((await failed(readRepositoryFolder(FOLDER, "e\\f"), away)).message).toBe(
      "e\\f leads outside the repository.",
    )
  })

  it("is not what a name holding a NUL byte names: it names nothing", async () => {
    const file = await against(readRepositoryFile(FOLDER, "main\0.tf"), given)
    expect(file.content).toEqual({
      _tag: "Unreadable",
      reason: "It names no file: a name can't hold a NUL byte.",
    })
    const error = await failed(readRepositoryFolder(FOLDER, "mod\0ules"), given)
    expect(error.message).toBe("mod\0ules names no folder: a name can't hold a NUL byte.")
  })
})

describe("a repository's file", () => {
  it("is its text and size", async () => {
    const file = await against(readRepositoryFile(FOLDER, "modules/vpc/vpc.tf"), {
      files: { "modules/vpc/vpc.tf": "# vpc\n" },
    })
    expect(file).toEqual({
      path: "modules/vpc/vpc.tf",
      size: 6,
      content: { _tag: "Text", text: "# vpc\n" },
    })
    expect(Schema.decodeUnknownSync(RepositoryFile)(file)).toEqual(file)
  })

  it("is binary with a NUL byte, and too large past the limit, by its size or by what it read", async () => {
    const files = {
      "logo.png": new Uint8Array([0x89, 0x50, 0x00, 0x01]),
      "big.log": "x".repeat(LIMITS.maxRepositoryFileBytes + 1),
      "edge.txt": "x".repeat(LIMITS.maxRepositoryFileBytes),
    }
    const content = (at: string, given: Repository = { files }) =>
      against(readRepositoryFile(FOLDER, at), given).then((file) => [file.size, file.content._tag])
    expect(await content("logo.png")).toEqual([4, "Binary"])
    expect(await content("big.log")).toEqual([LIMITS.maxRepositoryFileBytes + 1, "TooLarge"])
    // Too large by its size, it isn't read at all.
    expect(
      await content("big.log", {
        files,
        change: () => ({ readFileUpTo: (at) => Effect.die(`read ${at}`) }),
      }),
    ).toEqual([LIMITS.maxRepositoryFileBytes + 1, "TooLarge"])
    expect(await content("edge.txt")).toEqual([LIMITS.maxRepositoryFileBytes, "Text"])
    // Grown since it was stat'ed: the read stops at the limit.
    expect(
      await content("edge.txt", {
        files,
        change: (fs) => ({
          readFileUpTo: (at, max) =>
            fs.readFileUpTo(at, max).pipe(Effect.map((head) => ({ ...head, truncated: true }))),
        }),
      }),
    ).toEqual([LIMITS.maxRepositoryFileBytes, "TooLarge"])
  })

  it("says why it has no text: git's own, gone, a folder, outside the repository, unreadable", async () => {
    const reason = async (at: string, given: Repository = {}) => {
      const file = await against(readRepositoryFile(FOLDER, at), given)
      return file.content._tag === "Unreadable"
        ? [file.size, file.content.reason]
        : file.content._tag
    }
    const files = { ".git/config": "[remote]\n", "main.tf": "# main\n", "modules/vpc/vpc.tf": "" }
    expect(await reason(".git/config", { files })).toEqual([
      0,
      "It is git's own, which the panel doesn't show.",
    ])
    expect(await reason("gone.txt", { files })).toEqual([0, "It is no longer there."])
    expect(await reason("modules", { files, folders: ["modules"] })).toEqual([0, "It is a folder."])
    expect(
      await reason("main.tf", {
        files,
        change: () => ({ isContainedInReal: () => Effect.succeed(false) }),
      }),
    ).toEqual([0, "It leads outside the repository."])
    expect(
      await reason("main.tf", {
        files,
        change: () => ({
          readFileUpTo: (at) => Effect.fail(new FileReadError({ path: at, cause: "EACCES" })),
        }),
      }),
    ).toEqual([0, "It could not be read."])
  })
})
