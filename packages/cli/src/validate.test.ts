import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Deferred, Effect, Layer, Schema } from "effect"
import { CliError } from "effect/cli"
import * as blocks from "@runbooks/blocks"
import { defineForm, RunbookPath } from "@runbooks/blocks-core/contract"
import { blocksOf, isAlias, type Registry } from "@runbooks/blocks-core/registry"
import { FileReadError, FileWriteError } from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { TOY_REGISTRY, toyFormSpec } from "@runbooks/core/test-utils/toyRegistry"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { refusedName } from "./cli.ts"
import { describeFailure } from "./cliFailure.ts"
import { MAX_ERRORS } from "@runbooks/core/document/configError"
import { EXIT, TestReport, ValidateReport } from "./contract.ts"
import { MAX_WALKED_ENTRIES } from "./runbookPaths.ts"
import { runCliForTest, tempFolder } from "./test-utils/runCliForTest.ts"

let folder: ReturnType<typeof tempFolder>
beforeEach(() => {
  folder = tempFolder()
})
afterEach(() => folder.remove())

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

const FILE_FORMS: Registry = {
  ...TOY_REGISTRY,
  FileForm: defineForm({
    name: "FileForm",
    since: "0.1.0",
    class: "form",
    props: Schema.Struct({
      path: Schema.optionalKey(RunbookPath),
      yaml: Schema.optionalKey(Schema.Unknown),
    }),
    children: { kind: "yaml", prop: "yaml" },
    references: {},
    runbookFiles: (p) => (p.path === undefined ? [] : [p.path]),
    outputs: () => ({}),
    fields: () => Effect.succeed(toyFormSpec([])),
  }),
}

const GOOD = '# Deploy\n\n<Run id="deploy" command="make deploy" />\n'
const BAD_PROP = '# Deploy\n\n<Run id="deploy" args="--force" />\n'

describe("runbooks validate", () => {
  it("passes a valid runbook, and says so", async () => {
    runbook("good", GOOD)
    const run = await validate(["good"])
    expect(run.code).toBe(EXIT.success)
    expect(run.stdout).toContain("good/runbook.mdx: valid")
    expect(run.stderr).toBe("")
  })

  it("says nothing of a link to a place the runbook doesn't have", async () => {
    runbook("links", `${GOOD}\nSee the [plan](#no-such-heading).\n`)
    const run = await validate(["links"])
    expect(run.code).toBe(EXIT.success)
    expect(run.stdout).not.toContain("no-such-heading")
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
    expect(text.stdout.match(/ error badProp: /g)).toHaveLength(2)
    expect(text.stdout).toMatch(new RegExp(`\\(×${MAX_ERRORS}, lines 1, 3, 5, `))
    expect(text.stdout).toContain("And 30 more errors from here on, not listed one by one.")
    // The count is every error the runbook holds, the 30 the last line stands for among them, as runbooks test counts.
    expect(text.stdout).toContain(`1 invalid. ${MAX_ERRORS + 30} errors, 0 warnings.`)
    const json = await validate(["many", "--output", "json"])
    const [report] = decodeReport(json.stdout).runbooks
    expect(report?.errors).toHaveLength(MAX_ERRORS + 1)
    expect(report?.errors.at(-1)?.message).toBe(
      "And 30 more errors from here on, not listed one by one.",
    )
    expect(report?.errors.at(-1)?.location.span.start.line).toBe(1 + 2 * MAX_ERRORS)
  })

  it("prints its report, as text and as JSON, for a runbook with more errors than it lists both from the parser and from opening it", async () => {
    const parsed = Array.from({ length: MAX_ERRORS + 30 }, (_, i) => `<Run id="p${i}" args="x" />`)
    const opened = Array.from(
      { length: MAX_ERRORS + 40 },
      (_, i) =>
        `<Run id="o${i}" command="x" inputsId="config" env={{ X: "{{ .inputs.region.k }}" }} />`,
    )
    const form = '<Form id="config">\n```yaml\n- name: region\n  type: string\n```\n</Form>'
    runbook("both", [form, ...parsed, ...opened].join("\n\n"))
    const text = await validate(["both"])
    expect(text.code).toBe(EXIT.failure)
    expect(text.stdout).toContain(`1 invalid. ${2 * MAX_ERRORS + 70} errors, 0 warnings.`)
    const json = await validate(["both", "--output", "json"])
    expect(json.code).toBe(EXIT.failure)
    const [report] = decodeReport(json.stdout).runbooks
    expect(report?.errors).toHaveLength(MAX_ERRORS + 2)
    expect(report?.errors.flatMap(({ rest }) => rest ?? [])).toEqual([30, MAX_ERRORS + 40])
  })

  it("prints one line for the errors that say the same thing, at the first, with how many and every line", async () => {
    runbook(
      "same",
      ['<Run id="a" args="x" />', '<Run id="b" args="y" />', '<Run id="c" command="make" />'].join(
        "\n\n",
      ),
    )
    const run = await validate(["same"])
    const lines = run.stdout.split("\n").filter((line) => line.includes(" error badProp: "))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(
      /^same\/runbook\.mdx:1:\d+: error badProp: .*`args`.*\(×2, lines 1, 3\)$/,
    )
    expect(run.stdout).toContain("1 invalid. 2 errors, 0 warnings.")
  })

  it("prints each of those errors on its own in json, as before", async () => {
    runbook("same", ['<Run id="a" args="x" />', '<Run id="b" args="y" />'].join("\n\n"))
    const [report] = decodeReport((await validate(["same", "--output", "json"])).stdout).runbooks
    expect(report?.errors.map((error) => error.location.span.start.line)).toEqual([1, 3])
    expect(new Set(report?.errors.map((error) => error.message)).size).toBe(1)
  })

  it("prints a warning several blocks share once, with its lines, and a different one apart", async () => {
    runbook(
      "warned",
      [
        '<Run id="a" command="x" colour="blue" />',
        '<Run id="b" command="x" colour="blue" />',
        '<Run id="c" command="x" size="big" />',
      ].join("\n\n"),
    )
    const run = await validate(["warned"])
    const lines = run.stdout.split("\n").filter((line) => line.includes(" warning unknownProp: "))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/`colour`.*\(×2, lines 1, 3\)$/)
    expect(lines[1]).toMatch(/`size`[^×]*$/)
    expect(run.stdout).toContain("0 errors, 3 warnings.")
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

  it("names each name of more than 100 characters, which refuses the runbook", async () => {
    const long = "n".repeat(101)
    runbook(
      "long",
      [
        `<Run id="${long}" command="x" />`,
        `<Run id="b" command="x" outputs={["${long}"]} />`,
        `<FileForm id="inline">\n\`\`\`yaml\nvariables:\n  - name: ${long}\n\`\`\`\n</FileForm>`,
        '<FileForm id="file" path="vars.yml" />',
      ].join("\n\n"),
    )
    writeFileSync(path.join(folder.path, "long", "vars.yml"), `variables:\n  - name: ${long}\n`)
    const run = await runCliForTest(["validate", "long", "--output", "json"], {
      registry: FILE_FORMS,
      cwd: folder.path,
      env: {},
    })
    expect(run.code).toBe(EXIT.failure)
    const [checked] = decodeReport(run.stdout).runbooks
    expect(
      checked?.errors.map((e) => [
        e.code,
        path.basename(e.location.file),
        e.location.span.start.line,
      ]),
    ).toEqual([
      ["nameTooLong", "runbook.mdx", 1],
      ["nameTooLong", "runbook.mdx", 3],
      ["nameTooLong", "runbook.mdx", 8],
      ["nameTooLong", "vars.yml", 2],
    ])
    for (const error of checked?.errors ?? [])
      expect(error.message).toContain(`"${"n".repeat(60)}…"`)
  })

  it("counts once a long field name in a file that several blocks name", async () => {
    runbook(
      "shared",
      ["a", "b", "c"].map((id) => `<FileForm id="${id}" path="vars.yml" />`).join("\n\n"),
    )
    writeFileSync(
      path.join(folder.path, "shared", "vars.yml"),
      `variables:\n  - name: ${"n".repeat(101)}\n`,
    )
    const run = (output: ReadonlyArray<string>) =>
      runCliForTest(["validate", "shared", ...output], {
        registry: FILE_FORMS,
        cwd: folder.path,
        env: {},
      })
    const text = await run([])
    expect(text.stdout).toContain("1 checked: 0 valid, 1 invalid. 1 error, 0 warnings.")
    expect(text.stdout).not.toContain("×")
    const [checked] = decodeReport((await run(["--output", "json"])).stdout).runbooks
    expect(checked?.errors.map((e) => e.code)).toEqual(["nameTooLong"])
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

  it("quotes a name and a type from a boilerplate.yml cut short, with each control or invisible character named, in the error a type Boilerplate refuses is", async () => {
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
    expect(run.code).toBe(EXIT.failure)
    for (const character of ["\u001b", "\u202e"]) expect(run.stdout).not.toContain(character)
    expect(run.stdout).not.toContain("t".repeat(61))
    expect(run.stdout).toMatch(
      new RegExp(
        `boilerplate\\.yml:3:\\d+: error badProp: .*field "a<U\\+001B>\\[2Jb<U\\+202E>c" .*not \`${"t".repeat(60)}…\`\\.`,
      ),
    )
    expect(run.stdout).toMatch(
      /boilerplate\.yml:6:\d+: error badProp: .*field "d" .*not `Str<U\+001B>ing<U\+202E>`\./,
    )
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

  it("says there is nothing at a path below a file", async () => {
    writeFileSync(path.join(folder.path, "a-file"), "")
    const run = await validate(["a-file/runbook.mdx", "--output", "json"])
    expect(run.code).toBe(EXIT.failure)
    expect(decodeReport(run.stdout).failure).toEqual({
      _tag: "PathNotFound",
      path: "a-file/runbook.mdx",
    })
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

  it.each(["text", "json"])(
    "warns of each folder/... that holds no runbook beside one that does, leaving the %s report as it is",
    async (output) => {
      runbook("good", GOOD)
      for (const name of ["empty", "bare"]) mkdirSync(path.join(folder.path, name))
      const alone = await validate(["good/...", "--output", output])
      expect(alone.stderr).toBe("")
      const run = await validate(["empty/...", "good/...", "bare/...", "--output", output])
      expect(run.stderr.split("\n")).toEqual([
        "warning: No runbook found in empty/....",
        "warning: No runbook found in bare/....",
      ])
      expect(run.stdout).toBe(alone.stdout)
      expect(run.code).toBe(EXIT.success)
    },
  )

  it("fails with no warning when every folder/... holds no runbook", async () => {
    for (const name of ["empty", "bare"]) mkdirSync(path.join(folder.path, name))
    const run = await validate(["empty/...", "bare/...", "--output", "json"])
    expect(run.code).toBe(EXIT.failure)
    expect(run.stderr).toBe("No runbook found in empty/..., bare/....")
    expect(decodeReport(run.stdout).failure).toEqual({
      _tag: "NoRunbooks",
      patterns: ["empty/...", "bare/..."],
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

describe("a temporary folder that can't be made", () => {
  const REASON = "ENOTDIR: not a directory, mkdtemp '/cfg/tmp-is-a-file/runbooks-open-x1Y2z3'"
  const SAID = `A temporary folder to open the runbooks in could not be made: ${REASON}. Set TMPDIR (TEMP on Windows) to a folder you can write to.`

  const noTempFolder = (reason: string) => {
    const tries = { count: 0 }
    const layer = Layer.effect(
      FileSystem,
      Effect.gen(function* () {
        const fs = yield* FileSystem
        return FileSystem.of({
          ...fs,
          mkdtemp: (prefix) =>
            Effect.suspend(() => {
              tries.count++
              return Effect.fail(new FileWriteError({ path: prefix, cause: new Error(reason) }))
            }),
        })
      }),
    ).pipe(Layer.provide(NodeFileSystemLive))
    return { tries, layer }
  }

  const ran = (
    command: "validate" | "test",
    paths: ReadonlyArray<string>,
    fileSystem: Layer.Layer<FileSystem>,
    output: "json" | "text" = "json",
  ) =>
    runCliForTest([command, ...paths, "--output", output], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
      fileSystem,
    })

  const reportOf = (command: "validate" | "test", stdout: string) =>
    command === "validate"
      ? Schema.decodeUnknownSync(ValidateReport)(JSON.parse(stdout))
      : Schema.decodeUnknownSync(TestReport)(JSON.parse(stdout))

  it.each(["validate", "test"] as const)(
    "fails runbooks %s with NoTempFolder, the OS's reason and what to set, exit 1 and no stack",
    async (command) => {
      runbook("good", GOOD)
      writeFileSync(
        path.join(folder.path, "good", "runbook_test.yml"),
        "version: 1\ntests:\n  - name: opens\n    steps: []\n",
      )
      const run = await ran(command, ["good"], noTempFolder(REASON).layer)
      expect(run.code).toBe(EXIT.failure)
      expect(run.stderr.split("\n")).toContain(SAID)
      expect(run.stderr).not.toMatch(/^\s+at /m)
      const report = reportOf(command, run.stdout)
      expect(report.failure).toEqual({ _tag: "NoTempFolder", message: REASON })
      expect(report.runbooks).toEqual([])
      expect(report.outcome).toBe(command === "validate" ? "invalid" : "failed")
    },
  )

  it("says so in text too, with nothing on stdout, under runbooks validate", async () => {
    runbook("good", GOOD)
    const run = await ran("validate", ["good"], noTempFolder(REASON).layer, "text")
    expect(run.code).toBe(EXIT.failure)
    expect(run.stdout).toBe("")
    expect(run.stderr).toBe(SAID)
  })

  it("marks a character a reader doesn't see in the OS's reason, as TMPDIR may hold one", async () => {
    runbook("good", GOOD)
    const override = String.fromCodePoint(0x202e)
    const hidden = `ENOTDIR: not a directory, mkdtemp '/cfg/a${override}b/runbooks-open-x1Y2z3'`
    const run = await ran("validate", ["good"], noTempFolder(hidden).layer, "text")
    expect(run.stderr).toContain("/cfg/a[U+202E]b/runbooks-open-x1Y2z3")
    expect(run.stderr).not.toContain(override)
  })

  it.each(["validate", "test"] as const)(
    "still says first, under runbooks %s, that a path names nothing or no runbook is under it, and tries no folder",
    async (command) => {
      mkdirSync(path.join(folder.path, "empty"))
      const { tries, layer } = noTempFolder(REASON)
      const missing = await ran(command, ["nope"], layer)
      expect(missing.code).toBe(EXIT.failure)
      expect(reportOf(command, missing.stdout).failure).toMatchObject({ _tag: "PathNotFound" })
      const none = await ran(command, ["empty/..."], layer)
      expect(none.code).toBe(EXIT.failure)
      expect(reportOf(command, none.stdout).failure).toEqual({
        _tag: "NoRunbooks",
        patterns: ["empty/..."],
      })
      expect(tries.count).toBe(0)
    },
  )
})

describe("stopping runbooks validate", () => {
  const watched = (file: string, read: Deferred.Deferred<void>) => {
    const seen = { folders: [] as string[], reads: [] as string[] }
    const layer = Layer.effect(
      FileSystem,
      Effect.gen(function* () {
        const fs = yield* FileSystem
        return FileSystem.of({
          ...fs,
          mkdtemp: (prefix) =>
            fs
              .mkdtemp(prefix)
              .pipe(Effect.tap((made) => Effect.sync(() => seen.folders.push(made)))),
          readFileUpTo: (at, maxBytes) =>
            Effect.sync(() => seen.reads.push(at)).pipe(
              Effect.andThen(at === file ? Deferred.succeed(read, undefined) : Effect.void),
              Effect.andThen(fs.readFileUpTo(at, maxBytes)),
            ),
        })
      }),
    ).pipe(Layer.provide(NodeFileSystemLive))
    return { seen, layer }
  }

  it("checks no runbook after the first Ctrl-C, removes its folder, and reports the runbooks checked before it as Cancelled", async () => {
    const [a, b, c] = ["a", "b", "c"].map((dir) => runbook(dir, GOOD))
    const read = Deferred.makeUnsafe<void>()
    const { seen, layer } = watched(a!, read)
    const run = await runCliForTest(["validate", "a", "b", "c", "--output", "json"], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
      fileSystem: layer,
      interrupted: Deferred.await(read),
    })
    expect(run.code).toBe(EXIT.failure)
    expect(run.stderr.split("\n")).toEqual([
      "Stopping: checking no more runbooks. Press Ctrl-C again to stop at once.",
      "Stopped by Ctrl-C, SIGTERM or a closed terminal: no more runbooks were checked.",
    ])
    const report = decodeReport(run.stdout)
    expect(report.outcome).toBe("invalid")
    expect(report.failure).toEqual({ _tag: "Cancelled" })
    expect(report.runbooks).toEqual([
      { path: a!, errorCount: 0, warningCount: 0, errors: [], warnings: [] },
    ])
    expect(seen.reads).not.toContain(b!)
    expect(seen.reads).not.toContain(c!)
    expect(seen.folders).toHaveLength(1)
    expect(existsSync(seen.folders[0]!)).toBe(false)
  })

  it("checks none when stopped before the first, and its text names none", async () => {
    const [a] = ["a", "b"].map((dir) => runbook(dir, GOOD))
    const { seen, layer } = watched(a!, Deferred.makeUnsafe<void>())
    const run = await runCliForTest(["validate", "a", "b"], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
      fileSystem: layer,
      interrupted: Effect.void,
    })
    expect(run.code).toBe(EXIT.failure)
    expect(run.stdout).toBe("")
    expect(run.stderr).toContain(
      "Stopped by Ctrl-C, SIGTERM or a closed terminal: no more runbooks were checked.",
    )
    expect(seen.reads.filter((at) => at.endsWith("runbook.mdx"))).toEqual([])
    for (const made of seen.folders) expect(existsSync(made)).toBe(false)
  })

  it("listens for a stop before it first reads the file system", async () => {
    runbook("good", GOOD)
    let listening = false
    const listeningAtStat: boolean[] = []
    const fileSystem = Layer.effect(
      FileSystem,
      Effect.gen(function* () {
        const real = yield* FileSystem
        return {
          ...real,
          stat: (at: string) =>
            Effect.suspend(() => {
              listeningAtStat.push(listening)
              return real.stat(at)
            }),
        }
      }),
    ).pipe(Layer.provide(NodeFileSystemLive))
    await runCliForTest(["validate", "good"], {
      registry: TOY_REGISTRY,
      cwd: folder.path,
      fileSystem,
      interrupted: Effect.callback<void>(() => {
        listening = true
      }),
    })
    expect(listeningAtStat[0]).toBe(true)
  })

  it("says what a stop did in the words of the command it stopped", () => {
    expect(describeFailure({ _tag: "Cancelled" }, "validate", "/work")).toBe(
      "Stopped by Ctrl-C, SIGTERM or a closed terminal: no more runbooks were checked.",
    )
    expect(describeFailure({ _tag: "Cancelled" }, "test", "/work")).toBe(
      "Stopped by Ctrl-C, SIGTERM or a closed terminal: the running block was cancelled, and nothing after it ran.",
    )
    expect(describeFailure({ _tag: "Cancelled" }, "mcp", "/work")).toBe(
      "Stopped by Ctrl-C, SIGTERM or a closed terminal.",
    )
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
})
