import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import {
  CheckFindings,
  type CheckedTool,
  checkFindings,
  checkLog,
  checkOutcome,
  checkOutputs,
  checkTool,
  type ProbeOutcome,
  summary,
  unmetRequirements,
} from "./results.ts"
import { allTools, type Tool, type ToolList, ToolListYaml } from "./toolList.ts"

const read = (data: unknown): ToolList => Schema.decodeUnknownSync(ToolListYaml)(data)

const LIST = read({
  tools: [
    "git",
    { name: "tofu", version: ">= 1.6" },
    { name: "gh", versionArgs: ["--version"], optional: true },
  ],
})
const [GIT, TOFU, GH] = allTools(LIST) as [Tool, Tool, Tool]

const ran = (output: string, exitCode = 0): ProbeOutcome => ({
  _tag: "Ran",
  lines: output.split("\n"),
  exitCode,
})

const MISE_SHIM_ERROR = [
  "mise ERROR No version is set for shim: tofu",
  "Set a global default version with one of the following:",
  "mise use -g tofu@1.8.2",
  "mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information",
].join("\n")

describe("what the check found of a tool", () => {
  it("finds a tool on PATH whatever its version when it has no constraint, and misses one that isn't", () => {
    expect(checkTool(GIT, "/usr/bin/git", undefined)).toEqual({
      result: { status: "found", tool: GIT, path: "/usr/bin/git" },
    })
    expect(checkTool(GH, undefined, undefined)).toEqual({ result: { status: "missing", tool: GH } })
    expect(checkTool(GH, "/gh", ran("gh version 2.40.1 (2024-01-01)"))).toEqual({
      result: { status: "found", tool: GH, path: "/gh", version: "2.40.1" },
    })
  })

  it("checks the version of a tool with a constraint", () => {
    expect(checkTool(TOFU, "/t", ran("OpenTofu v1.8.2\non darwin_arm64")).result).toEqual({
      status: "found",
      tool: TOFU,
      path: "/t",
      version: "1.8.2",
    })
    expect(checkTool(TOFU, "/t", ran("OpenTofu v1.5.0")).result).toEqual({
      status: "wrongVersion",
      tool: TOFU,
      path: "/t",
      version: "1.5.0",
    })
  })

  it("finds a tool broken whose version command exits with an error, even when its output has a version that fits", () => {
    expect(checkTool(TOFU, "/shims/tofu", ran(MISE_SHIM_ERROR, 1))).toEqual({
      result: {
        status: "broken",
        tool: TOFU,
        path: "/shims/tofu",
        error: [
          '"tofu --version" exited with code 1. It printed:',
          "mise ERROR No version is set for shim: tofu",
          "Set a global default version with one of the following:",
          "mise use -g tofu@1.8.2",
        ].join("\n"),
      },
    })
    expect(checkTool(GH, "/gh", ran("", 127)).result).toMatchObject({
      status: "broken",
      error: '"gh --version" exited with code 127 and printed nothing.',
    })
  })

  it("finds a tool broken whose version command doesn't finish or can't start, naming the error's code alone", () => {
    expect(checkTool(TOFU, "/t", { _tag: "TimedOut", afterMillis: 15_000 }).result).toMatchObject({
      status: "broken",
      error: '"tofu --version" didn\'t finish within 15 seconds.',
    })
    expect(checkTool(TOFU, "/t", { _tag: "CouldNotRun", code: "EACCES" }).result).toMatchObject({
      status: "broken",
      error: '"tofu --version" couldn\'t run: EACCES.',
    })
  })

  it("keeps a version it can't read from a command that exits 0 as unknown, with a note of what it printed", () => {
    expect(checkTool(TOFU, "/t", ran("OpenTofu"))).toEqual({
      result: { status: "unknownVersion", tool: TOFU, path: "/t" },
      note: '"tofu --version" printed: OpenTofu',
    })
    expect(checkTool(GH, "/gh", ran("\n  \n")).note).toBe('"gh --version" printed nothing.')
    expect(checkTool(GH, "/gh", ran("x".repeat(300))).note).toBe(
      `"gh --version" printed: ${"x".repeat(200)}…`,
    )
    // Never half of a character past U+FFFF.
    expect(checkTool(GH, "/gh", ran(`${"x".repeat(199)}\u{1f600}y`)).note).toBe(
      `"gh --version" printed: ${"x".repeat(199)}…`,
    )
  })
})

describe("how a check went", () => {
  const found = (tool: Tool, version?: string) =>
    checkTool(tool, `/bin/${tool.name}`, version === undefined ? undefined : ran(version)).result
  const missing = (tool: Tool) => checkTool(tool, undefined, undefined).result

  it("passes when every tool is found, warns when only an optional one isn't, and fails when a required one isn't, at its version", () => {
    expect(checkOutcome(LIST, [found(GIT), found(TOFU, "1.8.0"), found(GH, "2.0")])).toBe("pass")
    expect(checkOutcome(LIST, [found(GIT), found(TOFU, "1.8.0"), missing(GH)])).toBe("warn")
    expect(checkOutcome(LIST, [missing(GIT), found(TOFU, "1.8.0"), found(GH, "2.0")])).toBe("fail")
    expect(checkOutcome(LIST, [found(GIT), found(TOFU, "1.5.0"), found(GH, "2.0")])).toBe("fail")
  })

  it("sums itself up in its last line", () => {
    const one = read({ tools: ["git"] })
    expect(summary(one, [found(allTools(one)[0]!)])).toEqual({
      level: "INFO",
      text: "git is installed.",
    })
    expect(summary(LIST, [found(GIT), found(TOFU, "1.8"), found(GH, "2.0")])).toEqual({
      level: "INFO",
      text: "All 3 tools are installed.",
    })
    expect(summary(LIST, [found(GIT), found(TOFU, "1.8"), missing(GH)])).toEqual({
      level: "WARN",
      text: "The required tools are installed. Optional tools to install or update: gh.",
    })
    expect(summary(LIST, [found(GIT), found(TOFU, "1.0"), missing(GH)])).toEqual({
      level: "ERROR",
      text: "Tools to install or update: tofu, gh (optional).",
    })
  })

  it("logs each tool's result, and each line a broken tool printed, at the level its problem has", () => {
    const checked: CheckedTool[] = [
      checkTool(GIT, "/g", undefined),
      checkTool(TOFU, "/shims/tofu", ran(MISE_SHIM_ERROR, 1)),
      checkTool(GH, undefined, undefined),
    ]
    expect(checkLog(LIST, checked)).toEqual([
      { level: "INFO", text: "git: found at /g" },
      {
        level: "ERROR",
        text: 'tofu at /shims/tofu doesn\'t run: "tofu --version" exited with code 1. It printed:',
      },
      { level: "ERROR", text: "  mise ERROR No version is set for shim: tofu" },
      { level: "ERROR", text: "  Set a global default version with one of the following:" },
      { level: "ERROR", text: "  mise use -g tofu@1.8.2" },
      { level: "WARN", text: "gh: not found on PATH. This tool is optional." },
      { level: "ERROR", text: "Tools to install or update: tofu, gh (optional)." },
    ])
  })

  it("says where a found tool is, at what version, against what constraint, and what is wrong with one that doesn't do", () => {
    const lines = (checked: CheckedTool) => checkLog(LIST, [checked]).slice(0, -1)
    expect(lines(checkTool(TOFU, "/bin/tofu", ran("1.8.2")))).toEqual([
      { level: "INFO", text: "tofu 1.8.2 (needs >= 1.6): found at /bin/tofu" },
    ])
    expect(lines(checkTool(TOFU, undefined, undefined))).toEqual([
      { level: "ERROR", text: "tofu: not found on PATH." },
    ])
    expect(lines(checkTool(TOFU, "/bin/tofu", ran("1.5.0")))).toEqual([
      {
        level: "ERROR",
        text: "tofu 1.5.0 at /bin/tofu doesn't meet the version requirement >= 1.6.",
      },
    ])
    expect(lines(checkTool(TOFU, "/bin/tofu", ran("OpenTofu")))).toEqual([
      {
        level: "ERROR",
        text: 'tofu at /bin/tofu: "tofu --version" printed no version number to check against >= 1.6.',
      },
      { level: "WARN", text: '"tofu --version" printed: OpenTofu' },
    ])
  })
})

describe("an anyOf list", () => {
  const LISTS = read({
    tools: [
      "git",
      {
        anyOf: ["gh", { name: "glab", version: ">= 1.40" }],
        description: "Opens the pull or merge request.",
      },
      { anyOf: ["tofu", "terraform"], optional: true },
    ],
  })
  const [L_GIT, L_GH, L_GLAB, L_TOFU, L_TERRAFORM] = allTools(LISTS) as [
    Tool,
    Tool,
    Tool,
    Tool,
    Tool,
  ]
  const results = (
    gh: string | undefined,
    glab: ProbeOutcome | undefined,
    tofu: string | undefined,
    terraform: string | undefined,
  ) =>
    [
      checkTool(L_GIT, "/g", undefined),
      checkTool(L_GH, gh, undefined),
      checkTool(L_GLAB, glab === undefined ? undefined : "/glab", glab),
      checkTool(L_TOFU, tofu, undefined),
      checkTool(L_TERRAFORM, terraform, undefined),
    ].map(({ result }) => result)

  it("is met by any one of its tools, and counts as one tool", () => {
    const glabMissing = results("/gh", undefined, undefined, "/tf")
    expect(checkOutcome(LISTS, glabMissing)).toBe("pass")
    expect(unmetRequirements(LISTS, glabMissing)).toEqual([])
    expect(summary(LISTS, glabMissing)).toEqual({
      level: "INFO",
      text: "All 3 tools are installed.",
    })
    expect(checkOutcome(LISTS, results(undefined, ran("glab 1.46.1"), "/tofu", undefined))).toBe(
      "pass",
    )
  })

  it("fails when it's required and none of its tools is found, and warns when it's optional", () => {
    const glabTooOld = results(undefined, ran("glab 1.30.0"), "/tofu", undefined)
    expect(checkOutcome(LISTS, glabTooOld)).toBe("fail")
    expect(unmetRequirements(LISTS, glabTooOld)).toEqual([LISTS.requirements[1]!])
    expect(summary(LISTS, glabTooOld)).toEqual({
      level: "ERROR",
      text: "Tools to install or update: gh or glab.",
    })
    const noTofu = results("/gh", undefined, undefined, undefined)
    expect(checkOutcome(LISTS, noTofu)).toBe("warn")
    expect(summary(LISTS, noTofu)).toEqual({
      level: "WARN",
      text: "The required tools are installed. Optional tools to install or update: tofu or terraform.",
    })
    expect(summary(LISTS, results(undefined, undefined, undefined, undefined))).toEqual({
      level: "ERROR",
      text: "Tools to install or update: gh or glab, tofu or terraform (optional).",
    })
  })

  it("logs a tool another of its list stands in for as information", () => {
    const checked = [
      checkTool(L_GIT, "/g", undefined),
      checkTool(L_GH, "/gh", undefined),
      checkTool(L_GLAB, "/glab", ran("glab: no version here")),
      checkTool(L_TOFU, undefined, undefined),
      checkTool(L_TERRAFORM, undefined, undefined),
    ]
    expect(checkLog(LISTS, checked)).toEqual([
      { level: "INFO", text: "git: found at /g" },
      { level: "INFO", text: "gh: found at /gh" },
      {
        level: "INFO",
        text: 'glab at /glab: "glab --version" printed no version number to check against >= 1.40. gh is installed instead.',
      },
      { level: "INFO", text: '"glab --version" printed: glab: no version here' },
      { level: "WARN", text: "tofu: not found on PATH. This tool is optional." },
      { level: "WARN", text: "terraform: not found on PATH. This tool is optional." },
      {
        level: "WARN",
        text: "The required tools are installed. Optional tools to install or update: tofu or terraform.",
      },
    ])
  })
})

describe("what a check gives its view", () => {
  it("is what it found of each tool, by name, with the path, version and error, and none of the tool's list entry", () => {
    const results = [
      checkTool(GIT, "/usr/bin/git", undefined).result,
      checkTool(TOFU, "/usr/bin/tofu", ran("OpenTofu v1.5.0")).result,
      checkTool(GH, undefined, undefined).result,
    ]
    const found = checkFindings(results)
    expect(found).toEqual({
      tools: {
        git: { status: "found", path: "/usr/bin/git" },
        tofu: { status: "wrongVersion", path: "/usr/bin/tofu", version: "1.5.0" },
        gh: { status: "missing" },
      },
    })
    const kubectl: Tool = { name: "kubectl", versionArgs: ["version"], optional: false }
    expect(
      checkFindings([
        checkTool(TOFU, "/usr/bin/tofu", ran("OpenTofu v1.8.2")).result,
        checkTool(TOFU, "/usr/bin/tofu", ran("no version here")).result,
        checkTool(kubectl, "/usr/bin/kubectl", ran("boom", 1)).result,
      ]).tools,
    ).toEqual({
      // The last result of a name is its: a list names each tool once.
      tofu: { status: "unknownVersion", path: "/usr/bin/tofu" },
      kubectl: {
        status: "broken",
        path: "/usr/bin/kubectl",
        error: '"kubectl version" exited with code 1. It printed:\nboom',
      },
    })
    // As the engine sends it, which the view decodes.
    const json = Schema.toCodecJson(CheckFindings)
    expect(Schema.decodeUnknownSync(json)(Schema.encodeSync(json)(found))).toEqual(found)
  })
})

describe("the outputs a check gives", () => {
  it("gives every output it declares, empty where it does not apply", () => {
    const outputs = checkOutputs([
      checkTool(GIT, "/usr/bin/git", undefined).result,
      checkTool(TOFU, "/bin/tofu", ran("OpenTofu v1.5.0")).result,
      checkTool(GH, undefined, undefined).result,
    ])
    expect(outputs).toEqual([
      ["git_path", "/usr/bin/git"],
      ["tofu_path", "/bin/tofu"],
      ["tofu_version", "1.5.0"],
      ["tofu_error", ""],
      ["gh_path", ""],
      ["gh_version", ""],
      ["gh_error", ""],
    ])
  })

  it("gives a broken tool's error, and no version for one it couldn't read", () => {
    expect(
      checkOutputs([
        checkTool(TOFU, "/bin/tofu", ran("OpenTofu")).result,
        checkTool(GH, "/gh", ran("", 2)).result,
      ]),
    ).toEqual([
      ["tofu_path", "/bin/tofu"],
      ["tofu_version", ""],
      ["tofu_error", ""],
      ["gh_path", "/gh"],
      ["gh_version", ""],
      ["gh_error", '"gh --version" exited with code 2 and printed nothing.'],
    ])
  })
})
