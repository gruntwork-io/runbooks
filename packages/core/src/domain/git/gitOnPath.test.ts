import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { FileNotFoundError, FileReadError } from "../../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { gitOnPath } from "./gitOnPath.ts"

type Entry = "runnable" | "not runnable" | "folder" | "unreadable"

const MODES: Readonly<Record<Entry, number>> = {
  runnable: 0o755,
  "not runnable": 0o644,
  folder: 0o755,
  unreadable: 0,
}

const resolve = async (
  pathValue: string | undefined,
  platform: NodeJS.Platform,
  entries: Readonly<Record<string, Entry>> = {},
) => {
  const asked: string[] = []
  const stat: FileSystemShape["stat"] = (at) =>
    Effect.suspend((): ReturnType<FileSystemShape["stat"]> => {
      asked.push(at)
      const entry = entries[at]
      if (entry === undefined) return Effect.fail(new FileNotFoundError({ path: at }))
      if (entry === "unreadable")
        return Effect.fail(new FileReadError({ path: at, cause: new Error("EACCES") }))
      return Effect.succeed({
        size: 1,
        isFile: entry !== "folder",
        isDirectory: entry === "folder",
        mtime: new Date(0),
        mode: Option.some(MODES[entry]),
        identity: Option.none(),
      })
    })
  const found = await Effect.runPromise(
    gitOnPath(pathValue, platform).pipe(
      Effect.provide(Layer.succeed(FileSystem, { ...testFileSystem(), stat })),
    ),
  )
  return { found, asked }
}

describe("gitOnPath on macOS and Linux", () => {
  it.each(["darwin", "linux"] as const)(
    "on %s, finds git in the first PATH entry that holds one it may run, and asks no entry after it",
    async (platform) => {
      expect(
        await resolve("/opt/none:/usr/local/bin:/usr/bin", platform, {
          "/usr/local/bin/git": "runnable",
          "/usr/bin/git": "runnable",
        }),
      ).toEqual({ found: "/usr/local/bin/git", asked: ["/opt/none/git", "/usr/local/bin/git"] })
    },
  )

  it.each(["", ".", "./bin", "bin", "..", "~/bin"])(
    "skips the entry %j, a folder relative to where git runs, though a git it may run is there",
    async (entry) => {
      const { found, asked } = await resolve(`${entry}:/usr/bin`, "linux", {
        git: "runnable",
        "bin/git": "runnable",
        "../git": "runnable",
        "~/bin/git": "runnable",
        "/usr/bin/git": "runnable",
      })
      expect(found).toBe("/usr/bin/git")
      expect(asked).toEqual(["/usr/bin/git"])
    },
  )

  it("skips a git that is a folder, one it may not run and one it can't stat, for the next entry's", async () => {
    expect(
      await resolve("/a:/b:/c:/d", "linux", {
        "/a/git": "folder",
        "/b/git": "not runnable",
        "/c/git": "unreadable",
        "/d/git": "runnable",
      }),
    ).toEqual({ found: "/d/git", asked: ["/a/git", "/b/git", "/c/git", "/d/git"] })
  })

  it.each([undefined, "", ".", "::", ".:bin:", "/a:/b"])(
    "finds no git on the PATH %j, whose absolute entries hold none",
    async (pathValue) => {
      expect(
        (await resolve(pathValue, "linux", { git: "runnable", "bin/git": "runnable" })).found,
      ).toBeUndefined()
    },
  )
})

describe("gitOnPath on Windows", () => {
  it("tries git.com, then git.exe, in each entry in turn, and never a bare git", async () => {
    expect(
      await resolve("C:\\Tools;C:\\Program Files\\Git\\cmd", "win32", {
        "C:\\Tools\\git": "runnable",
        "C:\\Program Files\\Git\\cmd\\git.exe": "not runnable",
      }),
    ).toEqual({
      found: "C:\\Program Files\\Git\\cmd\\git.exe",
      asked: [
        "C:\\Tools\\git.com",
        "C:\\Tools\\git.exe",
        "C:\\Program Files\\Git\\cmd\\git.com",
        "C:\\Program Files\\Git\\cmd\\git.exe",
      ],
    })
  })

  it("takes git.com ahead of git.exe in one entry, and an earlier entry's git.exe ahead of a later one's git.com", async () => {
    const both = { "C:\\Git\\git.com": "not runnable", "C:\\Git\\git.exe": "not runnable" } as const
    expect((await resolve("C:\\Git", "win32", both)).found).toBe("C:\\Git\\git.com")
    expect(
      (
        await resolve("C:\\A;C:\\B", "win32", {
          "C:\\A\\git.exe": "not runnable",
          "C:\\B\\git.com": "not runnable",
        })
      ).found,
    ).toBe("C:\\A\\git.exe")
  })

  it("reads an entry in double quotes without them, as Windows does", async () => {
    expect(
      (
        await resolve('"C:\\Program Files\\Git\\cmd";C:\\Windows', "win32", {
          "C:\\Program Files\\Git\\cmd\\git.exe": "not runnable",
        })
      ).found,
    ).toBe("C:\\Program Files\\Git\\cmd\\git.exe")
  })

  it.each(["", ".", "bin", ".\\bin", "C:bin"])(
    "skips the entry %j, a folder relative to where git runs, though a git is there",
    async (entry) => {
      const { found, asked } = await resolve(`${entry};C:\\Git\\cmd`, "win32", {
        "git.com": "not runnable",
        "git.exe": "not runnable",
        "bin\\git.exe": "not runnable",
        "C:bin\\git.exe": "not runnable",
        "C:\\Git\\cmd\\git.exe": "not runnable",
      })
      expect(found).toBe("C:\\Git\\cmd\\git.exe")
      expect(asked).toEqual(["C:\\Git\\cmd\\git.com", "C:\\Git\\cmd\\git.exe"])
    },
  )

  it("skips an entry rooted on no drive, which names a folder on whichever drive git runs from", async () => {
    expect(
      await resolve("\\Tools;C:\\Git\\cmd", "win32", {
        "\\Tools\\git.exe": "not runnable",
        "C:\\Git\\cmd\\git.exe": "not runnable",
      }),
    ).toEqual({
      found: "C:\\Git\\cmd\\git.exe",
      asked: ["C:\\Git\\cmd\\git.com", "C:\\Git\\cmd\\git.exe"],
    })
  })

  it.each([
    ["\\\\server\\tools", "\\\\server\\tools\\git.exe"],
    ["C:/Git/cmd", "C:\\Git\\cmd\\git.exe"],
  ])("takes an entry %j, which names a share or a drive", async (entry, git) => {
    expect((await resolve(entry, "win32", { [git]: "not runnable" })).found).toBe(git)
  })

  it("skips a git.com that is a folder, and one it can't stat", async () => {
    expect(
      (
        await resolve("C:\\A;C:\\B;C:\\C", "win32", {
          "C:\\A\\git.com": "folder",
          "C:\\B\\git.com": "unreadable",
          "C:\\C\\git.exe": "not runnable",
        })
      ).found,
    ).toBe("C:\\C\\git.exe")
  })
})
