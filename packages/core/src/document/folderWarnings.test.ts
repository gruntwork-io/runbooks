import { describe, expect, it } from "bun:test"
import { folderWarnings } from "./folderWarnings.ts"
import type { LeftOut, RunbookFolderRead } from "./files.ts"

const read = (...leftOut: ReadonlyArray<LeftOut>): RunbookFolderRead => ({
  _tag: "Read",
  files: new Map(),
  leftOut,
})

/** What a script that could read the folder's left-out paths is warned of. */
const leftOutRead = (folder: RunbookFolderRead) => folderWarnings(folder, true)

/** A folder that gets no copy warns the same whether or not a script could read it. */
const noCopy = (folder: RunbookFolderRead) => {
  const warnings = folderWarnings(folder, true)
  expect(folderWarnings(folder, false)).toEqual(warnings)
  return warnings
}

const ZERO_WIDTH = String.fromCodePoint(0x200b)
const OVERRIDE = String.fromCodePoint(0x202e)

describe("the warnings on scripts' copy of the runbook's folder", () => {
  it("say nothing of a folder copied whole", () => {
    expect(leftOutRead(read())).toEqual([])
  })

  it("say nothing of what the copy leaves out when no script could read it: no script file, and no script that names $RUNBOOK_SOURCE_FILES", () => {
    expect(
      folderWarnings(
        read(
          { path: "big.bin", why: "fileBytes" },
          { path: "link.sh", why: "link" },
          { path: "locked.txt", why: "unreadable" },
          { path: "pipe", why: "special" },
        ),
        false,
      ),
    ).toEqual([])
  })

  it("name each path left out once, in one warning for each reason, links first", () => {
    const warnings = leftOutRead(
      read(
        { path: "big.bin", why: "fileBytes" },
        { path: "link.sh", why: "link" },
        { path: "locked.txt", why: "unreadable" },
        { path: "pipe", why: "special" },
      ),
    )
    expect(warnings).toHaveLength(4)
    expect(warnings[0]).toContain("link.sh")
    expect(warnings[0]).toContain("symbolic link")
    expect(warnings[1]).toContain("pipe")
    expect(warnings[1]).toContain("neither a file nor a folder")
    expect(warnings[2]).toContain("locked.txt")
    expect(warnings[2]).toContain("permissions")
    expect(warnings[3]).toContain("big.bin")
    expect(warnings[3]).toContain("1 MiB")
  })

  it("name the first three paths of a reason and count the rest", () => {
    const [warning, ...rest] = leftOutRead(
      read(
        ...["one.sh", "two.sh", "three.sh", "four.sh", "five.sh"].map((path) => ({
          path,
          why: "link" as const,
        })),
      ),
    )
    expect(rest).toEqual([])
    expect(warning).toContain("one.sh, two.sh, three.sh, and 2 more")
    expect(warning).not.toContain("four.sh")
    expect(warning).not.toContain("five.sh")
  })

  it("name the reason before the paths when there are more than one, and after the one path when there is one", () => {
    const [many] = leftOutRead(read({ path: "a.sh", why: "link" }, { path: "b.sh", why: "link" }))
    const [one] = leftOutRead(read({ path: "a.sh", why: "link" }))
    expect(many).toStartWith(
      "Scripts' copy of the runbook's folder leaves out these symbolic links, which Runbooks doesn't follow: a.sh, b.sh.",
    )
    expect(one).toStartWith(
      "Scripts' copy of the runbook's folder leaves out a.sh, a symbolic link, which Runbooks doesn't follow.",
    )
  })

  it("cut each path it names to its first 400 characters and …, so three long ones still fit a warning", () => {
    const long = (n: number) => `${String(n)}${"x".repeat(5000)}.sh`
    const [warning] = leftOutRead(
      read(...[1, 2, 3, 4].map((n) => ({ path: long(n), why: "fileBytes" as const }))),
    )
    const named = warning!.split(": ")[1]!.split(", and 1 more")[0]!.split(", ")
    expect(named).toHaveLength(3)
    for (const path of named) {
      expect(path).toEndWith("…")
      expect(path.length).toBe(401)
    }
    expect(warning!.length).toBeLessThanOrEqual(2000)
  })

  it("quote a path a reader can't see as written on one line, each hidden character named, and cut a long one", () => {
    const hostile = `ru${ZERO_WIDTH}n${OVERRIDE}.sh\nrm -rf\t~`
    const long = `${"x".repeat(5000)}.sh`
    const warnings = leftOutRead(
      read(
        { path: hostile, why: "link" },
        { path: long, why: "link" },
        { path: `${long}2`, why: "link" },
      ),
    )
    expect(warnings).toHaveLength(1)
    const [warning] = warnings
    for (const hidden of ["\n", "\t", ZERO_WIDTH, OVERRIDE]) expect(warning).not.toContain(hidden)
    expect(warning).toContain("U+200B")
    expect(warning).toContain("U+202E")
    expect(warning).toContain("…")
    expect(warning!.length).toBeLessThanOrEqual(2000)
  })

  it.each([
    ["entries", "", "over 2,000 files and folders"],
    ["folderBytes", "", "over 8 MiB"],
    ["depth", "a/b/c", "over 16 folders deep, at a/b/c"],
  ] as const)(
    "say a folder over its %s limit gets no copy, and the variable is unset",
    (limit, path, says) => {
      const warnings = noCopy({ _tag: "OverLimit", limit, path })
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain(says)
      expect(warnings[0]).toContain("`$RUNBOOK_SOURCE_FILES` is unset")
      expect(warnings[0]).toContain("node_modules")
    },
  )

  it.each([
    ["home", "your home folder"],
    ["root", "a file system root"],
  ] as const)("say a runbook in %s isn't copied, and the variable is unset", (why, says) => {
    const warnings = noCopy({ _tag: "NotWalked", why })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(says)
    expect(warnings[0]).toContain("`$RUNBOOK_SOURCE_FILES` is unset")
  })

  it("say a folder that can't be read gets no copy, and the variable is unset", () => {
    const warnings = noCopy({ _tag: "Unreadable" })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("can't read the runbook's folder")
    expect(warnings[0]).toContain("`$RUNBOOK_SOURCE_FILES` is unset")
  })
})
