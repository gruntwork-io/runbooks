import { describe, it, expect } from "bun:test"
import { posix, win32 } from "node:path"
import {
  RELATIVE_NO_UP_PATTERN,
  hasUpPart,
  labelInside,
  isAbsoluteAnywhere,
  staysInside,
  windowsNameProblem,
} from "./relative-path.ts"
import { anyOf, holds, textOf } from "./test-utils/holds.ts"

describe("hasUpPart", () => {
  it("finds a `..` part anywhere, by either separator", () => {
    for (const p of ["../etc/passwd", "foo/../bar", "..", "foo/..", "foo\\..\\bar"])
      expect([p, hasUpPart(p)]).toEqual([p, true])
  })

  it("finds a part Windows reads as `..`: two dots with only dots and spaces around them", () => {
    for (const p of [".. /x", "a\\.. \\b", "a/.. ", "...", "a/.../b"])
      expect([p, hasUpPart(p)]).toEqual([p, true])
  })

  it("finds none in a name with two dots in it", () => {
    for (const p of ["foo/bar", "./foo", "foo/bar/baz", "file..txt", "v1..2/x", "a../b"])
      expect([p, hasUpPart(p)]).toEqual([p, false])
  })
})

describe("windowsNameProblem", () => {
  it("says why Windows reads a name as something else", () => {
    const colon = "has a colon"
    const dot = "ends in a dot"
    const space = "ends in a space"
    const device = "is the name of a device on Windows"
    for (const [name, why] of [
      ["a:b", colon],
      ["C:", colon],
      ["nul:", colon],
      ["infra.", dot],
      ["...", dot],
      ["infra ", space],
      [".. ", space],
      [" ", space],
      ["nul ", space],
      ["CON", device],
      ["prn", device],
      ["Aux", device],
      ["nul.txt", device],
      ["nul.tar.gz", device],
      ["con .txt", device],
      ["COM1", device],
      ["com9.log", device],
      ["LPT1", device],
      ["lpt9", device],
      ["COM\u00b9", device],
      ["com\u00b2.txt", device],
      ["LPT\u00b3", device],
    ] as const)
      expect([name, windowsNameProblem(name)]).toEqual([name, why])
  })

  it("has nothing to say of any other name, nor of an empty, . or .. part", () => {
    for (const name of [
      "",
      ".",
      "..",
      "infra",
      ".github",
      " infra",
      "a b",
      "COM0",
      "LPT0",
      "COM10",
      "com",
      "console",
      "nul-1",
      "xnul",
      "a.nul",
      ".nul",
    ])
      expect([name, windowsNameProblem(name)]).toEqual([name, undefined])
  })
})

describe("isAbsoluteAnywhere", () => {
  it("is true for a path absolute on some system", () => {
    for (const p of ["/foo", "/", "\\foo", "\\\\server\\share", "C:\\x", "C:x", "c:/x"])
      expect([p, isAbsoluteAnywhere(p)]).toEqual([p, true])
  })

  it("is false for a relative path", () => {
    for (const p of ["foo/bar", "./foo", "", "b/c", "foo/C:"])
      expect([p, isAbsoluteAnywhere(p)]).toEqual([p, false])
  })
})

describe("staysInside", () => {
  it("is true for a path that never goes above its folder, part by part", () => {
    for (const p of [".", "./", "envs", "envs/../envs", "./live/", "a\\b\\..", "v1..2"])
      expect([p, staysInside(p)]).toEqual([p, true])
  })

  it("is false for an absolute path, or one that goes above its folder at any point", () => {
    for (const p of [
      "/x",
      "\\x",
      "C:\\x",
      "C:x",
      "..",
      "../live",
      "envs/../..",
      "..\\live",
      ".. /live",
      "envs/.. /. ..",
      "../x/../x",
      "./..",
      ".//..",
      "a\\a/../..",
    ])
      expect([p, staysInside(p)]).toEqual([p, false])
  })
})

describe("a path made of any parts", () => {
  const paths = anyOf(
    textOf(["a", "/", "\\", "..", ".", " ", "C:", "...", ". .", "b "], 8),
    textOf(["a/", "a\\", "../", "..", "./"], 6),
  )
  const tries = { runs: 5_000, size: 20 }

  it("resolves under the folder it is read from where it stays inside, by POSIX and by Windows", () =>
    holds(paths, { ...tries, least: { "stays inside past a ..": 150 } }, (path) => {
      if (!staysInside(path)) return undefined
      const at = (system: typeof posix, root: string) =>
        expect(system.resolve(root, path) + system.sep).toStartWith(root + system.sep)
      at(posix, "/up/root")
      at(win32, "C:\\up\\root")
      return hasUpPart(path) ? "stays inside past a .." : undefined
    }))

  it("is matched by RELATIVE_NO_UP_PATTERN where it is relative and no part goes up", () => {
    const pattern = new RegExp(RELATIVE_NO_UP_PATTERN)
    return holds(paths, { ...tries, least: { matched: 1_000, refused: 1_000 } }, (path) => {
      const matched = pattern.test(path)
      expect(matched).toBe(!isAbsoluteAnywhere(path) && !hasUpPart(path))
      return matched ? "matched" : "refused"
    })
  })
})

describe("labelInside", () => {
  it("gives the rest of a path after its root and a separator, on either system", () => {
    const cases: ReadonlyArray<readonly [string, string, string | undefined]> = [
      ["/work", "/work/infra-live", "infra-live"],
      ["/work/", "/work/envs/dev", "envs/dev"],
      ["/", "/repo", "repo"],
      ["/work", "/work//infra", "infra"],
      ["C:\\work", "C:\\work\\infra", "infra"],
      ["C:\\", "C:\\infra", "infra"],
      ["C:\\work\\", "C:\\work\\infra", "infra"],
    ]
    for (const [root, path, rest] of cases)
      expect([root, path, labelInside(root, path)]).toEqual([root, path, rest])
  })

  it("gives no empty label: none for the root itself, by any of its spellings", () => {
    for (const [root, path] of [
      ["/work", "/work"],
      ["/work/", "/work"],
      ["/work", "/work/"],
      ["/work", "/work//"],
      ["/", "/"],
      ["C:\\work", "C:\\work\\"],
      ["C:\\", "C:\\"],
    ] as const)
      expect([root, path, labelInside(root, path)]).toEqual([root, path, undefined])
  })

  it("reads a \\ that ends a root that uses / as part of its last folder's name, as the system does", () => {
    for (const [root, path] of [
      ["/work\\", "/work"],
      ["/work\\", "/work/x"],
    ] as const)
      expect([root, path, labelInside(root, path)]).toEqual([root, path, undefined])
  })

  it("decides whether a root uses / from the root alone: under a Windows root that ends in \\, a path that uses / has a label", () => {
    // Windows takes / as a separator too: read from the path, its / would make the root's \ part of a name.
    for (const [root, path, rest] of [
      ["C:\\work\\", "C:\\work/infra", "infra"],
      ["C:\\work\\", "C:\\work\\envs/dev", "envs/dev"],
    ] as const)
      expect([root, path, labelInside(root, path)]).toEqual([root, path, rest])
  })

  it("gives nothing for a path outside its root: a sibling whose name starts with the root's, one as long as the root, or one that differs only in case", () => {
    for (const [root, path] of [
      ["/work", "/workshop/x"],
      ["/work", "/other/x"],
      ["/work", "/play/x"],
      ["/work", "/WORK/x"],
      ["/work/a", "/work"],
    ] as const)
      expect([root, path, labelInside(root, path)]).toEqual([root, path, undefined])
  })

  it("gives nothing where text alone can't place the path: an empty root or path, a . part or one Windows reads as .., or a \\ under a root that uses /", () => {
    for (const [root, path] of [
      ["", "/x"],
      ["/", ""],
      ["/work", "/work/.."],
      ["/work", "/work/../x"],
      ["/work", "/work/a/../b"],
      ["/work", "/work/./x"],
      ["C:\\work", "C:\\work\\..\\x"],
      // Windows reads these as `..`, so they place no path on any system, though macOS and Linux read them as names.
      ["/work", "/work/.../x"],
      ["/work", "/work/.. /x"],
      ["C:\\work", "C:\\work\\...\\x"],
      // On a system whose separator is /, a \ is part of a name: /work\x is a sibling of /work.
      ["/work", "/work\\x"],
      ["/work", "/work/a\\b"],
    ] as const)
      expect([root, path, labelInside(root, path)]).toEqual([root, path, undefined])
  })
})
