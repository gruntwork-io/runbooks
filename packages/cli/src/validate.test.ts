import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { CliError } from "effect/cli"
import * as blocks from "@runbooks/blocks"
import { blocksOf, isAlias, type Registry } from "@runbooks/blocks-core/registry"
import { FileReadError } from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { refusedName } from "./cli.ts"
import { MAX_ERRORS } from "@runbooks/core/document/configError"
import { EXIT, ValidateReport } from "./contract.ts"
import { MAX_WALKED_ENTRIES } from "./runbookPaths.ts"
import { runCliForTest, tempFolder } from "./test-utils/runCliForTest.ts"

let folder: ReturnType<typeof tempFolder>
beforeEach(() => {
  folder = tempFolder()
})
afterEach(() => folder.remove())

/** Writes `runbook.mdx` in `dir` (relative to the test's folder) and gives its absolute path. */
function runbook(dir: string, source: string): string {
  const at = path.join(folder.path, dir)
  mkdirSync(at, { recursive: true })
  writeFileSync(path.join(at, "runbook.mdx"), source)
  return path.join(at, "runbook.mdx")
}

const validate = (argv: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  runCliForTest(["validate", ...argv], { registry: TOY_REGISTRY, cwd: folder.path, env })

const decodeReport = (stdout: string) =>
  Schema.decodeUnknownSync(ValidateReport)(JSON.parse(stdout))

const GOOD = '# Deploy\n\n<Run id="deploy" command="make deploy" />\n'
/** Line 3: `args` is not a list of strings. */
const BAD_PROP = '# Deploy\n\n<Run id="deploy" args="--force" />\n'

describe("runbooks validate", () => {
  it("passes a valid runbook, and says so", async () => {
    runbook("good", GOOD)
    const run = await validate(["good"])
    expect(run.code).toBe(EXIT.success)
    expect(run.stdout).toContain("good/runbook.mdx: valid")
    expect(run.stderr).toBe("")
  })

  it("prints each configuration error at its line and column, and fails", async () => {
    runbook("bad", BAD_PROP)
    const run = await validate(["bad/runbook.mdx"])
    expect(run.code).toBe(EXIT.failure)
    expect(run.stdout).toMatch(/^bad\/runbook\.mdx:3:\d+: error badProp: .*`args`/m)
    expect(run.stdout).toMatch(/^ {4}received: text$/m)
    expect(run.stdout).not.toContain("--force")
  })

  it("lists a runbook's first 100 errors, and says in the report how many more there are", async () => {
    const many = Array.from({ length: MAX_ERRORS + 30 }, (_, i) => `<Run id="b${i}" args="x" />`)
    runbook("many", many.join("\n\n"))
    const text = await validate(["many"])
    expect(text.code).toBe(EXIT.failure)
    expect(text.stdout.match(/ error badProp: /g)).toHaveLength(MAX_ERRORS + 1)
    expect(text.stdout).toContain("And 30 more errors from here on, not listed one by one.")
    expect(text.stdout).toContain(`${MAX_ERRORS + 1} errors`)
    const json = await validate(["many", "--output", "json"])
    const [report] = decodeReport(json.stdout).runbooks
    expect(report?.errors).toHaveLength(MAX_ERRORS + 1)
    expect(report?.errors.at(-1)?.message).toBe(
      "And 30 more errors from here on, not listed one by one.",
    )
    expect(report?.errors.at(-1)?.location.span.start.line).toBe(1 + 2 * MAX_ERRORS)
  })

  it("prints no runbook text in a YAML error, as text or as JSON", async () => {
    const secret = "fake-secret-yaml-5b0a"
    runbook("front", `---\napi_key: ${secret}\napi_key: again\n---\n\n# Deploy\n`)
    const form = ["- name: token", "  sensitive: true", `  default: ${secret}`, "  default: again"]
    runbook("fence", ['<Form id="config">', "```yaml", ...form, "```", "</Form>", ""].join("\n"))
    const text = await validate(["front", "fence"])
    expect(text.code).toBe(EXIT.failure)
    expect(text.stdout).toMatch(
      /^front\/runbook\.mdx:3:1: error syntax: The front matter isn't valid YAML: a key appears twice in one map\.$/m,
    )
    expect(text.stdout).toMatch(
      /^fence\/runbook\.mdx:6:3: error badChildren: The YAML in <Form> isn't valid: a key appears twice in one map\.$/m,
    )
    const json = await validate(["front", "fence", "--output", "json"])
    expect(json.code).toBe(EXIT.failure)
    for (const run of [text, json]) {
      expect(run.stdout).not.toContain(secret)
      expect(run.stderr).not.toContain(secret)
    }
  })

  it("prints what was expected and what it likely meant", async () => {
    runbook("typo", '<Runn id="a" />\n\n<Run id="b" comand="make" />\n')
    const run = await validate(["typo"])
    expect(run.code).toBe(EXIT.failure)
    expect(run.stdout).toMatch(
      /^typo\/runbook\.mdx:1:1: error unknownBlock: [^\n]*\n {4}did you mean: <Run>$/m,
    )
    expect(run.stdout).toMatch(
      /^typo\/runbook\.mdx:3:\d+: warning unknownProp: [^\n]*\n {4}did you mean: command$/m,
    )
    expect(run.stdout).toContain("1 checked: 0 valid, 1 invalid.")
  })

  it("reports every runbook in json, errors with their codes and lines, and warnings apart", async () => {
    runbook("good", GOOD)
    runbook("bad", BAD_PROP)
    runbook("warned", '<Run id="deploy" command="make" colour="blue" />\n')
    const run = await validate(["good", "bad", "warned", "--output", "json"])
    expect(run.code).toBe(EXIT.failure)
    const report = decodeReport(run.stdout)
    expect(report.outcome).toBe("invalid")
    expect(report.failure).toBeUndefined()
    const byFolder = Object.fromEntries(
      report.runbooks.map((r) => [path.basename(path.dirname(r.path)), r]),
    )
    expect(byFolder.good?.errors).toEqual([])
    expect(byFolder.bad?.errors.map((e) => [e.code, e.location.span.start.line])).toEqual([
      ["badProp", 3],
    ])
    expect(byFolder.warned?.errors).toEqual([])
    expect(byFolder.warned?.warnings.map((w) => [w.code, w.location.prop])).toEqual([
      ["unknownProp", "colour"],
    ])
  })

  it("names a block the registry does not have, which refuses the runbook", async () => {
    runbook("unknown", '<Run id="a" command="x" />\n\n<Deploy id="b" />\n')
    const run = await validate(["unknown", "--output", "json"])
    expect(run.code).toBe(EXIT.failure)
    const [checked] = decodeReport(run.stdout).runbooks
    expect(checked?.errors.map((e) => [e.code, e.location.span.start.line])).toEqual([
      ["unknownBlock", 3],
    ])
  })

  it("refuses a runbook file over 256 KiB at its first line, naming its size and the cap, and checks the next", async () => {
    const cap = 256 * 1024
    runbook("big", `${GOOD}\n${"a".repeat(cap)}\n`)
    runbook("good", GOOD)
    const text = await validate(["big", "good"])
    expect(text.code).toBe(EXIT.failure)
    expect(text.stdout).toMatch(
      new RegExp(
        `^big/runbook\\.mdx:1:1: error tooLarge: The runbook is ${GOOD.length + cap + 2} bytes, over the ${cap} bytes \\(256 KiB\\)`,
        "m",
      ),
    )
    expect(text.stdout).toContain("good/runbook.mdx: valid")
    const json = decodeReport((await validate(["big", "good", "--output", "json"])).stdout)
    expect(json.failure).toBeUndefined()
    expect(json.runbooks.map((r) => r.errors.map((e) => e.code))).toEqual([["tooLarge"], []])
  })

  it("quotes a name and a type from a boilerplate.yml cut short, with each control or invisible character named", async () => {
    // A block whose form is the boilerplate.yml its `path` names, found by
    // its hook, as a test outside the block's folder may not name it.
    const registry: Registry = blocks
    const tag = Object.keys(registry).find((name) => {
      const entry = registry[name]!
      return (
        !isAlias(entry) &&
        blocksOf(registry, name).some((block) => block.ignoredSettings !== undefined)
      )
    })
    const at = path.join(folder.path, "echo")
    mkdirSync(path.join(at, "cfg"), { recursive: true })
    writeFileSync(path.join(at, "runbook.mdx"), `<${tag} id="cfg" path="cfg" />\n`)
    const long = "t".repeat(250_000)
    writeFileSync(
      path.join(at, "cfg", "boilerplate.yml"),
      [
        "variables:",
        String.raw`  - name: "a\x1b[2Jb\u202Ec"`,
        `    type: ${long}`,
        "    x-schema: { a: string }",
        "  - name: d",
        String.raw`    type: "Str\x1bing\u202E"`,
        "    x-schema-instance-label: Entry",
        "",
      ].join("\n"),
    )
    const run = await runCliForTest(["validate", "echo"], { registry, cwd: folder.path, env: {} })
    expect(run.code).toBe(EXIT.success)
    for (const character of ["\u001b", "\u202e"]) expect(run.stdout).not.toContain(character)
    expect(run.stdout).not.toContain("t".repeat(61))
    expect(run.stdout).toContain(
      `"a<U+001B>[2Jb<U+202E>c" has the type ${"t".repeat(60)}…: remove it.`,
    )
    expect(run.stdout).toContain('"d" has the type Str<U+001B>ing<U+202E>: remove it.')
    expect(run.stdout.length).toBeLessThan(2_000)
  })

  it("passes a runbook that only warns", async () => {
    runbook("warned", '<Run id="deploy" command="make" colour="blue" />\n')
    const run = await validate(["warned"])
    expect(run.code).toBe(EXIT.success)
    expect(run.stdout).toMatch(/warned\/runbook\.mdx:1:\d+: warning unknownProp: /)
  })

  it("takes every runbook under a folder ending in /..., but not under node_modules or a hidden folder", async () => {
    runbook("runbooks/a", GOOD)
    runbook("runbooks/b/c", GOOD)
    runbook("runbooks/node_modules/pkg", BAD_PROP)
    runbook("runbooks/.cache", BAD_PROP)
    const run = await validate(["runbooks/...", "--output", "json"])
    expect(run.code).toBe(EXIT.success)
    expect(
      decodeReport(run.stdout).runbooks.map((r) => path.relative(folder.path, r.path)),
    ).toEqual(["runbooks/a/runbook.mdx", "runbooks/b/c/runbook.mdx"])
  })

  it("validates a runbook named twice once", async () => {
    runbook("good", GOOD)
    const run = await validate(["good", "good/runbook.mdx", "./...", "--output", "json"])
    expect(decodeReport(run.stdout).runbooks).toHaveLength(1)
  })

  it("fails a path that names nothing, writing the failure in the report and on stderr", async () => {
    runbook("good", GOOD)
    const run = await validate(["good", "missing", "--output", "json"])
    expect(run.code).toBe(EXIT.failure)
    const report = decodeReport(run.stdout)
    expect(report.failure).toEqual({ _tag: "PathNotFound", path: "missing" })
    expect(report.outcome).toBe("invalid")
    expect(run.stderr).toContain("missing")
  })

  it("fails a folder with no runbook in it", async () => {
    mkdirSync(path.join(folder.path, "empty"))
    const folderRun = await validate(["empty", "--output", "json"])
    expect(decodeReport(folderRun.stdout).failure).toEqual({
      _tag: "PathNotFound",
      path: path.join(folder.path, "empty", "runbook.mdx"),
    })
    const treeRun = await validate(["empty/...", "--output", "json"])
    expect(treeRun.code).toBe(EXIT.failure)
    expect(decodeReport(treeRun.stdout).failure).toEqual({
      _tag: "NoRunbooks",
      patterns: ["empty/..."],
    })
  })

  it("stops at a folder that holds more entries than it looks through", async () => {
    runbook("big/a", GOOD)
    const big = path.join(folder.path, "big")
    const many = Array.from({ length: MAX_WALKED_ENTRIES + 1 }, (_, i) => ({
      name: `file-${i}`,
      isFile: true,
      isDirectory: false,
    }))
    const fileSystem = Layer.effect(
      FileSystem,
      Effect.gen(function* () {
        const real = yield* FileSystem
        return {
          ...real,
          readdirWithTypes: (dir: string) =>
            dir === big ? Effect.succeed(many) : real.readdirWithTypes(dir),
        }
      }),
    ).pipe(Layer.provide(NodeFileSystemLive))
    const run = await runCliForTest(["validate", "big/...", "--output", "json"], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
      fileSystem,
    })
    expect(run.code).toBe(EXIT.failure)
    expect(decodeReport(run.stdout).failure).toEqual({
      _tag: "TooManyFiles",
      path: "big/...",
      limit: MAX_WALKED_ENTRIES,
    })
  })

  it("fails a runbook it cannot read, keeping those it checked before", async () => {
    const good = runbook("a", GOOD)
    const locked = runbook("b", GOOD)
    const fileSystem = Layer.effect(
      FileSystem,
      Effect.gen(function* () {
        const real = yield* FileSystem
        return {
          ...real,
          readFileUpTo: (file: string, maxBytes: number) =>
            file === locked
              ? Effect.fail(
                  new FileReadError({ path: file, cause: new Error("permission denied") }),
                )
              : real.readFileUpTo(file, maxBytes),
        }
      }),
    ).pipe(Layer.provide(NodeFileSystemLive))
    const run = await runCliForTest(["validate", "a", "b", "--output", "json"], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
      fileSystem,
    })
    expect(run.code).toBe(EXIT.failure)
    const report = decodeReport(run.stdout)
    expect(report.runbooks.map((r) => r.path)).toEqual([good])
    expect(report.failure).toEqual({
      _tag: "Unreadable",
      path: locked,
      message: "permission denied",
    })
  })

  it("reads RUNBOOKS_OUTPUT, and a flag wins over it", async () => {
    runbook("good", GOOD)
    const json = await validate(["good"], { RUNBOOKS_OUTPUT: "json" })
    expect(decodeReport(json.stdout).outcome).toBe("valid")
    const text = await validate(["good", "--output", "text"], { RUNBOOKS_OUTPUT: "json" })
    expect(text.stdout).toContain("good/runbook.mdx: valid")
  })

  it("writes text when RUNBOOKS_OUTPUT is junit, which is for runbooks test, as CI sets it for both", async () => {
    runbook("good", GOOD)
    const run = await validate(["good"], { RUNBOOKS_OUTPUT: "junit" })
    expect(run.code).toBe(EXIT.success)
    expect(run.stdout).toContain("good/runbook.mdx: valid")
  })

  it("still refuses a RUNBOOKS_OUTPUT no command writes", async () => {
    runbook("good", GOOD)
    const run = await validate(["good"], { RUNBOOKS_OUTPUT: "xml" })
    expect(run.code).toBe(EXIT.failure)
    expect(run.stdout).toBe("")
  })
})

describe("the runbooks command line", () => {
  it("refuses an --output it does not know, with nothing on stdout", async () => {
    const run = await validate(["good", "--output", "junit"])
    expect(run.code).toBe(EXIT.failure)
    expect(run.stdout).toBe("")
    expect(run.stderr).toContain("--output")
  })

  it("still writes the json report when it refuses another flag", async () => {
    const run = await runCliForTest(["test", "./x", "--max-parallel", "0", "--output", "json"], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
    })
    expect(run.code).toBe(EXIT.failure)
    const report: unknown = JSON.parse(run.stdout)
    expect(report).toMatchObject({
      version: 1,
      outcome: "failed",
      failure: { _tag: "BadFlag", flag: "--max-parallel" },
    })
  })

  it("refuses --wizard, which would read the keyboard, as a flag it does not have", async () => {
    const asked = (argv: ReadonlyArray<string>) =>
      runCliForTest(argv, { registry: TOY_REGISTRY, cwd: folder.path })
    const bare = await asked(["--wizard"])
    expect(bare.code).toBe(EXIT.failure)
    expect(bare.stderr).toContain("--wizard")
    const json = await asked(["test", "./x", "--wizard", "--output", "json"])
    expect(json.code).toBe(EXIT.failure)
    expect(JSON.parse(json.stdout)).toMatchObject({
      outcome: "failed",
      failure: { _tag: "BadFlag", message: "Unrecognized flag: --wizard in command runbooks test" },
    })
    const help = await asked(["--help"])
    expect(help.code).toBe(EXIT.success)
    expect(help.stdout).toContain("--version")
    expect(help.stdout).not.toContain("--wizard")
  })

  it("writes a refused command line's json report from what the parser read: the command, and the flag as written", async () => {
    const asked = (argv: ReadonlyArray<string>) =>
      runCliForTest(argv, { registry: TOY_REGISTRY, cwd: folder.path })
    const failure = async (argv: ReadonlyArray<string>) => {
      const run = await asked(argv)
      expect(run.code).toBe(EXIT.failure)
      return (JSON.parse(run.stdout) as { readonly failure: unknown }).failure
    }
    const json = ["--output", "json"]
    expect(
      await failure(["--log-level", "debug", "test", "./x", "--max-parallel", "0", ...json]),
    ).toMatchObject({ _tag: "BadFlag", flag: "--max-parallel" })
    expect(await failure(["test", "./x", "--wizard", ...json])).toMatchObject({
      _tag: "BadFlag",
      flag: "--wizard",
    })
    expect(await failure(["validate", "./x", "-q", ...json])).toMatchObject({
      _tag: "BadFlag",
      flag: "-q",
    })
    expect(await failure(["test", ...json])).toMatchObject({ _tag: "BadFlag", flag: "<paths>" })
    // After `--`, `--output json` are paths: the output is text, so stdout has no report.
    const operands = await asked(["test", "./x", "--max-parallel", "0", "--", ...json])
    expect([operands.code, operands.stdout]).toEqual([EXIT.failure, ""])
  })

  it.each([
    [["test", "./x"], "RUNBOOKS_OUTPUT", "xml", '"text" | "junit" | "json"'],
    [["validate", "./x"], "RUNBOOKS_OUTPUT", "xml", '"text" | "junit" | "json"'],
    [["test", "./x"], "RUNBOOKS_MAX_PARALLEL", "abc", "number"],
    [["test", "./x"], "RUNBOOKS_VERBOSE", "maybe", '"true"'],
    [["mcp"], "RUNBOOKS_APP", "perhaps", '"true"'],
  ])(
    "names the variable and the value it refuses, not a flag, for %j with %s=%s",
    async (argv, variable, value, allowed) => {
      const run = await runCliForTest(argv, {
        registry: TOY_REGISTRY,
        cwd: folder.path,
        env: { [variable]: value },
      })
      expect(run.code).toBe(EXIT.failure)
      const error = run.stderr.split("\n").find((line) => line.includes("Invalid value"))
      expect(error).toContain(variable)
      expect(error).toContain(`"${value}"`)
      expect(error).toContain(allowed)
      expect(run.stderr).not.toContain('"config"')
      expect(run.stderr).not.toContain("Invalid value for flag")
      expect(run.stderr).not.toContain("SchemaError")
    },
  )

  it("names RUNBOOKS_MAX_PARALLEL and --max-parallel when the variable is below 1", async () => {
    const run = await runCliForTest(["test", "./x"], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
      env: { RUNBOOKS_MAX_PARALLEL: "0" },
    })
    expect(run.code).toBe(EXIT.failure)
    expect(run.stderr).toContain("RUNBOOKS_MAX_PARALLEL")
    expect(run.stderr).toContain("--max-parallel")
    expect(run.stderr).not.toContain("SchemaError")
  })

  it("names the variable, with its value marked, in the json report of a command line it refuses", async () => {
    const run = await runCliForTest(["test", "./x", "--output", "json"], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
      env: { RUNBOOKS_MAX_PARALLEL: "a\u202Eb" },
    })
    expect(run.code).toBe(EXIT.failure)
    const { failure } = JSON.parse(run.stdout) as { readonly failure: { readonly message: string } }
    expect(failure).toMatchObject({ _tag: "BadFlag", flag: "RUNBOOKS_MAX_PARALLEL" })
    expect(failure.message).toContain('"a[U+202E]b"')
    expect(run.stderr).not.toMatch(/\u202E/u)
  })

  it("names the flag, not the variable, when the flag was given the refused value", async () => {
    // The variable holds a good value, which the flag overrides.
    for (const [argv, refused] of [
      [["test", "./x", "--output", "xml"], "xml"],
      [["test", "./x", "--output", "config"], "config"],
      [["test", "./x", "--output=xml"], "xml"],
    ] as const) {
      const run = await runCliForTest(argv, {
        registry: TOY_REGISTRY,
        cwd: folder.path,
        env: { RUNBOOKS_OUTPUT: "json" },
      })
      const error = run.stderr.split("\n").find((line) => line.includes("Invalid value"))
      expect({ argv, code: run.code, error }).toEqual({
        argv,
        code: EXIT.failure,
        error: expect.stringContaining(`--output: "${refused}"`),
      })
    }
  })

  it("names the flag or argument of each kind of parse error as a command line writes it", () => {
    const invalid = (kind: "flag" | "argument") =>
      new CliError.InvalidValue({ option: "max-parallel", value: "0", expected: "1", kind })
    expect(
      [
        new CliError.UnrecognizedOption({ option: "-q", suggestions: [] }),
        new CliError.MissingOption({ option: "token" }),
        new CliError.DuplicateOption({ option: "out", parentCommand: "a", childCommand: "b" }),
        invalid("flag"),
        invalid("argument"),
        new CliError.MissingArgument({ argument: "paths" }),
        new CliError.UnexpectedArgument({ arguments: ["a", "b"] }),
        new CliError.UnknownSubcommand({ subcommand: "tset", suggestions: [] }),
        new CliError.ValidationError({ message: "no" }),
        new CliError.UserError({ cause: "no" }),
      ].map(refusedName),
    ).toEqual([
      "-q",
      "--token",
      "--out",
      "--max-parallel",
      "<max-parallel>",
      "<paths>",
      "a b",
      "tset",
      "",
      "",
    ])
  })

  // What a terminal prints must hold nothing it acts on or a reader can't see.
  it("prints each hidden character in a runbook's words, or in the path to it, as its code point", async () => {
    runbook("syntax", '<Run id="a" a\u202Eb="1" />')
    runbook("env", '<Run id="a" env={{ "A\u202E": "x" }} />')
    runbook("ev\u202Eil", GOOD)
    const run = await validate(["syntax", "env", "ev\u202Eil"])
    expect(run.stdout).toContain("Unexpected character `[U+202E]`")
    expect(run.stdout).toContain("(at A<U+202E>)")
    expect(run.stdout).toContain("ev[U+202E]il/runbook.mdx: valid")
    const refused = await validate(["no\u202Ewhere"])
    expect(refused.stderr).toContain("no[U+202E]where")
    for (const output of [run.stdout, run.stderr, refused.stderr])
      expect(output).not.toMatch(/\u202E/u)
  })

  it("keeps the hidden characters out of the JSON report too, where a message quotes the runbook's words", async () => {
    runbook("syntax", '<Run id="a" a\u202Eb="1" />')
    const run = await validate(["syntax", "--output", "json"])
    expect(run.stdout).not.toMatch(/\u202E/u)
    expect(run.stdout).toContain("[U+202E]")
  })

  it("prints help a person asks for on stdout", async () => {
    const run = await runCliForTest(["validate", "--help"], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
    })
    expect(run.code).toBe(EXIT.success)
    expect(run.stdout).toContain("--output")
  })

  // Before the fix, the refusal said open "lands with phase 3".
  it("fails open, which is not built yet, saying how to open a runbook instead", async () => {
    for (const argv of [["open"], ["open", "./runbook"], ["./runbook"]]) {
      const run = await runCliForTest(argv, { registry: TOY_REGISTRY, cwd: folder.path })
      expect({ argv, code: run.code, stderr: run.stderr.trim() }).toEqual({
        argv,
        code: EXIT.failure,
        stderr:
          "runbooks open is not built yet: start the Runbooks app with the runbook's path on its command line.",
      })
    }
  })
})
