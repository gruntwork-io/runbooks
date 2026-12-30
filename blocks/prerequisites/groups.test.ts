import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { type Entry, type FaultyTool, type Folder, groupsOf, type ToolGroup } from "./groups.ts"
import type { CheckFindings, ToolFinding } from "./results.ts"
import { type ToolList, ToolListYaml } from "./toolList.ts"

const listOf = (...tools: ReadonlyArray<unknown>): ToolList =>
  Schema.decodeUnknownSync(ToolListYaml)({ tools })

const found: ToolFinding = { status: "found", path: "/usr/bin/tool" }
const missing: ToolFinding = { status: "missing" }

const nameOf = (entry: Entry): string =>
  entry._tag === "AnyOf"
    ? `any(${entry.tools.map(({ tool }) => tool.name).join(" ")})`
    : entry.tool.name

const outline = (groups: ReadonlyArray<ToolGroup> | undefined) =>
  groups?.map(({ name, entries }) => [name, entries.map(nameOf)])

function entriesOf(list: ToolList, findings: CheckFindings, sessionFolder?: string) {
  const groups = groupsOf(list, findings, sessionFolder) ?? []
  return groups.flatMap(({ entries }) => entries)
}

function faultsOf(list: ToolList, findings: CheckFindings, sessionFolder?: string) {
  return entriesOf(list, findings, sessionFolder).flatMap((entry): ReadonlyArray<FaultyTool> => {
    if (entry._tag === "AnyOf") return entry.tools
    return entry._tag === "Faulty" ? [entry] : []
  })
}

function faultOf(finding: ToolFinding, tool: object = {}) {
  const list = listOf({ name: "tofu", version: "~> 1.6", ...tool })
  return faultsOf(list, { tools: { tofu: finding } })[0]
}

describe("the groups of a check's tools", () => {
  it("stands them in Fix these, You can do without and Nothing to do, in the author's order", () => {
    const list = listOf("a", { name: "b", optional: true }, "c", "d", { name: "e", optional: true })
    const tools = { a: found, b: missing, c: missing, d: found, e: missing }
    expect(outline(groupsOf(list, { tools }))).toEqual([
      ["fix", ["c"]],
      ["without", ["b", "e"]],
      ["fine", ["a", "d"]],
    ])
  })

  it("leaves out a group with no tool", () => {
    const list = listOf("b", "a")
    expect(outline(groupsOf(list, { tools: { a: missing, b: missing } }))).toEqual([
      ["fix", ["b", "a"]],
    ])
  })

  it.each<[boolean, ToolGroup["name"]]>([
    [false, "fix"],
    [true, "without"],
  ])("keeps a list with none found whole, optional %p, under %s", (optional, group) => {
    const list = listOf({ anyOf: ["gh", "glab"], optional })
    const [only, ...others] = groupsOf(list, { tools: { gh: missing, glab: missing } }) ?? []
    expect(others).toEqual([])
    expect(outline(only && [only])).toEqual([[group, ["any(gh glab)"]]])
    expect(only?.entries[0]).toMatchObject({ _tag: "AnyOf", at: 0 })
    expect(faultsOf(list, { tools: { gh: missing, glab: missing } })).toMatchObject([
      { place: [0, 0] },
      { place: [0, 1] },
    ])
  })

  it("says which tool of a list was found, so the others aren't needed", () => {
    const list = listOf({ anyOf: ["gh", "glab"] })
    const tools = { gh: missing, glab: found }
    expect(outline(groupsOf(list, { tools }))).toEqual([["fine", ["gh", "glab"]]])
    expect(entriesOf(list, { tools })).toMatchObject([
      { _tag: "NotNeeded", words: "Not needed, because glab was found." },
      { _tag: "Passed", words: "Found, not run" },
    ])
  })

  it("passes each tool of a list that was found", () => {
    const list = listOf({ anyOf: ["gh", "glab"] })
    expect(entriesOf(list, { tools: { gh: found, glab: found } })).toMatchObject([
      { _tag: "Passed" },
      { _tag: "Passed" },
    ])
  })

  it.each<[string, CheckFindings]>([
    ["a tool", { tools: { a: found, c: found } }],
    ["a tool of a list", { tools: { a: found, b: found } }],
  ])("has none for findings that leave out %s", (_, findings) => {
    expect(groupsOf(listOf("a", { anyOf: ["b", "c"] }), findings)).toBeUndefined()
  })

  it("has none for a tool named like a property of every object that wasn't checked", () => {
    expect(groupsOf(listOf("constructor"), { tools: {} })).toBeUndefined()
  })
})

describe("the words of a tool", () => {
  it.each<[string, object, ToolFinding, string, boolean]>([
    ["its version", { version: ">= 1" }, { ...found, version: "1.8.2" }, "1.8.2", true],
    ["that it runs", { versionArgs: ["version"] }, found, "It runs", true],
    ["that it wasn't run", {}, found, "Found, not run", false],
  ])("says of a tool that passed %s", (_, tool, finding, words, ran) => {
    const list = listOf({ name: "tofu", ...tool })
    expect(entriesOf(list, { tools: { tofu: finding } })).toMatchObject([
      { _tag: "Passed", words, ran, path: "/usr/bin/tool" },
    ])
  })

  const path = "/usr/bin/tofu"
  const unknown = { status: "unknownVersion", path } as const
  const broken = { status: "broken", path, error: "it failed" } as const
  const noNumber = 'Version unknown: "tofu --version" printed no version number.'

  it.each<[string, ToolFinding, Partial<FaultyTool>]>([
    [
      "missing",
      missing,
      { words: "Not found. It isn't installed, or its folder isn't on your PATH." },
    ],
    [
      "at the wrong version",
      { status: "wrongVersion", path, version: "1.0.0" },
      { words: "Wrong version: you have 1.0.0, and this runbook needs >= 1.6, < 2.0.", path },
    ],
    [
      "of an unknown version that printed text",
      { ...unknown, printed: "dev\u202E" },
      { words: noNumber, path, printed: "dev[U+202E]" },
    ],
    [
      "of an unknown version that printed nothing",
      { ...unknown, printed: "" },
      { words: 'Version unknown: "tofu --version" printed nothing.', path },
    ],
    [
      "of an unknown version whose text was all cut",
      { ...unknown, printed: "", more: true },
      { words: noNumber, path, more: true },
    ],
    ["of an unknown version with no record of what it printed", unknown, { words: noNumber, path }],
    [
      "that printed why it doesn't run",
      { ...broken, how: "printed", more: true },
      { words: "Installed, but it doesn't run.", path, printed: "it failed", more: true },
    ],
    [
      "that doesn't run and said nothing",
      { ...broken, how: "silent" },
      { words: "Installed, but it doesn't run.", path, error: "it failed" },
    ],
    [
      "that doesn't run, with no record of how",
      { ...broken, error: "a\nb" },
      { words: "Installed, but it doesn't run.", path, printed: "a\nb" },
    ],
  ])("says of a tool %s", (_, finding, expected) => {
    const fault = faultOf(finding)
    expect(fault).toMatchObject(expected)
    for (const key of ["path", "error", "printed", "more"] as const)
      expect(fault?.[key]).toBe(expected[key])
  })

  it("marks a line break in the command it quotes", () => {
    const fault = faultOf({ ...unknown, printed: "" }, { versionArgs: ["a\nb"] })
    expect(fault?.words).toContain("[U+000A]")
    expect(fault?.words).not.toContain("\n")
  })
})

describe("the advice on a tool's path", () => {
  const wrongAt = (path: string): ToolFinding => ({ status: "wrongVersion", path, version: "1.0" })
  const ownWay = "Change its version the way you installed it, such as with Homebrew."
  const byFolder =
    "This copy comes from a version manager, such as mise or asdf, which picks a version by folder."
  const bySession = `${byFolder} The check runs in this session's folder, so a version set only in the runbook's folder has no effect.`
  const fixed =
    "This copy comes from a version manager. Setting its version for one folder may have no effect here. Set your default version, then check again. If it still finds this one, quit Runbooks and open it again, from a new terminal if you started it from one."
  const nothing =
    "A check installs nothing: if the version isn't installed, install it in a terminal first."

  it.each([
    ["/home/a/.asdf/shims/tofu", bySession],
    ["/home/a/.local/share/mise/installs/tofu/1.0/bin/tofu", fixed],
    ["/home/a/.nvm/versions/node/v20/bin/tofu", fixed],
    ["/run/user/1/fnm_multishells/1_2/bin/tofu", fixed],
    ["/c/Users/a/scoop/shims/tofu", ownWay],
    ["/usr/local/bin/shims", ownWay],
    ["/opt/homebrew/bin/tofu", ownWay],
  ])("advises on %s", (path, first) => {
    expect(faultOf(wrongAt(path))?.advice?.paragraphs[0]).toBe(first)
  })

  const usual = "/usr/bin/tofu"

  it.each<[string, ToolFinding, ReadonlyArray<string> | undefined]>([
    [
      "printed why it doesn't run",
      { status: "broken", path: usual, error: "x", how: "printed" },
      ["What it printed usually says why. Installing it again is only one of the fixes."],
    ],
    ["said nothing", { status: "broken", path: usual, error: "x", how: "silent" }, undefined],
    ["has no record of how", { status: "broken", path: usual, error: "x" }, undefined],
    ["has an unknown version", { status: "unknownVersion", path: usual }, undefined],
    ["is missing", missing, undefined],
  ])("advises a tool on its own path that %s", (_, finding, paragraphs) => {
    expect(faultOf(finding)?.advice?.paragraphs).toEqual(paragraphs)
  })

  const brokenAt = (path: string): ToolFinding => ({ status: "broken", path, error: "x" })

  it.each<[string, ToolFinding, boolean]>([
    ["a broken shim", brokenAt("/home/a/.asdf/shims/tofu"), true],
    ["a broken copy in a fixed folder", brokenAt("/home/a/.nvm/versions/node/v20/bin/tofu"), true],
    [
      "a shim of an unknown version",
      { status: "unknownVersion", path: "/home/a/.asdf/shims/tofu" },
      false,
    ],
  ])("says first, or not at all, that a check installs nothing: %s", (_, finding, said) => {
    expect(faultOf(finding)?.advice?.paragraphs.indexOf(nothing)).toBe(said ? 0 : -1)
  })

  const shimmed = wrongAt("/home/a/.asdf/shims/x")

  it.each<[string, string | undefined, Folder | undefined]>([
    ["with a session folder", "/s", { label: "Copy Session Folder Path", path: "/s" }],
    ["with none", undefined, undefined],
  ])("gives this session's folder to copy, %s", (_, session, folder) => {
    const list = listOf("tofu")
    const [fault] = faultsOf(list, { tools: { tofu: shimmed } }, session)
    expect(fault?.advice).toStrictEqual({
      paragraphs: [
        bySession,
        "For this session only: in a terminal, go to this session's folder and set the version there. A new session starts without it. For every folder: set your default version.",
      ],
      ...(folder && { folder }),
    })
  })

  it("speaks of the repository's folder where the check ran in one", () => {
    const findings = { tools: { tofu: shimmed }, folder: "/repo" }
    expect(faultsOf(listOf("tofu"), findings, "/s")[0]?.advice).toEqual({
      paragraphs: [
        `${byFolder} The check runs in the repository's folder, so a version set only in the runbook's folder has no effect.`,
        "In a terminal, go to the repository's folder and set the version there. For every folder: set your default version.",
      ],
      folder: { label: "Copy Repository Folder Path", path: "/repo" },
    })
  })

  it("sends the next tool of one manager to the first one on screen", () => {
    const installed = wrongAt("/home/a/.nvm/versions/x")
    const unrun = brokenAt("/home/a/.nvm/versions/x")
    const list = listOf({ name: "a", optional: true }, "b", "c", { name: "d", optional: true })
    const tools = { a: shimmed, b: shimmed, c: installed, d: unrun }
    expect(faultsOf(list, { tools }).map(({ tool, advice }) => [tool.name, advice])).toMatchObject([
      ["b", { paragraphs: [bySession, expect.any(String)] }],
      ["c", { paragraphs: [fixed] }],
      [
        "a",
        {
          paragraphs: [
            "This copy comes from a version manager too. Set its version as described under b.",
          ],
        },
      ],
      [
        "d",
        {
          paragraphs: [
            nothing,
            "This copy comes from a version manager too. Set its version as described under c.",
          ],
        },
      ],
    ])
  })
})
