import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { EXIT, TestReport, ValidateReport } from "./contract.ts"
import { runCliForTest, tempFolder } from "./test-utils/runCliForTest.ts"

const WORDS =
  "This isn't a runbook. A runbook is a .mdx or .md file, or a folder that has a runbook.mdx."

const GOOD = '# Deploy\n\n<Run id="deploy" command="make deploy" />\n'
const GOOD_TEST = "version: 1\ntests:\n  - name: opens\n    steps: []\n"

let folder: ReturnType<typeof tempFolder>
beforeEach(() => {
  folder = tempFolder()
  write("notes.txt", "Some notes.\n")
  write("good/runbook.mdx", GOOD)
  write("good/runbook_test.yml", GOOD_TEST)
  write("upper/RUNBOOK.MDX", GOOD)
  write("upper/runbook_test.yml", GOOD_TEST)
})
afterEach(() => folder.remove())

const at = (file: string) => path.join(folder.path, file)

const write = (file: string, text: string) => {
  mkdirSync(path.dirname(at(file)), { recursive: true })
  writeFileSync(at(file), text)
}

const run = async (...argv: ReadonlyArray<string>) => {
  const opened: string[] = []
  const madeFolders: string[] = []
  const fileSystem = Layer.effect(
    FileSystem,
    Effect.map(FileSystem, (fs) =>
      FileSystem.of({
        ...fs,
        readFileUpTo: (file, maxBytes) =>
          Effect.suspend(() => {
            opened.push(path.relative(folder.path, file))
            return fs.readFileUpTo(file, maxBytes)
          }),
        mkdtemp: (prefix) =>
          Effect.suspend(() => {
            madeFolders.push(prefix)
            return fs.mkdtemp(prefix)
          }),
      }),
    ),
  ).pipe(Layer.provide(NodeFileSystemLive))
  const ended = await runCliForTest(argv, {
    registry: TOY_REGISTRY,
    cwd: folder.path,
    fileSystem,
  })
  return { ...ended, opened, madeFolders }
}

const validateReport = (stdout: string) =>
  Schema.decodeUnknownSync(ValidateReport)(JSON.parse(stdout))

const testReport = (stdout: string) => Schema.decodeUnknownSync(TestReport)(JSON.parse(stdout))

describe("runbooks validate, given a file that isn't a runbook", () => {
  it("reports it as invalid, saying why", async () => {
    const { code, stdout, stderr } = await run("validate", "notes.txt")
    expect(stdout.split("\n")).toEqual([
      `notes.txt:1:1: error notARunbook: ${WORDS}`,
      "1 checked: 0 valid, 1 invalid. 1 error, 0 warnings.",
    ])
    expect(stderr).toBe("")
    expect(code).toBe(EXIT.failure)
  })

  it("still checks the files given with it", async () => {
    const { code, stdout } = await run("validate", "notes.txt", "good")
    expect(stdout.split("\n")).toEqual([
      `notes.txt:1:1: error notARunbook: ${WORDS}`,
      "good/runbook.mdx: valid",
      "2 checked: 1 valid, 1 invalid. 1 error, 0 warnings.",
    ])
    expect(code).toBe(EXIT.failure)
  })

  it("gives it an entry of its own in the JSON report", async () => {
    const { code, stdout } = await run("validate", "notes.txt", "good", "--output", "json")
    const report = validateReport(stdout)
    expect(report.outcome).toBe("invalid")
    expect(report.failure).toBeUndefined()
    expect(report.runbooks).toMatchObject([
      {
        path: at("notes.txt"),
        errorCount: 1,
        errors: [{ code: "notARunbook", message: WORDS, location: { file: at("notes.txt") } }],
      },
      { path: at("good/runbook.mdx"), errorCount: 0, errors: [] },
    ])
    expect(code).toBe(EXIT.failure)
  })

  it("takes an upper-case RUNBOOK.MDX", async () => {
    const { code, stdout } = await run("validate", "upper/RUNBOOK.MDX")
    expect(stdout).toContain("upper/RUNBOOK.MDX: valid")
    expect(code).toBe(EXIT.success)
  })
})

describe("runbooks test, given a file that isn't a runbook", () => {
  it.each([
    { given: ["notes.txt"], refused: "notes.txt" },
    { given: ["good/notes.txt"], refused: "good/notes.txt" },
    { given: ["good/runbook_test.yml"], refused: "good/runbook_test.yml" },
    { given: ["good", "notes.txt"], refused: "notes.txt" },
    { given: ["notes.txt", "good"], refused: "notes.txt" },
  ])("refuses $given, and opens nothing", async ({ given, refused }) => {
    write("good/notes.txt", "Some notes.\n")
    const { code, stdout, stderr, opened, madeFolders } = await run(
      "test",
      ...given,
      "--output",
      "json",
    )
    const report = testReport(stdout)
    expect(report.failure).toEqual({ _tag: "NotARunbook", path: at(refused) })
    expect(report.outcome).toBe("failed")
    expect(report.runbooks).toEqual([])
    expect(stderr).toBe(`${refused}: ${WORDS}`)
    expect(code).toBe(EXIT.failure)
    expect(opened).toEqual([])
    expect(madeFolders).toEqual([])
  })

  it("takes an upper-case RUNBOOK.MDX, and opens it", async () => {
    const { code, stdout, opened, madeFolders } = await run("test", "upper/RUNBOOK.MDX")
    expect(stdout).toContain("✓ opens")
    expect(code).toBe(EXIT.success)
    expect(opened).toContain("upper/RUNBOOK.MDX")
    expect(madeFolders).not.toEqual([])
  })
})

describe("runbooks mcp, given a file that isn't a runbook", () => {
  it.each([
    { given: ["notes.txt"], refused: "notes.txt" },
    { given: ["good/runbook_test.yml"], refused: "good/runbook_test.yml" },
    { given: ["good", "notes.txt"], refused: "notes.txt" },
  ])("refuses $given, and opens and serves nothing", async ({ given, refused }) => {
    const { code, stdout, stderr, opened, madeFolders } = await run("mcp", ...given)
    expect(stderr).toBe(`${refused}: ${WORDS}`)
    expect(stdout).toBe("")
    expect(code).toBe(EXIT.failure)
    expect(opened).toEqual([])
    expect(madeFolders).toEqual([])
  })

  it("takes an upper-case RUNBOOK.MDX, and serves it", async () => {
    const { code, stderr, opened, madeFolders } = await run("mcp", "upper/RUNBOOK.MDX")
    expect(stderr).toContain("Opened and trusted, as you: upper/RUNBOOK.MDX")
    expect(stderr).toContain("Serving the Runbooks MCP tools on stdio.")
    expect(code).toBe(EXIT.success)
    expect(opened).toContain("upper/RUNBOOK.MDX")
    expect(madeFolders).not.toEqual([])
  })
})
