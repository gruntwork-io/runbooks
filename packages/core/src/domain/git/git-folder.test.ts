import { describe, expect, it } from "bun:test"
import { gitFolderPart } from "./git-folder.ts"

describe("gitFolderPart", () => {
  it.each([
    [".git", ".git"],
    ["sub/.git", ".git"],
    [".git/config", ".git"],
    ["a\\.GIT\\hooks", ".GIT"],
    [".Git", ".Git"],
    // Windows drops trailing dots and spaces, and reads a stream after `:`.
    [".git.", ".git."],
    [".git . ", ".git . "],
    [".git::$INDEX_ALLOCATION", ".git::$INDEX_ALLOCATION"],
    // Windows' short name for `.git`.
    ["git~1", "git~1"],
    ["sub/GIT~1/config", "GIT~1"],
    // HFS+ ignores these code points.
    [".g\u200cit", ".g\u200cit"],
    ["\ufeff.git", "\ufeff.git"],
  ])("finds %p naming the folder git keeps a repository in, as %p", (written, part) => {
    expect(gitFolderPart(written)).toBe(part)
  })

  it.each(["repo", ".gitignore", ".github/workflows", "a.git", "git", ".gitx", "git~2", "", "."])(
    "finds no such folder in %p",
    (written) => {
      expect(gitFolderPart(written)).toBeUndefined()
    },
  )
})
