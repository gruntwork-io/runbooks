import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Result } from "effect"
import { folderIn, fullPathIn, NAME_MAX_BYTES, refusalClause } from "./folderInside.ts"

describe("the full path of a file listed in a folder", () => {
  it("joins the two with the folder's own separator, doubling none", () => {
    const listed = "parcel-eta/staging/deployment.yaml"
    for (const [folder, full] of [
      ["/work/s1/generated", "/work/s1/generated/parcel-eta/staging/deployment.yaml"],
      ["/work/s1/generated/", "/work/s1/generated/parcel-eta/staging/deployment.yaml"],
      ["/", "/parcel-eta/staging/deployment.yaml"],
      ["C:\\s1\\generated", "C:\\s1\\generated\\parcel-eta\\staging\\deployment.yaml"],
      ["C:\\s1\\generated\\", "C:\\s1\\generated\\parcel-eta\\staging\\deployment.yaml"],
      ["C:\\", "C:\\parcel-eta\\staging\\deployment.yaml"],
      ["\\\\srv\\share", "\\\\srv\\share\\parcel-eta\\staging\\deployment.yaml"],
    ] as const)
      expect(fullPathIn(folder, listed)).toBe(full)
  })

  it("leaves a backslash in a name as it is where the separator is a slash", () => {
    expect(fullPathIn("/work/generated", "a\\b/c.txt")).toBe("/work/generated/a\\b/c.txt")
  })
})

const landed = (working: string, written: string): ReadonlyArray<string> | string => {
  const placed = folderIn(working, written)
  if (Result.isSuccess(placed)) return placed.success
  const refusal = placed.failure
  return refusal._tag === "Outside" ? `Outside${refusal.absolute ? ":absolute" : ""}` : refusal._tag
}

const UNIX = "/work/sessions/s1"
const WINDOWS = "C:\\Users\\me\\sessions\\s1"
const UNC = "\\\\srv\\share\\sessions\\s1"

describe("a folder as a Unix working folder reads it", () => {
  it("lands a relative path below the folder, `.` and empty parts left out and `..` taking the part before it", () => {
    for (const [written, names] of [
      ["infra", ["infra"]],
      ["./infra//live/", ["infra", "live"]],
      ["a/../infra", ["infra"]],
      ["a/../infra2", ["infra2"]],
      [".github", [".github"]],
      [".", []],
      ["./", []],
      ["infra/..", []],
      ["nested/../.", []],
    ] as const)
      expect(landed(UNIX, written), written).toEqual(names)
  })

  it("reads a part as a name where only Windows reads it otherwise: `...`, a drive, a UNC path, a backslash", () => {
    for (const [written, names] of [
      ["...", ["..."]],
      ["a/.../b", ["a", "...", "b"]],
      [".. /x", [".. ", "x"]],
      ["C:\\x", ["C:\\x"]],
      ["C:x", ["C:x"]],
      ["\\\\srv\\share", ["\\\\srv\\share"]],
      ["a\\b", ["a\\b"]],
      ["..\\infra", ["..\\infra"]],
    ] as const)
      expect(landed(UNIX, written), written).toEqual(names)
  })

  it("lands an absolute path that starts with the folder, and refuses any other", () => {
    expect(landed(UNIX, `${UNIX}/repo`)).toEqual(["repo"])
    expect(landed(UNIX, `${UNIX}/`)).toEqual([])
    expect(landed(UNIX, UNIX)).toEqual([])
    expect(landed(UNIX, `${UNIX}/a/../b`)).toEqual(["b"])
    expect(landed(`${UNIX}/`, `${UNIX}/repo`)).toEqual(["repo"])
    for (const written of [
      "/etc",
      "/work/sessions",
      "/work/sessions/s10/x",
      `${UNIX}/../s2/x`,
      "/",
      "/..",
    ])
      expect(landed(UNIX, written), written).toBe("Outside:absolute")
  })

  it("refuses a relative path that goes above the folder at any point, even to come back", () => {
    for (const written of ["..", "../x", "a/../..", "../s1/infra", "a/../../s1/infra"])
      expect(landed(UNIX, written), written).toBe("Outside")
  })

  it("refuses a NUL character, a name of more than NAME_MAX_BYTES bytes, and a part git reads as .git", () => {
    expect(landed(UNIX, "a\0b")).toBe("HoldsNul")
    expect(landed(UNIX, "..\0")).toBe("HoldsNul")
    expect(landed(UNIX, "x".repeat(NAME_MAX_BYTES))).toEqual(["x".repeat(NAME_MAX_BYTES)])
    expect(landed(UNIX, "x".repeat(NAME_MAX_BYTES + 1))).toBe("NameTooLong")
    expect(landed(UNIX, "\u20ac".repeat(85))).toEqual(["\u20ac".repeat(85)])
    expect(landed(UNIX, "\u20ac".repeat(86))).toBe("NameTooLong")
    expect(folderIn(UNIX, "\u20ac".repeat(86))).toEqual(
      Result.fail({ _tag: "NameTooLong", bytes: 258 }),
    )
    for (const written of [".git", "a/.GIT", "git~1", "x\\.git", ".Git. /config"])
      expect(landed(UNIX, written), written).toBe("GitFolder")
  })

  it("counts only the names it lands in: a long name that `..` takes out is no name", () => {
    expect(landed(UNIX, `${"x".repeat(300)}/../infra`)).toEqual(["infra"])
  })
})

describe("a folder as a Windows working folder reads it", () => {
  it("reads either separator, and a part that goes up as Windows reads one, `...` and `.. ` among them", () => {
    for (const [written, names] of [
      ["infra\\live", ["infra", "live"]],
      ["infra/live", ["infra", "live"]],
      ["a\\..\\infra", ["infra"]],
      [".\\infra\\\\live\\", ["infra", "live"]],
      [".", []],
      ["a\\...\\infra", ["infra"]],
      ["a\\.. \\infra", ["infra"]],
    ] as const)
      expect(landed(WINDOWS, written), written).toEqual(names)
    for (const written of ["..\\x", "...\\x", ".. /x", "a\\..\\..", "..\\s1\\infra"])
      expect(landed(WINDOWS, written), written).toBe("Outside")
  })

  it("lands an absolute path that starts with the folder in any case, and refuses any other, a drive's or a UNC's", () => {
    expect(landed(WINDOWS, `${WINDOWS}\\repo`)).toEqual(["repo"])
    expect(landed(WINDOWS, "c:/users/ME/sessions/S1/repo")).toEqual(["repo"])
    expect(landed(WINDOWS, WINDOWS)).toEqual([])
    expect(landed(UNC, `${UNC}\\repo`)).toEqual(["repo"])
    for (const written of [
      "C:\\x",
      "D:\\Users\\me\\sessions\\s1\\x",
      "C:x",
      "\\x",
      "/x",
      "\\\\srv\\share",
      UNC,
    ])
      expect(landed(WINDOWS, written), written).toBe("Outside:absolute")
    expect(landed(UNC, WINDOWS)).toBe("Outside:absolute")
  })

  it("refuses a NUL character, a long name and a part git reads as .git too, `git~1` and `.git` with trailing dots among them", () => {
    expect(landed(WINDOWS, "a\0b")).toBe("HoldsNul")
    expect(landed(WINDOWS, "x".repeat(NAME_MAX_BYTES + 1))).toBe("NameTooLong")
    for (const written of [".git", "out\\GIT~1\\config", ".Git. /config"])
      expect(landed(WINDOWS, written), written).toBe("GitFolder")
  })
})

describe("the same rule as the system's own path.resolve, where they agree on what a path is", () => {
  const PARTS = ["a", "b", ".", "..", "", ".git", "x\\y"]
  const paths = (parts: ReadonlyArray<string>, separator: string): ReadonlyArray<string> => {
    const each = parts.map((part) => [part])
    const two = parts.flatMap((a) => parts.map((b) => [a, b]))
    const three = parts.flatMap((a) => parts.flatMap((b) => parts.map((c) => [a, b, c])))
    return [...each, ...two, ...three].map((some) => some.join(separator))
  }

  it("lands where path.posix.resolve does, and refuses what it takes out of the folder", () => {
    let landedCount = 0
    for (const written of [...paths(PARTS, "/"), ...paths(PARTS, "\\")]) {
      const placed = folderIn(UNIX, written)
      const resolved = path.posix.resolve(UNIX, written)
      const inside = resolved === UNIX || resolved.startsWith(`${UNIX}/`)
      if (Result.isSuccess(placed)) {
        landedCount += 1
        expect(path.posix.join(UNIX, ...placed.success), written).toBe(resolved)
      } else if (placed.failure._tag === "Outside") expect(inside, written).toBe(false)
    }
    expect(landedCount).toBeGreaterThan(100)
  })

  it("lands where path.win32.resolve does, and refuses what it takes out of the folder", () => {
    let landedCount = 0
    for (const written of [...paths(PARTS, "\\"), ...paths(PARTS, "/")]) {
      const placed = folderIn(WINDOWS, written)
      const resolved = path.win32.resolve(WINDOWS, written).toLowerCase()
      const base = WINDOWS.toLowerCase()
      const inside = resolved === base || resolved.startsWith(`${base}\\`)
      if (Result.isSuccess(placed)) {
        landedCount += 1
        expect(path.win32.join(WINDOWS, ...placed.success).toLowerCase(), written).toBe(resolved)
      } else if (placed.failure._tag === "Outside") expect(inside, written).toBe(false)
    }
    expect(landedCount).toBeGreaterThan(100)
  })
})

describe("what is wrong with the text of a folder", () => {
  it("says it in words that follow the folder as written", () => {
    expect(refusalClause({ _tag: "HoldsNul" })).toBe(
      "holds a NUL character, which no file name can",
    )
    expect(refusalClause({ _tag: "NameTooLong", bytes: 300 })).toBe(
      "has a name of 300 bytes, past the 255 a file system takes",
    )
    expect(refusalClause({ _tag: "GitFolder", part: ".GIT" })).toBe(
      "names .GIT, which git reads as a repository's own folder (.git)",
    )
  })

  it("names a part by its code points where it holds a control or an invisible character", () => {
    expect(refusalClause({ _tag: "GitFolder", part: ".git\u202e" })).toContain("<U+202E>")
  })
})
