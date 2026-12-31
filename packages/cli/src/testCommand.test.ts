import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Clock, Deferred, Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { CredentialError, endWithExitCode, TaskFailed } from "@runbooks/blocks-core/contract"
import { defineTask, type TaskEvent } from "@runbooks/blocks-core/contract"
import { blocksOf, isAlias, type Registry } from "@runbooks/blocks-core/registry"
import { MAX_ERRORS } from "@runbooks/core/document/configError"
import { INVISIBLE_CHARACTER } from "@runbooks/core/document/invisible"
import { runScript } from "@runbooks/core/domain/exec/scriptTask"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ChildProcessSpawnerLive } from "@runbooks/platform-node/layers/ChildProcessSpawner"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import {
  FAKE_SCRIPT,
  type FakeScript,
  fakeCredentialProviders,
} from "@runbooks/core/credential/fake"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { endingShortWaitsOnly } from "@runbooks/core/test-utils/shortWaitsClock"
import { TOY_REGISTRY, toyFormSpec } from "@runbooks/core/test-utils/toyRegistry"
import * as blocks from "@runbooks/blocks"
import { EXIT, TestReport } from "./contract.ts"
import { runCliForTest, tempFolder } from "./test-utils/runCliForTest.ts"

const seen = {
  runs: 0,
  interrupted: 0,
  hanging: Deferred.makeUnsafe<void>(),
  signals: new Map<string, Deferred.Deferred<void>>(),
}

const signal = (name: string) => {
  const existing = seen.signals.get(name)
  if (existing !== undefined) return existing
  const made = Deferred.makeUnsafe<void>()
  seen.signals.set(name, made)
  return made
}

const ScriptProps = Schema.Struct({
  say: Schema.optionalKey(Schema.Array(Schema.String)),
  outputs: Schema.optionalKey(Schema.Array(Schema.String)),
  sensitive: Schema.optionalKey(Schema.Array(Schema.String)),
  write: Schema.optionalKey(Schema.String),
  removes: Schema.optionalKey(Schema.String),
  exit: Schema.optionalKey(Schema.Int),
  hang: Schema.optionalKey(Schema.Boolean),
  hangsAfter: Schema.optionalKey(Schema.Int),
  signal: Schema.optionalKey(Schema.String),
  waitFor: Schema.optionalKey(Schema.String),
  takesMillis: Schema.optionalKey(Schema.Int),
  timeLimitMillis: Schema.optionalKey(Schema.Int),
  tokenIs: Schema.optionalKey(Schema.String),
  reportsEnv: Schema.optionalKey(Schema.Array(Schema.String)),
})
type ScriptProps = typeof ScriptProps.Type

const outputPairs = (p: ScriptProps) =>
  (p.outputs ?? []).map((pair) => {
    const at = pair.indexOf("=")
    return [pair.slice(0, at), pair.slice(at + 1)] as const
  })

const script = defineTask({
  name: "Script",
  since: "0.1.0",
  class: "task",
  props: ScriptProps,
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: (p) =>
    Object.fromEntries([
      ...outputPairs(p).map(([key]) => [key, { sensitive: (p.sensitive ?? []).includes(key) }]),
      ...(p.reportsEnv ?? []).map((name) => [name.toLowerCase(), { sensitive: false }]),
    ]),
  timeLimit: (p) => p.timeLimitMillis,
  run: (p, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        seen.runs++
        const fs = yield* FileSystem
        const token = input.env["GITHUB_TOKEN"]
        if (p.tokenIs !== undefined && (token === undefined || Redacted.value(token) !== p.tokenIs))
          return yield* new TaskFailed({ message: "The run got another GITHUB_TOKEN." })
        const steps: Array<Stream.Stream<TaskEvent<string>, TaskFailed, never>> = [
          Stream.fromIterable(
            (p.say ?? []).map((line) => ({
              _tag: "Log" as const,
              stream: "stdout" as const,
              line,
            })),
          ),
        ]
        if (p.write !== undefined) {
          const folder = input.env["GENERATED_FILES"]
          if (folder === undefined)
            return yield* new TaskFailed({ message: "The run has no GENERATED_FILES." })
          const file = path.join(Redacted.value(folder), p.write)
          yield* fs
            .writeFile(file, "hello\n")
            .pipe(Effect.mapError(() => new TaskFailed({ message: `could not write ${file}` })))
        }
        if (p.removes !== undefined)
          steps.push(
            Stream.make({
              _tag: "File" as const,
              path: path.join(input.roots.generated, p.removes),
              change: "deleted" as const,
            }),
          )
        steps.push(
          Stream.fromIterable(
            outputPairs(p).map(([key, value]) => ({ _tag: "Output" as const, key, value })),
          ),
        )
        steps.push(
          Stream.fromIterable(
            (p.reportsEnv ?? []).map((name) => {
              const value = input.env[name]
              return {
                _tag: "Output" as const,
                key: name.toLowerCase(),
                value: value === undefined ? "" : Redacted.value(value),
              }
            }),
          ),
        )
        if (p.signal !== undefined) yield* Deferred.succeed(signal(p.signal), undefined)
        if (p.waitFor !== undefined)
          steps.push(Stream.fromEffect(Deferred.await(signal(p.waitFor))).pipe(Stream.drain))
        if (p.hang === true || (p.hangsAfter !== undefined && seen.runs > p.hangsAfter))
          steps.push(
            Stream.fromEffect(
              Deferred.succeed(seen.hanging, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Effect.sync(() => seen.interrupted++)),
              ),
            ),
          )
        if (p.takesMillis !== undefined)
          steps.push(Stream.fromEffect(Effect.sleep(p.takesMillis)).pipe(Stream.drain))
        steps.push(endWithExitCode(p.exit ?? 0))
        return steps.reduce((all, next) => Stream.concat(all, next))
      }),
    ),
  instruction: () => [],
})

const fresh = defineTask({
  name: "Fresh",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ path: Schema.String }),
  children: { kind: "none" },
  references: {},
  effects: [],
  outputs: () => ({ answer: { sensitive: false } }),
  paths: (p) => ({ target: { root: "working", path: p.path } }),
  repository: { path: "target" },
  question: {
    choices: [
      { key: "delete", label: "Delete & Clone", personOnly: true, destructive: true },
      { key: "use", label: "Use existing", does: "It uses the folder already there, as it is." },
    ],
    ask: (_p, { paths }) =>
      Effect.gen(function* () {
        if (!(yield* (yield* FileSystem).exists(paths.target))) return Option.none()
        return Option.some({
          subject: paths.target,
          heading: "The folder is already there",
          message: "Delete it and clone in its place, or use it as it is.",
          choices: ["delete", "use"] as const,
        })
      }),
  },
  run: (_p, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        const folder = input.paths.target
        const answer = Option.getOrElse(input.answer, () => "none")
        if (answer === "delete") yield* fs.rm(folder, { recursive: true, force: true })
        yield* fs.mkdir(folder, { recursive: true })
        return Stream.make({ _tag: "Output" as const, key: "answer", value: answer })
      }).pipe(Effect.mapError(() => new TaskFailed({ message: "could not make the folder" }))),
    ),
  instruction: () => [],
})

const REGISTRY: Registry = { ...TOY_REGISTRY, Script: script, Fresh: fresh }

function credentialTag(provider: string): string {
  const registry: Registry = blocks
  const tag = Object.keys(registry).find((name) => {
    const entry = registry[name]!
    return (
      !isAlias(entry) &&
      blocksOf(registry, name).some(
        (block) => block.class === "credential" && block.provider === provider,
      )
    )
  })
  if (tag === undefined) throw new Error(`the registry has no ${provider} credential block`)
  return tag
}

const GIT_TAG = credentialTag("git")

const GIT_FIXTURE = path.resolve(import.meta.dirname, "../../../blocks/git-auth/testdata/prefixed")

let folder: ReturnType<typeof tempFolder>

/** Another suite on the machine makes `runbooks-test-*` folders too, so each test gives its runs its own folder. */
let runsTemp = ""
const TMPDIR = process.env["TMPDIR"]

const caseFolders = () => readdirSync(runsTemp).filter((name) => name.startsWith("runbooks-test-"))

beforeEach(() => {
  folder = tempFolder()
  runsTemp = mkdtempSync(path.join(os.tmpdir(), "runbooks-cli-runs-"))
  process.env["TMPDIR"] = runsTemp
  seen.runs = 0
  seen.interrupted = 0
  seen.hanging = Deferred.makeUnsafe<void>()
  seen.signals.clear()
})

afterEach(() => {
  if (TMPDIR === undefined) delete process.env["TMPDIR"]
  else process.env["TMPDIR"] = TMPDIR
  const left = caseFolders()
  rmSync(runsTemp, { recursive: true, force: true })
  expect(left).toEqual([])
  folder.remove()
})

function runbook(mdx: string, testYaml: string, name = "rb") {
  const dir = path.join(folder.path, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "runbook.mdx"), mdx)
  writeFileSync(path.join(dir, "runbook_test.yml"), testYaml)
  return dir
}

const runTest = (args: ReadonlyArray<string>, interrupted?: Effect.Effect<void>) =>
  runCliForTest(["test", ...args], {
    registry: REGISTRY,
    cwd: folder.path,
    ...(interrupted === undefined ? {} : { interrupted }),
  })

const decodeReport = Schema.decodeUnknownSync(TestReport)

const BUILD = [
  "# Build",
  '<Note id="intro" title="About" />',
  '<Form id="config">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
  '<Script id="build" say={["building", "built"]} write="out.txt" outputs={["artifact=app.tar"]} />',
  '<Script id="lint" say={["one warning"]} exit={2} />',
].join("\n\n")

const BUILD_TEST = `version: 1
tests:
  - name: happy
    inputs:
      config.region: us-west-2
    steps:
      - block: intro
      - block: config
        assertions:
          - { type: output_equals, block: config, output: region, value: us-west-2 }
      - block: build
        assertions:
          - { type: output_equals, block: build, output: artifact, value: app.tar }
          - { type: file_contains, path: out.txt, contains: hello }
      - block: lint
        expect: warn
    assertions:
      - { type: files_generated, block: build, min_count: 1 }
      - { type: file_exists, path: out.txt }
`

const DEPLOY = [
  "# Deploy",
  '<Script id="setup" say={["setting up"]} />',
  '<Script id="deploy" say={["deploying", "boom"]} exit={1} />',
].join("\n\n")

const DEPLOY_TEST = `version: 1
tests:
  - name: deploys
`

describe("runbooks test", () => {
  // A link to itself can't be followed (ELOOP), for root too.
  it("fails each path assertion on a path it can't read, not_exists too, saying why", async () => {
    symlinkSync("loop", path.join(folder.path, "loop"))
    const at = path.join(folder.path, "loop", "inside")
    const types = [
      "file_not_exists",
      "dir_not_exists",
      "file_exists",
      "dir_exists",
      "file_contains",
      "file_not_contains",
      "file_matches",
      "file_equals",
    ]
    const takes: Readonly<Record<string, string>> = {
      file_contains: ", contains: x",
      file_not_contains: ", contains: x",
      file_matches: ", pattern: '.*'",
      file_equals: ", value: x",
    }
    runbook(
      '<Note id="intro" title="About" />',
      `version: 1\ntests:\n${types
        .map(
          (type) =>
            `  - name: ${type}\n    assertions:\n      - { type: ${type}, path: "${at}"${takes[type] ?? ""} }\n`,
        )
        .join("")}`,
    )
    const { stdout } = await runTest(["rb", "--output", "json"])
    const report = decodeReport(JSON.parse(stdout))
    expect(
      report.runbooks[0]!.tests.map((test) => [test.name, test.assertions.map((a) => a.passed)]),
    ).toEqual(types.map((type) => [type, [false]]))
    for (const test of report.runbooks[0]!.tests)
      expect(test.assertions[0]!.message).toStartWith(`${at} can't be read: ELOOP`)
  })

  it("fails each check of a file's text where there is no such file, file_not_contains too", async () => {
    const takes = {
      file_contains: "contains: x",
      file_not_contains: "contains: x",
      file_matches: "pattern: '.*'",
      file_equals: "value: ''",
    }
    runbook(
      '<Note id="intro" title="About" />',
      `version: 1\ntests:\n${Object.entries(takes)
        .map(
          ([type, given]) =>
            `  - name: ${type}\n    assertions:\n      - { type: ${type}, path: gone.txt, ${given} }\n`,
        )
        .join("")}`,
    )
    const { stdout } = await runTest(["rb", "--output", "json"])
    const { tests } = decodeReport(JSON.parse(stdout)).runbooks[0]!
    expect(
      tests.flatMap(({ assertions }) => assertions.map((a) => [a.type, a.passed, a.message])),
    ).toEqual(Object.keys(takes).map((type) => [type, false, "gone.txt does not exist."]))
  })

  it("blocks a step behind a form whose input uses the output of a block that hasn't run", async () => {
    runbook(
      [
        '<Script id="make" outputs={["dir=prod"]} />',
        '<Form id="config">\n```yaml\n- name: path\n  type: string\n```\n</Form>',
        '<Script id="build" env={{ DIR: "{{ .outputs.config.path }}" }} />',
      ].join("\n\n"),
      `version: 1
tests:
  - name: waits
    inputs:
      config.path: "{{ .outputs.make.dir }}"
    steps:
      - block: config
      - block: build
        expect: blocked
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(test!.steps.map((s) => [s.block, s.actual])).toEqual([
      ["config", "success"],
      ["build", "blocked"],
    ])
    expect([code, seen.runs]).toEqual([0, 0])
  })

  it("runs a passing runbook's steps in order and checks their assertions", async () => {
    const dir = runbook(BUILD, BUILD_TEST)
    const { code, stdout, stderr } = await runTest(["rb", "--output", "json"])
    expect(stderr).toBe("")
    expect(code).toBe(0)
    const report = decodeReport(JSON.parse(stdout))
    expect(report.outcome).toBe("passed")
    expect(report.summary).toEqual({ runbooks: 1, passed: 1, failed: 0, skipped: 0, warnings: 0 })
    const [test] = report.runbooks[0]!.tests
    expect(test!.steps.map((s) => [s.block, s.expected, s.actual, s.passed])).toEqual([
      ["intro", "success", "success", true],
      ["config", "success", "success", true],
      ["build", "success", "success", true],
      ["lint", "warn", "warn", true],
    ])
    expect(test!.steps[2]!.assertions).toEqual([
      { type: "output_equals", passed: true },
      { type: "file_contains", passed: true },
    ])
    expect(test!.assertions.map((a) => a.passed)).toEqual([true, true])
    expect(test!.steps[2]!.outputs).toEqual({ artifact: { _tag: "Shown", value: "app.tar" } })
    expect(seen.runs).toBe(2)
    expect(readdirSync(dir).sort()).toEqual(["runbook.mdx", "runbook_test.yml"])
    expect(readdirSync(folder.path)).toEqual(["rb"])
  })

  // A wall clock set back mid-run (an NTP step) would make a duration negative, which the report's schema refuses.
  it.each([
    ["back", -1_000],
    ["ahead", 3_600_000],
  ])(
    "times each duration and step by the time that passed, though the wall clock steps %s each read",
    async (_way, step) => {
      runbook(BUILD, BUILD_TEST)
      const live = Effect.runSync(Clock.clockWith(Effect.succeed))
      let wall = Date.UTC(2026, 0, 1)
      const read = () => (wall += step)
      const stepping: Clock.Clock = {
        currentTimeMillisUnsafe: read,
        currentTimeMillis: Effect.sync(read),
        currentTimeNanosUnsafe: () => BigInt(read()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(read()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: live.monotonicTimeNanos,
        sleep: (duration) => live.sleep(duration),
      }
      const { code, stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
        registry: REGISTRY,
        cwd: folder.path,
        clock: stepping,
      })
      const json: unknown = JSON.parse(stdout)
      const durations: number[] = []
      const collect = (value: unknown): void => {
        if (Array.isArray(value)) value.forEach(collect)
        else if (typeof value === "object" && value !== null)
          for (const [key, field] of Object.entries(value))
            if (key === "durationMillis" && typeof field === "number") durations.push(field)
            else collect(field)
      }
      collect(json)
      expect(durations).toHaveLength(6)
      expect(durations.filter((millis) => millis < 0 || millis > 60_000)).toEqual([])
      const report = decodeReport(json)
      expect(report.runbooks[0]!.tests[0]!.steps.map((s) => s.actual)).toEqual([
        "success",
        "success",
        "success",
        "warn",
      ])
      expect(code).toBe(0)
    },
  )

  it("matches a pattern: `$` ends the text, and `\\-` is a hyphen", async () => {
    runbook(
      BUILD,
      `version: 1
tests:
  - name: patterns
    inputs:
      config.region: us-west-2
    steps:
      - block: build
        assertions:
          - { type: output_matches, block: build, output: artifact, pattern: '^app\\.tar\\-?$' }
          - { type: file_matches, path: out.txt, pattern: '^hello\\-?$' }
  - name: no match
    inputs:
      config.region: us-west-2
    steps:
      - block: build
        assertions:
          - { type: output_matches, block: build, output: artifact, pattern: '^app\\.zip$' }
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const [test, noMatch] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(test!.steps[0]!.assertions).toEqual([
      { type: "output_matches", passed: true },
      { type: "file_matches", passed: false, message: "out.txt does not match ^hello\\-?$." },
    ])
    expect(noMatch!.steps[0]!.assertions).toEqual([
      {
        type: "output_matches",
        passed: false,
        message: 'build.artifact is "app.tar", which does not match ^app\\.zip$.',
      },
    ])
  })

  it("matches a pattern with no flags: case counts, and `.` is not a line break", async () => {
    runbook(
      BUILD,
      `version: 1
tests:
  - name: case
    inputs:
      config.region: us-west-2
    steps:
      - block: build
        assertions:
          - { type: output_matches, block: build, output: artifact, pattern: '^APP\\.tar$' }
  - name: line break
    inputs:
      config.region: us-west-2
    steps:
      - block: build
        assertions:
          - { type: file_matches, path: out.txt, pattern: 'hello.$' }
`,
    )
    const { stdout } = await runTest(["rb", "--output", "json"])
    const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(tests.map((test) => [test.name, test.steps[0]!.assertions[0]!.passed])).toEqual([
      ["case", false],
      ["line break", false],
    ])
  })

  it("does not read a sensitive output for output_equals or output_matches, and says why", async () => {
    const step = (assertion: string) => `    steps:
      - block: mint
        assertions:
          - ${assertion}
`
    runbook(
      '<Script id="mint" outputs={["token=s3cret-token", "name=dev"]} sensitive={["token"]} />',
      `version: 1
tests:
  - name: exists
${step("{ type: output_exists, block: mint, output: token }")}
  - name: equals
${step("{ type: output_equals, block: mint, output: token, value: s3cret-token }")}
  - name: matches
${step("{ type: output_matches, block: mint, output: token, pattern: 's3cret' }")}
  - name: not sensitive
${step("{ type: output_equals, block: mint, output: name, value: dev }")}
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const why = "mint's output token is sensitive, so a test cannot read it."
    expect(
      decodeReport(JSON.parse(stdout)).runbooks[0]!.tests.map((test) => [
        test.name,
        test.steps[0]!.assertions,
      ]),
    ).toEqual([
      ["exists", [{ type: "output_exists", passed: true }]],
      ["equals", [{ type: "output_equals", passed: false, message: why }]],
      ["matches", [{ type: "output_matches", passed: false, message: why }]],
      ["not sensitive", [{ type: "output_equals", passed: true }]],
    ])
    expect(stdout).not.toContain("s3cret-token")
  })

  it("finds an output named `constructor` only where a step wrote it, and none of a block named `constructor` that isn't there", async () => {
    const reads = (name: string, block: string, output: string) => `  - name: ${name}
    steps:
      - block: ${block}
        assertions:
          - { type: output_exists, block: ${output} }
`
    runbook(
      [
        '<Script id="mint" outputs={["name=dev"]} />',
        '<Script id="wrote" outputs={["constructor=here"]} />',
        '<Script id="never" outputs={["ran=yes"]} />',
        '<Script id="needs" env={{ A: "{{ .outputs.never.ran }}" }} />',
      ].join("\n\n"),
      `version: 1
tests:
${reads("not written", "mint", "mint, output: constructor")}${reads("no such block", "mint", "constructor, output: name")}${reads("written", "wrote", "wrote, output: constructor")}  - name: expected missing
    steps:
      - block: mint
      - block: needs
        expect: blocked
        missing_outputs: [outputs.mint.constructor, outputs.constructor.name]
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(
      tests.map((test) => [test.name, test.outcome, test.steps[0]!.assertions[0]?.message]),
    ).toEqual([
      ["not written", "failed", "mint has no output constructor."],
      ["no such block", "failed", "constructor has no output name."],
      ["written", "passed", undefined],
      ["expected missing", "passed", undefined],
    ])
  })

  it("counts for files_generated only the files the named block generated", async () => {
    runbook(
      `${BUILD}\n\n<Script id="clean" write="new.txt" removes="old.txt" />`,
      `version: 1
tests:
  - name: by block
    inputs:
      config.region: us-west-2
    steps:
      - block: build
      - block: lint
        expect: warn
    assertions:
      - { type: files_generated, block: build }
      - { type: files_generated, block: lint }
  - name: by count
    steps:
      - block: build
    assertions:
      - { type: files_generated, block: build, min_count: 2 }
  - name: no such block
    steps:
      - block: build
    assertions:
      - { type: files_generated, block: nope }
  - name: not what it removed
    steps:
      - block: clean
    assertions:
      - { type: files_generated, block: clean, min_count: 2 }
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(tests.map((test) => test.assertions)).toEqual([
      [
        { type: "files_generated", passed: true },
        {
          type: "files_generated",
          passed: false,
          message: "lint generated 0 files, fewer than 1.",
        },
      ],
      [
        {
          type: "files_generated",
          passed: false,
          message: "build generated 1 file, fewer than 2.",
        },
      ],
      [
        {
          type: "files_generated",
          passed: false,
          message: 'The runbook has no block with the id "nope".',
        },
      ],
      [
        {
          type: "files_generated",
          passed: false,
          message: "clean generated 1 file, fewer than 2.",
        },
      ],
    ])
  })

  it.each(["text", "json"])(
    "warns of each folder/... that holds no runbook beside one that does, leaving the %s report as it is",
    async (output) => {
      runbook(BUILD, BUILD_TEST)
      for (const name of ["empty", "bare"]) mkdirSync(path.join(folder.path, name))
      const untimed = (stdout: string) =>
        stdout.replace(/[\d.]+(?=s\b)|(?<="durationMillis": )[\d.]+/g, "0")
      const alone = await runTest(["rb/...", "--output", output])
      expect(alone.stderr).toBe("")
      const run = await runTest(["empty/...", "rb/...", "bare/...", "--output", output])
      expect(run.stderr.split("\n")).toEqual([
        "warning: No runbook found in empty/....",
        "warning: No runbook found in bare/....",
      ])
      expect(untimed(run.stdout)).toBe(untimed(alone.stdout))
      expect(run.code).toBe(0)
    },
  )

  it("warns of a folder/... that holds no runbook beside one whose runbook has no test file", async () => {
    runbook(BUILD, BUILD_TEST)
    for (const name of ["empty", "bare"]) mkdirSync(path.join(folder.path, name))
    writeFileSync(path.join(folder.path, "bare/runbook.mdx"), "# Bare\n")
    const untested = "bare/runbook.mdx has no runbook_test.yml next to it, so it was not tested."
    const some = await runTest(["rb/...", "bare/...", "empty/..."])
    expect(some.stderr.split("\n")).toEqual([
      "warning: No runbook found in empty/....",
      `warning: ${untested}`,
    ])
    expect(some.code).toBe(0)
    const none = await runTest(["bare/...", "empty/...", "--output", "json"])
    expect(none.stderr.split("\n")).toEqual(["warning: No runbook found in empty/....", untested])
    expect(decodeReport(JSON.parse(none.stdout)).failure).toMatchObject({ _tag: "NoTestFiles" })
    expect(none.code).toBe(1)
  })

  it("fails with no warning when every folder/... holds no runbook", async () => {
    for (const name of ["empty", "bare"]) mkdirSync(path.join(folder.path, name))
    const { code, stdout, stderr } = await runTest(["empty/...", "bare/...", "--output", "json"])
    expect(code).toBe(1)
    expect(stderr).toBe("No runbook found in empty/..., bare/....")
    expect(decodeReport(JSON.parse(stdout)).failure).toEqual({
      _tag: "NoRunbooks",
      patterns: ["empty/...", "bare/..."],
    })
  })

  it("fails a step that does not end as it expects, with that step's log only", async () => {
    runbook(DEPLOY, DEPLOY_TEST)
    const { code, stdout } = await runTest(["rb"])
    expect(code).toBe(1)
    expect(stdout).toContain("✗ deploys")
    expect(stdout).toContain("Error: deploy: Expected success, got fail")
    expect(stdout).toContain("✗ deploy: fail (expected success, exit 1")
    expect(stdout).toContain("      | deploying\n      | boom")
    expect(stdout).not.toContain("setting up")
    expect(stdout).toContain("Results: 0 passed, 1 failed, 0 skipped")
  })

  it("says which value a blocked step waits for, and runs it once its test gives the value", async () => {
    const reads = [
      "# Reads",
      '<Form id="config">\n```yaml\n- name: id\n  type: string\n```\n</Form>',
      '<Script id="use" inputsId="config" env={{ ID: "{{ .inputs.id }}" }} />',
    ].join("\n\n")
    const steps = "    steps:\n      - block: use\n"
    runbook(reads, `version: 1\ntests:\n  - name: empty\n${steps}`)
    const empty = await runTest(["rb"])
    expect(empty.code).toBe(1)
    expect(empty.stdout).toContain("Error: use: Expected success, got blocked")
    expect(empty.stdout).toContain("Waiting for a value for id in config")
    expect(seen.runs).toBe(0)

    runbook(
      reads,
      `version: 1\ntests:\n  - name: left-empty\n    inputs:\n      config.id:\n${steps}`,
    )
    expect((await runTest(["rb"])).stdout).toContain("Waiting for a value for id in config")
    expect(seen.runs).toBe(0)

    runbook(
      reads,
      `version: 1\ntests:\n  - name: given\n    inputs:\n      config.id: i-123\n${steps}`,
    )
    expect((await runTest(["rb"])).code).toBe(0)
    expect(seen.runs).toBe(1)
  })

  it("gives a block the value a test gives a field named __proto__", async () => {
    runbook(
      [
        '<Form id="config">\n```yaml\n- name: __proto__\n  type: string\n```\n</Form>',
        '<Script id="use" inputsId="config" env={{ ID: "{{ .inputs.__proto__ }}" }} reportsEnv={["ID"]} />',
      ].join("\n\n"),
      `version: 1
tests:
  - name: given
    inputs:
      config.__proto__: i-123
    steps:
      - block: use
    assertions:
      - type: output_equals
        block: use
        output: id
        value: i-123
`,
    )
    const { code, stderr, stdout } = await runTest(["rb", "--verbose"])
    expect(stderr).toContain("rb/runbook.mdx   config.__proto__ = i-123")
    expect(stdout).toContain("Results: 1 passed, 0 failed, 0 skipped")
    expect(code).toBe(0)
  })

  it("fails a step whose run meets its block's question and doesn't answer it, naming the choices, and runs it as its answer says", async () => {
    const mdx = [
      "# Twice",
      '<Fresh id="first" path="repo" />',
      '<Fresh id="again" path="repo" />',
      '<Fresh id="kept" path="repo" />',
    ].join("\n\n")
    runbook(
      mdx,
      `version: 1
tests:
  - name: unsaid
    steps:
      - block: first
      - block: again
  - name: said
    steps:
      - block: first
        assertions: [{ type: output_equals, block: first, output: answer, value: none }]
      - block: again
        answer: delete
        assertions: [{ type: output_equals, block: again, output: answer, value: delete }]
      - block: kept
        answer: use
        assertions: [{ type: output_equals, block: kept, output: answer, value: use }]
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const [unsaid, said] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(unsaid?.steps.map((step) => [step.block, step.actual, step.passed])).toEqual([
      ["first", "success", true],
      ["again", "fail", false],
    ])
    expect(unsaid?.steps[1]?.message).toMatch(
      /^Expected success, got fail: The folder is already there: \/.*\/repo\. The step doesn't answer it: give it answer: delete or use\.$/,
    )
    expect(said?.outcome).toBe("passed")
  })

  it("reports a passing step against an expect it does not meet as failed", async () => {
    runbook(
      DEPLOY,
      `version: 1\ntests:\n  - name: one\n    steps:\n      - block: setup\n        expect: fail\n`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const step = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps[0]!
    expect(step).toMatchObject({
      block: "setup",
      expected: "fail",
      actual: "success",
      passed: false,
    })
  })

  const shell = defineTask({
    name: "Shell",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ command: Schema.String }),
    children: { kind: "none" },
    references: {},
    effects: ["process"],
    outputs: () => ({}),
    run: runScript,
    instruction: () => [],
  })

  const firstSteps = async (mdx: string, steps: ReadonlyArray<string>) => {
    runbook(
      mdx,
      `version: 1\ntests:\n${steps.map((step, i) => `  - name: t${i}\n    steps: [{ ${step} }]\n`).join("")}`,
    )
    const { code, stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
      registry: {
        ...REGISTRY,
        Shell: shell,
        Refused: {
          ...script,
          name: "Refused",
          run: () =>
            Stream.fail(
              new TaskFailed({
                message: "A name the run uses is refused.",
                neverStarted: { why: "refused" },
              }),
            ),
        },
      },
      cwd: folder.path,
      env: { PATH: process.env["PATH"] ?? "" },
      fileSystem: Layer.mergeAll(NodeFileSystemLive, ChildProcessSpawnerLive),
    })
    const { tests } = decodeReport(JSON.parse(stdout)).runbooks[0]!
    return { code, steps: tests.map((test) => test.steps[0]!) }
  }

  it("fails a step that expects fail when the script never started, and reports what didn't start whatever the step expects", async () => {
    const { code, steps } = await firstSteps(
      '<Shell id="typo" command={`#!/usr/bin/env no-such-interpreter\necho hi`} />',
      [
        "block: typo, expect: fail",
        "block: typo, expect: fail, exit_code: 1",
        "block: typo, expect: success",
      ],
    )
    expect(code).toBe(1)
    const notStarted = {
      actual: "fail",
      passed: false,
      neverStarted: { why: "programMissing", program: "no-such-interpreter" },
    }
    const message = (expected: string) =>
      expect.stringContaining(`${expected}: Runbooks could not start no-such-interpreter: `)
    expect(steps).toMatchObject([
      { ...notStarted, message: message("Expected the script to fail, but it never started") },
      { ...notStarted, message: message("Expected the script to fail, but it never started") },
      { ...notStarted, message: message("Expected success, got fail") },
    ])
  })

  it("passes a step that expects fail when Runbooks refused the run, or the run failed with no exit code", async () => {
    const { code, steps } = await firstSteps(
      '<Refused id="refused" />\n\n<Script id="no-code" tokenIs="fake-token" />',
      ["block: refused, expect: fail", "block: no-code, expect: fail"],
    )
    expect(steps.map((step) => [step.passed, step.message, step.neverStarted])).toEqual([
      [true, "A name the run uses is refused.", { why: "refused" }],
      [true, "The run got another GITHUB_TOKEN.", undefined],
    ])
    expect(code).toBe(0)
  })

  it("passes a step with exit_code only when the script exited with that code", async () => {
    const { code, steps } = await firstSteps(
      [
        '<Shell id="exits" command="exit 3" />',
        '<Shell id="missing-tool" command="no-such-tool" />',
        '<Script id="no-code" tokenIs="fake-token" />',
      ].join("\n\n"),
      [
        "block: exits, expect: fail, exit_code: 3",
        "block: missing-tool, expect: fail, exit_code: 1",
        "block: no-code, expect: fail, exit_code: 1",
      ],
    )
    expect(steps.map((step) => [step.passed, step.exitCode, step.message])).toEqual([
      [true, 3, "The script exited with code 3."],
      [false, 127, "Expected exit code 1, got 127: The script exited with code 127."],
      [
        false,
        undefined,
        "Expected exit code 1, but the block failed without one: The run got another GITHUB_TOKEN.",
      ],
    ])
    expect(code).toBe(1)
  })

  it("fails a step that ends in a warning where it expects success", async () => {
    runbook(BUILD, `version: 1\ntests:\n  - name: one\n    steps:\n      - block: lint\n`)
    const { code, stdout } = await runTest(["rb"])
    expect(code).toBe(1)
    expect(stdout).toContain("✗ lint: warn (expected success")
  })

  it("expects success of a step that does not say", async () => {
    runbook(DEPLOY, `version: 1\ntests:\n  - name: one\n    steps:\n      - block: deploy\n`)
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const step = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps[0]!
    expect(step).toMatchObject({ expected: "success", actual: "fail", passed: false, exitCode: 1 })
  })

  it("puts a form step's set_outputs in the field each output carries", async () => {
    const mdx = [
      "# Pick",
      '<Publisher id="pick" outputs={{ PATH: "path" }}>\n```yaml\n- name: path\n  type: string\n  required: true\n```\n</Publisher>',
    ].join("\n\n")
    runbook(
      mdx,
      `version: 1
tests:
  - name: picks
    steps:
      - block: pick
        set_outputs: { PATH: dev/region-1 }
        assertions:
          - { type: output_equals, block: pick, output: PATH, value: dev/region-1 }
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const step = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps[0]!
    expect([step.actual, step.passed, step.message]).toEqual(["success", true, undefined])
    expect(step.outputs).toEqual({ PATH: { _tag: "Shown", value: "dev/region-1" } })
    expect(code).toBe(0)
  })

  it("sets a field only the block's view sets with set_outputs, as the view's stand-in", async () => {
    runbook(
      '<Ask id="where" question="Region?" answers={["region"]} />',
      `version: 1
tests:
  - name: picks
    steps:
      - block: where
        set_outputs: { region: eu-west-1 }
        assertions:
          - { type: output_equals, block: where, output: region, value: eu-west-1 }
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const step = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps[0]!
    expect([step.actual, step.passed, step.message]).toEqual(["success", true, undefined])
    expect(code).toBe(0)
  })

  it("names a refused set_outputs value by the output the test file gives", async () => {
    runbook(
      '<Publisher id="pick" outputs={{ PATH: "path" }}>\n```yaml\n- name: path\n  type: string\n  default: dev\n  locked: true\n```\n</Publisher>',
      "version: 1\ntests:\n  - name: picks\n    steps:\n      - block: pick\n        set_outputs: { PATH: prod }\n",
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const step = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps[0]!
    expect([step.actual, step.passed]).toEqual(["fail", false])
    expect(step.message).toContain('set_outputs.PATH: "path" is read-only.')
    expect(code).toBe(1)
  })

  it("runs a set_outputs on a block with configuration errors, though it names no output the block declares, and fails it with those errors", async () => {
    runbook(
      '<Embed id="page" outputs={["region", "zone"]} inputsId="nope" />',
      "version: 1\ntests:\n  - name: sets\n    steps:\n      - block: page\n        expect: config_error\n      - block: page\n        set_outputs: { bogus: x }\n",
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const test = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!
    expect([test.name, test.steps.map(({ block, actual }) => `${block}: ${actual}`)]).toEqual([
      "sets",
      ["page: config_error", "page: fail"],
    ])
    expect(test.steps[1]?.message).toContain(
      "set_outputs.bogus: The block's configuration has errors, so it holds no values",
    )
    expect(code).toBe(1)
  })

  it("streams every log line to stderr with --verbose", async () => {
    runbook(DEPLOY, DEPLOY_TEST)
    const clock = endingShortWaitsOnly(Effect.runSync(Clock.clockWith(Effect.succeed)))
    const { code, stderr, stdout } = await runCliForTest(["test", "rb", "--verbose"], {
      registry: REGISTRY,
      cwd: folder.path,
      clock,
    })
    expect(code).toBe(1)
    expect(stderr.split("\n")).toEqual([
      "rb/runbook.mdx setup | setting up",
      "rb/runbook.mdx deploy | deploying",
      "rb/runbook.mdx deploy | boom",
    ])
    expect(stdout).toContain("✓ setup: success (expected success")
  })

  it("writes each hidden character in the runbook's path as a code point in each line --verbose streams", async () => {
    const odd = "in\u202Efra\u200Bx"
    runbook(DEPLOY, DEPLOY_TEST, odd)
    const { code, stderr } = await runTest([odd, "--verbose"])
    expect(code).toBe(1)
    expect(stderr.split("\n")).toEqual([
      "in[U+202E]fra[U+200B]x/runbook.mdx setup | setting up",
      "in[U+202E]fra[U+200B]x/runbook.mdx deploy | deploying",
      "in[U+202E]fra[U+200B]x/runbook.mdx deploy | boom",
    ])
    expect(stderr).not.toMatch(INVISIBLE_CHARACTER)
  })

  it("prints each input of a test case with --verbose, in order, cut at 80 characters, a sensitive field's value hidden", async () => {
    runbook(
      [
        '<Form id="config">\n```yaml\n- name: region\n  type: string\n- name: token\n  type: string\n  sensitive: true\n- name: note\n  type: string\n- name: exact\n  type: string\n- name: port\n  type: int\n- name: odd\n  type: string\n```\n</Form>',
        '<Script id="show" say={["hi"]} inputsId="config" />',
      ].join("\n\n"),
      `version: 1
tests:
  - name: happy
    inputs:
      config.region: us-west-2
      config.token: s3cret-value
      config.note: ${"x".repeat(100)}
      config.exact: ${"y".repeat(80)}
      config.port: 80
      config.odd: "a\\u202Eb\\nc"
`,
    )
    const verbose = await runTest(["rb", "--verbose"])
    expect(verbose.code).toBe(0)
    const lines = verbose.stderr.split("\n")
    const at = lines.indexOf("rb/runbook.mdx --- Test Inputs: happy ---")
    expect(at).toBeGreaterThanOrEqual(0)
    expect(lines.slice(at + 1)).toEqual([
      `rb/runbook.mdx   config.exact = ${"y".repeat(80)}`,
      `rb/runbook.mdx   config.note = ${"x".repeat(77)}...`,
      "rb/runbook.mdx   config.odd = a[U+202E]b[U+000A]c",
      "rb/runbook.mdx   config.port = 80",
      "rb/runbook.mdx   config.region = us-west-2",
      "rb/runbook.mdx   config.token = <redacted>",
      "rb/runbook.mdx show | hi",
    ])
    expect(verbose.stderr).not.toContain("s3cret-value")
    expect((await runTest(["rb"])).stderr).toBe("")
  })

  it("writes a test case's line breaks as code points in --verbose's input header and the report, so a name can't start a line of its own", async () => {
    runbook(
      '<Form id="config">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
      `version: 1
tests:
  - name: "forge\\n--- Test Inputs: other ---\\nFAKELINE   config.Token = fake-value"
    inputs:
      config.region: us-west-2
  - name: "back\\rover"
    inputs:
      config.region: us-west-2
`,
    )
    const { stderr, stdout } = await runTest(["rb", "--verbose"])
    const lines = stderr.split("\n")
    expect(lines.filter((line) => line.includes("--- Test Inputs:"))).toEqual([
      "rb/runbook.mdx --- Test Inputs: forge[U+000A]--- Test Inputs: other ---[U+000A]FAKELINE   config.Token = fake-value ---",
      "rb/runbook.mdx --- Test Inputs: back[U+000D]over ---",
    ])
    expect(lines.some((line) => line.startsWith("FAKELINE"))).toBe(false)
    expect(
      stdout.split("\n").filter((line) => line.includes("forge") || line.includes("back")),
    ).toEqual([
      expect.stringContaining(
        "forge[U+000A]--- Test Inputs: other ---[U+000A]FAKELINE   config.Token = fake-value (",
      ),
      expect.stringContaining("back[U+000D]over ("),
    ])
    expect(`${stderr}${stdout}`).not.toMatch(/[\r]/)
  })

  it("writes each hidden character and each escape sequence but a color's in a log line as code points with --verbose, as the report does", async () => {
    const said = [
      "a\u202Eb\u200Bc\u{E0041}d",
      "\u001b]0;title\u0007e",
      "\u001b[31mred\u001b[0m",
      "\u001b[8mhid",
      "\u001b[30mblack",
      "\u001b[40mon black",
    ]
    runbook(`# Hostile\n\n<Script id="said" say={${JSON.stringify(said)}} />`, DEPLOY_TEST)
    const { stderr } = await runTest(["rb", "--verbose"])
    expect(stderr.split("\n")).toEqual([
      "rb/runbook.mdx said | a[U+202E]b[U+200B]c[U+E0041]d",
      "rb/runbook.mdx said | [U+001B]]0;title[U+0007]e",
      "rb/runbook.mdx said | \u001b[31mred\u001b[0m",
      "rb/runbook.mdx said | [U+001B][8mhid",
      "rb/runbook.mdx said | \u001b[30mblack\u001b[0m",
      "rb/runbook.mdx said | \u001b[40mon black\u001b[0m",
    ])
    const colours = new RegExp(`${"\u001b"}\\[(?:0|30|31|40)m`, "gu")
    expect(stderr.replaceAll(colours, "")).not.toMatch(INVISIBLE_CHARACTER)
  })

  it("gives a run each ${RUNBOOKS_TEST_DIR} in its test case's env as the real folder runbook_test.yml is in, and each $${ as ${", async () => {
    runbook(
      '# Paths\n\n<Script id="where" reportsEnv={["PATH", "GIT_CONFIG_KEY_0"]} />',
      [
        "version: 1",
        "tests:",
        "  - name: the folder",
        "    env:",
        "      PATH: ${RUNBOOKS_TEST_DIR}/test-stubs/bin:/usr/bin:/bin",
        "      GIT_CONFIG_KEY_0: url.${RUNBOOKS_TEST_DIR}/remotes/infra.bundle.insteadOf",
        "  - name: as written",
        "    env:",
        "      PATH: $${RUNBOOKS_TEST_DIR}:$PATH",
        "  - name: escape only",
        "    env:",
        "      GIT_CONFIG_KEY_0: $${X}",
        "  - name: none",
        "",
      ].join("\n"),
      path.join("real", "rb"),
    )
    symlinkSync(path.join(folder.path, "real"), path.join(folder.path, "link"))
    const real = realpathSync(path.join(folder.path, "real", "rb"))
    const { code, stdout } = await runCliForTest(
      ["test", path.join("link", "rb"), "--output", "json"],
      { registry: REGISTRY, cwd: folder.path, env: { PATH: "/start/bin" } },
    )
    const outputs = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests.map((test) => [
      test.name,
      test.outcome,
      Object.fromEntries(
        Object.entries(test.steps[0]?.outputs ?? {}).map(([key, view]) => [
          key,
          view._tag === "Shown" ? view.value : view._tag,
        ]),
      ),
    ])
    expect(outputs).toEqual([
      [
        "the folder",
        "passed",
        {
          path: `${real}/test-stubs/bin:/usr/bin:/bin`,
          git_config_key_0: `url.${real}/remotes/infra.bundle.insteadOf`,
        },
      ],
      ["as written", "passed", { path: "${RUNBOOKS_TEST_DIR}:$PATH", git_config_key_0: "" }],
      ["escape only", "passed", { path: "/start/bin", git_config_key_0: "${X}" }],
      ["none", "passed", { path: "/start/bin", git_config_key_0: "" }],
    ])
    expect(code).toBe(0)
  })

  it("leaves ${RUNBOOKS_TEST_DIR} in an env name as written: only values take it", async () => {
    runbook(
      '# Names\n\n<Script id="where" reportsEnv={["AT_${RUNBOOKS_TEST_DIR}"]} />',
      "version: 1\ntests:\n  - name: one\n    env:\n      AT_${RUNBOOKS_TEST_DIR}: $${here}\n",
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const steps = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps
    expect(steps.map((step) => step.outputs)).toEqual([
      { "at_${runbooks_test_dir}": { _tag: "Shown", value: "${here}" } },
    ])
    expect(code).toBe(0)
  })

  it("fails a test file whose env value holds another ${ as its runbook's config test, at its line, and runs nothing", async () => {
    runbook(
      DEPLOY,
      "version: 1\ntests:\n  - name: one\n    env:\n      PATH: ${HOME}/bin:/usr/bin\n",
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const report = decodeReport(JSON.parse(stdout))
    expect(report.runbooks.map((r) => r.tests.map((test) => [test.name, test.outcome]))).toEqual([
      [["config", "failed"]],
    ])
    expect(report.runbooks[0]?.tests[0]?.message).toBe(
      "rb/runbook_test.yml:5:7: tests[0].env.PATH: ${HOME} can't be used: an env value expands only ${RUNBOOKS_TEST_DIR}, the folder runbook_test.yml is in. Write $${ for a literal ${.",
    )
    expect(seen.runs).toBe(0)
  })

  it("fails a test file with an unknown key as its runbook's config test, with its line, and runs nothing", async () => {
    runbook(
      DEPLOY,
      `version: 1\ntests:\n  - name: one\n    steps:\n      - block: setup\n        expects: success\n`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const report = decodeReport(JSON.parse(stdout))
    expect(report.failure).toBeUndefined()
    expect(report.outcome).toBe("failed")
    expect(report.runbooks.map((r) => r.tests.map((test) => [test.name, test.outcome]))).toEqual([
      [["config", "failed"]],
    ])
    expect(report.runbooks[0]?.tests[0]?.message).toBe(
      "rb/runbook_test.yml:6:9: tests[0].steps[0].expects: there is no key expects here. Did you mean expect?",
    )
    expect(seen.runs).toBe(0)
  })

  it("cuts a long field name in the reason a step fails or waits, and in why a test's input isn't taken", async () => {
    const [missing, listed, unknown, empty] = ["m", "l", "u", "e"].map((letter) =>
      letter.repeat(100),
    )
    const cut = (letter: string) => `${letter.repeat(60)}…`
    runbook(
      [
        `<Form id="cfg">\n\`\`\`yaml\n- name: ${missing}\n  type: string\n  required: true\n- name: ${listed}\n  type: list\n\`\`\`\n</Form>`,
        `<Form id="opt">\n\`\`\`yaml\n- name: ${empty}\n  type: string\n\`\`\`\n</Form>`,
        `<Script id="use" inputsId="opt" env={{ ID: "{{ .inputs.${empty} }}" }} />`,
        '<Push id="publish" />',
        '<Ask id="ask" />',
      ].join("\n\n"),
      [
        "version: 1",
        "tests:",
        "  - name: form",
        "    steps: [{ block: cfg }]",
        "  - name: waits",
        "    steps: [{ block: use }]",
        "  - name: invalid",
        `    inputs: { cfg.${listed}: abc }`,
        "    steps: [{ block: cfg }]",
        "  - name: unknown",
        `    inputs: { cfg.${unknown}: x }`,
        "  - name: ready",
        "    steps: [{ block: publish, expect: ready }]",
        "  - name: run",
        "    steps: [{ block: ask }]",
        "",
      ].join("\n"),
    )
    const own = {
      ...script,
      fields: () =>
        Effect.succeed(
          toyFormSpec([{ name: "t".repeat(100), type: "string" as const, required: true }]),
        ),
    }
    const { stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
      registry: {
        ...REGISTRY,
        Push: { ...own, name: "Push", effects: ["process", "push"] },
        Ask: { ...own, name: "Ask" },
      },
      cwd: folder.path,
    })
    const messages = Object.fromEntries(
      decodeReport(JSON.parse(stdout)).runbooks[0]!.tests.map((t) => [t.name, t.message]),
    )
    expect(messages["form"]).toContain(`Needs input: ${cut("m")}`)
    expect(messages["waits"]).toContain(`Waiting for a value for ${cut("e")} in opt`)
    expect(messages["invalid"]).toContain(`The test's input cfg.${cut("l")} is invalid: `)
    expect(messages["unknown"]).toStartWith(`inputs cfg.${cut("u")}: `)
    expect(messages["ready"]).toContain(`Needs input: ${cut("t")}`)
    expect(messages["run"]).toContain(`Needs input: ${cut("t")}`)
    for (const message of Object.values(messages)) expect(message).not.toMatch(/([mluet])\1{60}/)
  })

  it("cuts a long field name in why a form the test doesn't name is left as it is", async () => {
    runbook(
      `<Form id="cfg">\n\`\`\`yaml\n- name: ${"m".repeat(100)}\n  type: string\n  required: true\n\`\`\`\n</Form>`,
      "version: 1\ntests:\n  - name: left\n",
    )
    const { stdout } = await runTest(["rb", "--output", "json"])
    const [step] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps
    expect(step!.message).toBe(
      `Left as it is: the test's inputs don't name it, and it needs ${"m".repeat(60)}…. A block that reads it waits for it.`,
    )
  })

  it("names each input its field holds invalid, and why, in the step of the form or of a block that waits for it", async () => {
    runbook(
      [
        '<Form id="cfg">\n```yaml\n- name: tags\n  type: list\n- name: port\n  type: int\n- name: toString\n  type: string\n- name: zone\n  type: string\n  required: true\n```\n</Form>',
        '<Script id="show" say={["hi"]} inputsId="cfg" />',
      ].join("\n\n"),
      [
        "version: 1",
        "tests:",
        "  - name: waits",
        "    inputs: { cfg.tags: abc, cfg.port: 80, cfg.toString: x }",
        "    steps: [{ block: show }]",
        "  - name: form",
        "    inputs: { cfg.tags: abc, cfg.port: eighty }",
        "    steps: [{ block: cfg }]",
        "  - name: fuzzed",
        "    inputs: { cfg.port: { fuzz: { type: list, count: 2 } } }",
        "    steps: [{ block: show }]",
        "  - name: refused",
        "    inputs: { cfg.port: eighty }",
        "    steps: [{ block: cfg, expect: fail }]",
        "",
      ].join("\n"),
    )
    const { stdout } = await runTest(["rb", "--output", "json"])
    const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    const tags = "The test's input cfg.tags is invalid: Expected a list."
    const port = "The test's input cfg.port is invalid: Expected a whole number."
    expect(tests.map((t) => [t.name, t.outcome, t.message])).toEqual([
      ["waits", "failed", `show: Expected success, got blocked: Waiting for cfg. ${tags}`],
      [
        "form",
        "failed",
        `cfg: Expected success, got fail: Needs input: tags, port, zone. ${tags} ${port}`,
      ],
      ["fuzzed", "failed", `show: Expected success, got blocked: Waiting for cfg. ${port}`],
      ["refused", "passed", undefined],
    ])
    expect(seen.runs).toBe(0)
  })

  it("enters a fuzzed list or map as a value its field takes, each element of its type, and as JSON text in a text field", async () => {
    runbook(
      [
        `<Form id="my-cfg">
\`\`\`yaml
- name: tags
  type: list
- name: labels
  type: map
- name: databases
  type: map
  schema: { port: int, protect: bool }
- name: endpoint
  type: list
  items: { _tag: Tuple, schema: { "0": string, "1": int } }
- name: levels
  type: list
  items: { _tag: Choices, options: { _tag: Listed, values: [low, high] } }
- name: text
  type: string
\`\`\`
</Form>`,
        `<Script id="show" inputsId="my-cfg" env={{ ${["tags", "labels", "databases", "endpoint", "levels", "text"].map((name) => `${name.toUpperCase()}: "{{ .inputs.${name} }}"`).join(", ")} }} reportsEnv={["TAGS", "LABELS", "DATABASES", "ENDPOINT", "LEVELS", "TEXT"]} />`,
      ].join("\n\n"),
      `version: 1
tests:
  - name: drawn
    inputs:
      my-cfg.tags: { fuzz: { type: list, count: 2 } }
      my_cfg.labels: { fuzz: { type: map, count: 1 } }
      my_cfg.databases: { fuzz: { type: map, count: 1 } }
      my_cfg.endpoint: { fuzz: { type: list } }
      my_cfg.levels: { fuzz: { type: list, count: 1 } }
      my_cfg.text: { fuzz: { type: list, count: 1 } }
    steps: [{ block: show }]
    assertions:
      - { type: output_matches, block: show, output: tags, pattern: '^\\["\\w+","\\w+"\\]$' }
      - { type: output_matches, block: show, output: labels, pattern: '^\\{"\\w+":"\\w+"\\}$' }
      - { type: output_matches, block: show, output: databases, pattern: '^\\{"\\w+":\\{"port":\\d+,"protect":(true|false)\\}\\}$' }
      - { type: output_matches, block: show, output: endpoint, pattern: '^\\["\\w+",\\d+\\]$' }
      - { type: output_matches, block: show, output: levels, pattern: '^\\["(low|high)"\\]$' }
      - { type: output_matches, block: show, output: text, pattern: '^\\["\\w+"\\]$' }
  - name: named
    inputs:
      my_cfg.databases: { fuzz: { type: map, count: 1, schema: [port, note] } }
      my_cfg.tags: { fuzz: { type: list } }
      my-cfg.tags: [last]
    steps: [{ block: my_cfg }]
`,
    )
    const run = await runTest(["rb", "--verbose", "--fuzz-seed", "7"])
    expect(run.stdout).toContain("Results: 2 passed, 0 failed, 0 skipped")
    expect(run.stderr).toMatch(/ my-cfg\.endpoint = \["\w+",\d+\]$/mu)
    expect(run.stderr).toMatch(/ my_cfg\.databases = \{"\w+":\{"port":\d+,"note":"\w+"\}\}$/mu)
    expect(run.stderr).toMatch(/ my_cfg\.tags = \["last"\]$/mu)
    const again = await runTest(["rb", "--verbose", "--fuzz-seed", "7"])
    expect(again.stderr).toBe(run.stderr)
  })

  it("fails a fuzz value whose size is over its cap as its runbook's config test, at its line, drawing and running nothing", async () => {
    runbook(
      BUILD,
      `version: 1\ntests:\n  - name: long\n    inputs:\n      config.region:\n        fuzz: { type: string, length: 1000000 }\n`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const report = decodeReport(JSON.parse(stdout))
    expect(report.runbooks[0]?.tests.map((test) => [test.name, test.outcome])).toEqual([
      ["config", "failed"],
    ])
    expect(report.runbooks[0]?.tests[0]?.message).toContain(
      'rb/runbook_test.yml:6:31: tests[0].inputs["config.region"].fuzz.length: at most 1024',
    )
    expect(report.fuzzSeed).toBeUndefined()
    expect(seen.runs).toBe(0)
  })

  it("fails a pattern that is not a regular expression as its runbook's config test, at its line, running nothing", async () => {
    runbook(
      BUILD,
      `version: 1
tests:
  - name: bad pattern
    steps:
      - block: build
        assertions:
          - type: file_matches
            path: out.txt
            pattern: "(unclosed"
          - type: output_matches
            block: build
            output: artifact
            pattern: "[z-a]"
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const [config, ...rest] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect([config?.name, config?.outcome, rest]).toEqual(["config", "failed", []])
    expect(config?.message).toContain(
      "rb/runbook_test.yml:9:13: tests[0].steps[0].assertions[0].pattern: not a regular expression",
    )
    expect(config?.message).toContain(
      "rb/runbook_test.yml:13:13: tests[0].steps[0].assertions[1].pattern: not a regular expression",
    )
    expect(seen.runs).toBe(0)
  })

  it("goes on to the other runbooks after one whose test file can't be loaded, and says so in JUnit", async () => {
    runbook(DEPLOY, "version: 1\ntests: nope\n", "a-broken")
    runbook(BUILD, BUILD_TEST, "b-good")
    const json = decodeReport(JSON.parse((await runTest(["./...", "--output", "json"])).stdout))
    expect(json.failure).toBeUndefined()
    expect(json.runbooks.map((r) => [r.path, r.tests.map((test) => test.outcome)])).toEqual([
      [path.join(folder.path, "a-broken", "runbook.mdx"), ["failed"]],
      [path.join(folder.path, "b-good", "runbook.mdx"), ["passed"]],
    ])
    const junit = await runTest(["./...", "--output", "junit"])
    expect(junit.code).toBe(1)
    expect(junit.stdout).toContain('<testcase name="config"')
    expect(junit.stdout).toMatch(/<testsuites[^>]* tests="2" failures="1"/)
  })

  it("maps a Misconfigured block to config_error, and checks error_contains", async () => {
    const mdx = '# Broken\n\n<Script id="broken" exit="one" />\n'
    runbook(
      mdx,
      `version: 1
tests:
  - name: expects it
    steps:
      - block: broken
        expect: config_error
        error_contains: EXIT
  - name: expects another error
    steps:
      - block: broken
        expect: config_error
        error_contains: no such file
  - name: expects success
    steps:
      - block: broken
        expect: config_error
      - block: broken
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const [expected, other, success] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(expected!.outcome).toBe("passed")
    expect(expected!.steps[0]).toMatchObject({ expected: "config_error", actual: "config_error" })
    expect(other!.outcome).toBe("failed")
    expect(other!.message).toContain('No configuration error contains "no such file"')
    expect(success!.steps[1]).toMatchObject({ actual: "config_error", passed: false })
    expect(seen.runs).toBe(0)
  })

  it("gives a block the engine finds misconfigured as the parser does: its error, which error_contains reads", async () => {
    const mdx = [
      "# Broken",
      "",
      '<Publisher id="pick" outputs={{ PATH: "missing" }}>',
      "```yaml",
      "- name: path",
      "  type: string",
      "```",
      "</Publisher>",
      "",
    ].join("\n")
    runbook(
      mdx,
      `version: 1
tests:
  - name: expects it
    steps:
      - block: pick
        expect: config_error
        error_contains: which the form does not have
  - name: expects success
    steps:
      - block: pick
        expect: config_error
      - block: pick
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const [expected, success] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    const error =
      'The output "PATH" carries the field "missing", which the form does not have. Its fields: path.'
    expect(expected!.outcome).toBe("passed")
    expect(expected!.steps[0]).toMatchObject({ actual: "config_error", message: error })
    expect(success!.message).toBe(`pick: Expected success, got config_error: ${error}`)
  })

  it("gives a misconfigured display or credential block's error as what it did", async () => {
    runbook(
      '# Broken\n\n<Note id="note" type="loud">Read me.</Note>\n\n<GitLogin id="git" provider="svn" />\n',
      `version: 1
tests:
  - name: note
    steps:
      - block: note
        expect: config_error
      - block: git
        expect: config_error
  - name: git
    steps:
      - block: git
        expect: config_error
      - block: note
        expect: config_error
`,
    )
    const { stdout } = await runTest(["rb", "--output", "json"])
    const [note, git] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(note!.steps[0]).toMatchObject({ actual: "config_error", passed: true })
    expect(note!.steps[0]!.message).toBe(
      'the `type` prop of <Note>: Expected "note" | "info" | "warning" | "danger"',
    )
    expect(git!.steps[0]).toMatchObject({ actual: "config_error", passed: true })
    expect(git!.steps[0]!.message).toStartWith("the `provider` prop of <GitLogin>:")
    expect([note!.outcome, git!.outcome]).toEqual(["passed", "passed"])
  })

  it("cancels the running block on Ctrl-C, runs nothing more, and fails", async () => {
    runbook(
      '# Hang\n\n<Script id="wait" say={["waiting"]} hang />\n\n<Script id="after" />\n',
      "version: 1\ntests:\n  - name: first\n  - name: second\n",
    )
    const started = Date.now()
    const { code, stdout, stderr } = await runTest(
      ["rb", "--output", "json"],
      Deferred.await(seen.hanging),
    )
    expect(code).toBe(1)
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(stderr).toContain("Press Ctrl-C again to stop at once.")
    expect(stderr).toContain("Stopped by Ctrl-C, SIGTERM or a closed terminal")
    const report = decodeReport(JSON.parse(stdout))
    expect(report.failure).toEqual({ _tag: "Cancelled" })
    const [first, second] = report.runbooks[0]!.tests
    expect(first!.steps.map((s) => [s.block, s.actual])).toEqual([["wait", "cancelled"]])
    expect(first!.steps[0]!.log).toBe("waiting")
    expect(second!.outcome).toBe("skipped")
    expect(seen.interrupted).toBe(1)
    expect(seen.runs).toBe(1)
  })

  it("reports a block cancelled on Ctrl-C as cancelled when it ran again after a pass, with the outputs it kept, a sensitive one hidden", async () => {
    runbook(
      '# Again\n\n<Script id="again" hangsAfter={1} outputs={["region=us-east-1", "token=t0ken-SECRET"]} sensitive={["token"]} />\n',
      "version: 1\ntests:\n  - name: twice\n    steps:\n      - block: again\n      - block: again\n",
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"], Deferred.await(seen.hanging))
    expect(code).toBe(1)
    const [twice] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    const kept = {
      region: { _tag: "Shown", value: "us-east-1" },
      token: { _tag: "Hidden" },
    } as const
    expect(twice!.steps.map((s) => [s.block, s.actual, s.outputs])).toEqual([
      ["again", "success", kept],
      ["again", "cancelled", kept],
    ])
    expect(stdout).not.toContain("t0ken-SECRET")
    expect(seen.interrupted).toBe(1)
  })

  it("writes text, junit and json reports of the same run", async () => {
    runbook(BUILD, BUILD_TEST, "build")
    runbook(DEPLOY, DEPLOY_TEST, "deploy")

    const text = await runTest(["build", "deploy"])
    expect(text.code).toBe(1)
    expect(text.stdout).toContain("=== build/runbook.mdx ===\n  ✓ happy (")
    expect(text.stdout).toContain("=== deploy/runbook.mdx ===\n  ✗ deploys (")
    expect(text.stdout).toMatch(/Results: 1 passed, 1 failed, 0 skipped \(total: [\d.]+s\)$/u)

    const junit = await runTest(["build", "deploy", "--output", "junit"])
    expect(junit.code).toBe(1)
    expect(junit.stdout).toStartWith(
      '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="2" failures="1" errors="0" skipped="0"',
    )
    expect(junit.stdout).toContain('<testcase name="happy" classname="build"')
    expect(junit.stdout).toContain('<testcase name="deploys" classname="deploy"')
    expect(junit.stdout).toMatch(
      /<failure message="deploy: Expected success, got fail[^"]*" type="TestFailure">/u,
    )
    expect(junit.stdout).toContain("deploying\nboom</failure>")

    const json = await runTest(["build", "deploy", "--output", "json"])
    expect(json.code).toBe(1)
    const report = decodeReport(JSON.parse(json.stdout))
    expect(report.runbooks.map((r) => path.relative(folder.path, r.path))).toEqual([
      "build/runbook.mdx",
      "deploy/runbook.mdx",
    ])
    expect(report.summary).toEqual({ runbooks: 2, passed: 1, failed: 1, skipped: 0, warnings: 0 })
  })

  it("writes the report to --output-file, or to stdout when it cannot", async () => {
    runbook(BUILD, BUILD_TEST)
    const written = await runTest(["rb", "--output", "junit", "--output-file", "out/report.xml"])
    expect(written.code).toBe(0)
    expect(written.stderr).toContain("out/report.xml could not be written")
    expect(written.stdout).toStartWith("<?xml")

    mkdirSync(path.join(folder.path, "out"))
    const again = await runTest(["rb", "--output", "junit", "--output-file", "out/report.xml"])
    expect(again.code).toBe(0)
    expect(again.stdout).toBe("")
    expect(readFileSync(path.join(folder.path, "out/report.xml"), "utf8")).toContain(
      '<testcase name="happy" classname="rb"',
    )
  })

  it("refuses an --output it does not have, with nothing on stdout", async () => {
    runbook(BUILD, BUILD_TEST)
    const { code, stdout, stderr } = await runTest(["rb", "--output", "yaml"])
    expect(code).toBe(1)
    expect(stdout).toBe("")
    expect(stderr).toContain("yaml")
    expect(seen.runs).toBe(0)
  })

  it("runs only the test case --test names, and fails when none has that name", async () => {
    runbook(
      BUILD,
      BUILD_TEST.replace(
        "tests:\n",
        "tests:\n  - name: other\n    steps:\n      - block: lint\n        expect: fail\n",
      ),
    )
    const one = await runTest(["rb", "--test", "happy", "--output", "json"])
    expect(one.code).toBe(0)
    expect(decodeReport(JSON.parse(one.stdout)).runbooks[0]!.tests.map((t) => t.name)).toEqual([
      "happy",
    ])
    const none = await runTest(["rb", "--test", "nope", "--output", "json"])
    expect(none.code).toBe(1)
    expect(decodeReport(JSON.parse(none.stdout)).failure).toEqual({
      _tag: "TestCaseNotFound",
      name: "nope",
      runbooks: 1,
    })
  })

  const watched = (read?: { readonly file: string; readonly done: Deferred.Deferred<void> }) => {
    const reads: string[] = []
    const folders: string[] = []
    const layer = Layer.effect(
      FileSystem,
      Effect.gen(function* () {
        const fs = yield* FileSystem
        return FileSystem.of({
          ...fs,
          mkdtemp: (prefix) =>
            fs.mkdtemp(prefix).pipe(Effect.tap((made) => Effect.sync(() => folders.push(made)))),
          readFileUpTo: (at, maxBytes) =>
            Effect.sync(() => reads.push(path.relative(folder.path, at))).pipe(
              Effect.andThen(
                read !== undefined && at === read.file
                  ? Deferred.succeed(read.done, undefined)
                  : Effect.void,
              ),
              Effect.andThen(fs.readFileUpTo(at, maxBytes)),
            ),
        })
      }),
    ).pipe(Layer.provide(NodeFileSystemLive))
    return { reads, folders, layer }
  }

  it("opens only the runbooks with a test case --test names, and reads each other one only for its test cases", async () => {
    runbook(BUILD, BUILD_TEST, "chosen")
    runbook(DEPLOY, DEPLOY_TEST, "other")
    const runWith = async (args: ReadonlyArray<string>) => {
      const watch = watched()
      const { code, stdout } = await runCliForTest(
        ["test", "chosen", "other", ...args, "--output", "json"],
        { registry: REGISTRY, cwd: folder.path, fileSystem: watch.layer },
      )
      const report = decodeReport(JSON.parse(stdout))
      return {
        code,
        tested: report.runbooks.map((r) => path.relative(folder.path, r.path)),
        failure: report.failure,
        otherReads: watch.reads.filter((at) => at === path.join("other", "runbook.mdx")).length,
      }
    }
    expect(await runWith([])).toMatchObject({
      tested: ["chosen/runbook.mdx", "other/runbook.mdx"],
      otherReads: 3,
    })
    expect(await runWith(["--test", "happy"])).toEqual({
      code: 0,
      tested: ["chosen/runbook.mdx"],
      failure: undefined,
      otherReads: 1,
    })
    expect(await runWith(["--test", "nope"])).toEqual({
      code: 1,
      tested: [],
      failure: { _tag: "TestCaseNotFound", name: "nope", runbooks: 2 },
      otherReads: 1,
    })
  })

  it("opens no more runbooks after Ctrl-C while it opens them, runs nothing, removes the folder it opens them in, and reports Cancelled with no runbook", async () => {
    for (const name of ["a", "b", "c"]) runbook(BUILD, BUILD_TEST, name)
    const done = Deferred.makeUnsafe<void>()
    const watch = watched({ file: path.join(folder.path, "a", "runbook.mdx"), done })
    const { code, stdout, stderr } = await runCliForTest(
      ["test", "a", "b", "c", "--output", "json"],
      {
        registry: REGISTRY,
        cwd: folder.path,
        fileSystem: watch.layer,
        interrupted: Deferred.await(done),
      },
    )
    expect(code).toBe(1)
    const report = decodeReport(JSON.parse(stdout))
    expect(report.failure).toEqual({ _tag: "Cancelled" })
    expect(report.runbooks).toEqual([])
    expect(stderr).toContain("Press Ctrl-C again to stop at once.")
    expect(stderr).toContain("Stopped by Ctrl-C, SIGTERM or a closed terminal")
    expect(watch.reads.filter((at) => !at.startsWith(`a${path.sep}`))).toEqual([])
    expect(seen.runs).toBe(0)
    const opened = watch.folders.filter((made) => path.basename(made).startsWith("runbooks-open-"))
    expect(opened).toHaveLength(1)
    expect(opened.filter((made) => existsSync(made))).toEqual([])
  })

  it("ignores a block's own time limit: the timeout setting limits every step", async () => {
    runbook(
      '# Slow\n\n<Script id="slow" takesMillis={200} timeLimitMillis={20} />\n',
      "version: 1\ntests:\n  - name: slow\n",
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const [rb] = decodeReport(JSON.parse(stdout)).runbooks
    expect(rb!.tests[0]!.steps[0]).toMatchObject({ block: "slow", actual: "success", passed: true })
    expect(code).toBe(0)
  })

  it("tests runbooks at once with --max-parallel, each with its own engine", async () => {
    const settings = "settings:\n  timeout: 2s\n"
    runbook(
      '# A\n\n<Script id="a" waitFor="b" />\n',
      `version: 1\n${settings}tests:\n  - name: a\n`,
      "a",
    )
    runbook(
      '# B\n\n<Script id="b" signal="b" />\n',
      `version: 1\n${settings}tests:\n  - name: b\n`,
      "b",
    )
    const together = await runTest(["./...", "--max-parallel", "2", "--output", "json"])
    expect(decodeReport(JSON.parse(together.stdout)).summary.passed).toBe(2)
    expect(together.code).toBe(0)

    seen.signals.clear()
    const oneAtATime = await runTest(["./...", "--output", "json"])
    expect(oneAtATime.code).toBe(1)
    const [a] = decodeReport(JSON.parse(oneAtATime.stdout)).runbooks
    expect(a!.tests[0]!.steps[0]).toMatchObject({ block: "a", actual: "timeout" })
  })

  it("fails a credential step when no credential provider opens", async () => {
    runbook(
      '# Git\n\n<GitLogin id="git" />\n',
      [
        "version: 1",
        "tests:",
        "  - name: signs in",
        "  - name: fails",
        "    steps:",
        "      - block: git",
        "        expect: fail",
        "  - name: skips",
        "    steps:",
        "      - block: git",
        "        expect: skip",
      ].join("\n"),
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const [signsIn, fails, skips] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(signsIn!.outcome).toBe("failed")
    expect(fails!.outcome).toBe("passed")
    expect(skips!.outcome).toBe("failed")
    expect(skips!.steps).toMatchObject([{ block: "git", actual: "fail", passed: false }])
  })

  it("signs a credential block in with the providers it is given: confirms a login it finds, and skips one with none", async () => {
    const cloud: FakeScript = {
      ...FAKE_SCRIPT,
      prefix: "CLOUD",
      names: { token: "CLOUD_TOKEN", account: "CLOUD_ACCOUNT" },
      logins: [
        {
          token: "fake-key-0001",
          principal: "fake-key@example.com",
          kind: "user",
          targets: { account: "111111111111", role: "Admin" },
        },
      ],
    }
    runbook(
      '# Cloud\n\n<CloudLogin id="cloud" />\n',
      [
        "version: 1",
        "tests:",
        "  - name: found",
        "    env:",
        "      CLOUD_TOKEN: fake-key-0001",
        "  - name: none",
      ].join("\n"),
    )
    const { stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
      registry: REGISTRY,
      cwd: folder.path,
      credentialProviders: fakeCredentialProviders({ cloud }),
    })
    const [found, none] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(found!.steps[0]).toMatchObject({ block: "cloud", actual: "success", passed: true })
    expect(none!.steps[0]).toMatchObject({
      block: "cloud",
      actual: "skip",
      message: "Expected success, got skip: No login was found to sign in with.",
    })
  })

  it("waits, once it confirms a login it finds, for the block to check it: a provider slow to give its values still signs in", async () => {
    const cloud: FakeScript = {
      ...FAKE_SCRIPT,
      prefix: "CLOUD",
      names: { token: "CLOUD_TOKEN", account: "CLOUD_ACCOUNT" },
      logins: [
        {
          token: "fake-key-0001",
          principal: "fake-key@example.com",
          kind: "user",
          targets: { account: "111111111111", role: "Admin" },
        },
      ],
    }
    runbook(
      '# Cloud\n\n<CloudLogin id="cloud" />\n',
      [
        "version: 1",
        "tests:",
        "  - name: found",
        "    env:",
        "      CLOUD_TOKEN: fake-key-0001",
      ].join("\n"),
    )
    const late = Layer.effect(
      CredentialProviders,
      Effect.gen(function* () {
        const providers = yield* CredentialProviders
        return CredentialProviders.of({
          open: (name, config) =>
            Effect.map(providers.open(name, config), (provider) => ({
              ...provider,
              env: Effect.andThen(Effect.sleep("500 millis"), provider.env),
            })),
        })
      }),
    ).pipe(Layer.provide(fakeCredentialProviders({ cloud })))
    const { stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
      registry: REGISTRY,
      cwd: folder.path,
      credentialProviders: late,
    })
    const [found] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(found!.steps[0]).toMatchObject({ block: "cloud", actual: "success", passed: true })
  })

  it("has a credential block a step gives an env_prefix look in the environment under it first, then as its props say", async () => {
    const cloud: FakeScript = {
      ...FAKE_SCRIPT,
      prefix: "CLOUD",
      names: { token: "CLOUD_TOKEN", account: "CLOUD_ACCOUNT" },
      logins: [
        {
          token: "fake-key-0001",
          principal: "fake-key@example.com",
          kind: "user",
          targets: { account: "111111111111", role: "Admin" },
        },
      ],
    }
    runbook(
      '# Cloud\n\n<CloudLogin id="cloud" />\n\n<CloudLogin id="other" />\n',
      [
        "version: 1",
        "tests:",
        "  - name: prefixed",
        "    env:",
        "      CI_CLOUD_TOKEN: fake-key-0001",
        "    steps:",
        "      - block: cloud",
        "        env_prefix: CI_",
        "      - block: other",
        "        expect: skip",
        "  - name: unprefixed",
        "    env:",
        "      CLOUD_TOKEN: fake-key-0001",
        "    steps:",
        "      - block: cloud",
        "        env_prefix: CI_",
        "  - name: neither",
        "    steps:",
        "      - block: cloud",
        "        env_prefix: CI_",
        "        expect: skip",
      ].join("\n"),
    )
    const { stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
      registry: REGISTRY,
      cwd: folder.path,
      credentialProviders: fakeCredentialProviders({ cloud }),
    })
    const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(tests.map((test) => [test.name, test.outcome, test.message])).toEqual([
      ["prefixed", "passed", undefined],
      ["unprefixed", "passed", undefined],
      ["neither", "passed", undefined],
    ])
  })

  it("has GitAuth a step gives an env_prefix take the prefixed token first, then the unprefixed one its default source reads", async () => {
    runbook(
      [
        "# GitHub",
        `<${GIT_TAG} id="github" title="Sign in to GitHub" />`,
        '<Script id="ci" envFrom={["github"]} tokenIs="fake-ci-token" />',
        '<Script id="own" envFrom={["github"]} tokenIs="fake-own-token" />',
      ].join("\n\n"),
      [
        "version: 1",
        "tests:",
        "  - name: prefixed",
        "    env:",
        "      CI_GITHUB_TOKEN: fake-ci-token",
        "      GITHUB_TOKEN: fake-own-token",
        "    steps:",
        "      - block: github",
        "        env_prefix: CI_",
        "      - block: ci",
        "  - name: unprefixed",
        "    env:",
        "      GITHUB_TOKEN: fake-own-token",
        "    steps:",
        "      - block: github",
        "        env_prefix: CI_",
        "      - block: own",
        "  - name: neither",
        "    steps:",
        "      - block: github",
        "        env_prefix: CI_",
        "        expect: skip",
      ].join("\n"),
    )
    const { stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
      registry: { ...REGISTRY, [GIT_TAG]: (blocks as Registry)[GIT_TAG]! },
      cwd: folder.path,
    })
    const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(tests.map((test) => [test.name, test.outcome, test.message])).toEqual([
      ["prefixed", "passed", undefined],
      ["unprefixed", "passed", undefined],
      ["neither", "passed", undefined],
    ])
  })

  it("prints nothing of a secret prop that still holds {{ }}, as written or from a plain answer, in the four sign-in blocks", async () => {
    const SECRET = "FAKESECRET1234{{x}}tail"
    const google = credentialTag("google")
    const aws = credentialTag("aws")
    const azure = credentialTag("azure")
    const git = credentialTag("git")
    const dir = runbook(
      [
        "# Secrets",
        '<Form id="ask">\n```yaml\n- name: answer\n  type: string\n```\n</Form>',
        `<${google} id="google" title="Google" oauthClientId="id" oauthClientSecret="${SECRET}" />`,
        `<${google} id="googleid" title="Google" oauthClientId="${SECRET}" oauthClientSecret="s" />`,
        `<${google} id="answered" title="Google" inputsId="ask" oauthClientId="id" oauthClientSecret="{{ .inputs.answer }}" />`,
        `<${aws} id="awsurl" title="AWS" ssoStartUrl="${SECRET}" />`,
        `<${aws} id="awsaccount" title="AWS" ssoAccountId="${SECRET}" ssoRoleName="Admin" />`,
        `<${aws} id="awsrole" title="AWS" ssoAccountId="111111111111" ssoRoleName="${SECRET}" />`,
        `<${azure} id="azure" title="Azure" tenantId="${SECRET}" />`,
        `<${git} id="git" title="Git" provider="github" oauthClientId="${SECRET}" />`,
      ].join("\n\n"),
      [
        "version: 1",
        "tests:",
        "  - name: secrets",
        "    inputs:",
        `      ask.answer: "${SECRET}"`,
        "    steps:",
        "      - block: ask",
        "        expect: success",
        ...[
          "google",
          "googleid",
          "answered",
          "awsurl",
          "awsaccount",
          "awsrole",
          "azure",
          "git",
        ].flatMap((block) => [`      - block: ${block}`, "        expect: fail"]),
      ].join("\n"),
    )
    const four = Object.fromEntries(
      [google, aws, azure, git].map((tag) => [tag, (blocks as Registry)[tag]!]),
    )
    const { stdout, stderr } = await runCliForTest(["test", dir, "--output", "json"], {
      registry: { ...REGISTRY, ...four },
      cwd: folder.path,
    })
    const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(`${JSON.stringify(test!.steps.slice(1))}${stderr}`).not.toContain("FAKESECRET")
    expect(
      test!.steps.slice(1).map(({ block, actual, message }) => [block, actual, message]),
    ).toEqual(
      [
        ["google", "oauthClientSecret"],
        ["googleid", "oauthClientId"],
        ["answered", "oauthClientSecret"],
        ["awsurl", "ssoStartUrl"],
        ["awsaccount", "ssoAccountId"],
        ["awsrole", "ssoRoleName"],
        ["azure", "tenantId"],
        ["git", "oauthClientId"],
      ].map(([block, prop]) => [
        block,
        "fail",
        `\`${prop}\` is refused once filled: it still holds {{ }} at character 15, which nothing fills in.`,
      ]),
    )
  })

  it("signs GitAuth in with its provider at face value, as the entry point does, beside the ones it is given", async () => {
    const { stdout } = await runCliForTest(["test", GIT_FIXTURE, "--output", "json"], {
      registry: blocks,
      cwd: folder.path,
    })
    const [found, unprefixed] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(found!.steps[0]).toMatchObject({ block: "github", actual: "success", passed: true })
    expect(unprefixed!.steps[0]).toMatchObject({ block: "github", actual: "skip", passed: true })
  })

  describe("a sign-in step", () => {
    const cloud: FakeScript = {
      ...FAKE_SCRIPT,
      prefix: "CLOUD",
      names: { token: "CLOUD_TOKEN", account: "CLOUD_ACCOUNT" },
      logins: [
        {
          token: "fake-key-0001",
          principal: "fake-key@example.com",
          kind: "user",
          targets: { account: "111111111111", role: "Admin" },
        },
      ],
    }
    const CLOUD = [
      "# Cloud",
      '<CloudLogin id="cloud" />',
      '<Script id="deploy" envFrom={["cloud"]} say={["deploying"]} />',
    ].join("\n\n")
    const skipThenBlocked = (env: string) =>
      [
        "version: 1",
        "tests:",
        "  - name: skips",
        ...(env === "" ? [] : ["    env:", `      ${env}`]),
        "    steps:",
        "      - block: cloud",
        "        expect: skip",
        "      - block: deploy",
        "        expect: blocked",
      ].join("\n")
    const runCloud = () =>
      runCliForTest(["test", "rb", "--output", "json"], {
        registry: REGISTRY,
        cwd: folder.path,
        credentialProviders: fakeCredentialProviders({ cloud }),
      })

    it("that expects skip fails when it finds a login, naming it and not its secret", async () => {
      runbook(CLOUD, skipThenBlocked("CLOUD_TOKEN: fake-key-0001"))
      const { code, stdout } = await runCloud()
      expect(code).toBe(1)
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(test!.outcome).toBe("failed")
      expect(test!.steps.map((step) => [step.block, step.expected, step.passed])).toEqual([
        ["cloud", "skip", false],
      ])
      const { message } = test!.steps[0]!
      expect(message).toContain("fake-key@example.com, from env.")
      expect(message).toEndWith(
        "Empty the variables it reads in the test's env, or expect success.",
      )
      expect(stdout).not.toContain("fake-key-0001")
    })

    it("that expects skip fails when its block signs in without asking, as one that pins its targets does, naming the login", async () => {
      runbook(
        CLOUD.replace(
          '<CloudLogin id="cloud" />',
          '<CloudLogin id="cloud" account="111111111111" role="Admin" />',
        ),
        skipThenBlocked("CLOUD_TOKEN: fake-key-0001"),
      )
      const { code, stdout } = await runCloud()
      expect(code).toBe(1)
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(test!.steps.map((step) => [step.block, step.actual, step.passed])).toEqual([
        ["cloud", "success", false],
      ])
      expect(test!.steps[0]!.message).toContain("It found a login: fake-key@example.com, from env.")
    })

    it("that expects skip passes when the login it found was refused, which counts as none, saying why", async () => {
      runbook(CLOUD, skipThenBlocked("CLOUD_TOKEN: fake-key-9999"))
      const { code, stdout } = await runCloud()
      expect(code).toBe(0)
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(
        test!.steps.map((step) => [step.block, step.actual, step.passed, step.message]),
      ).toEqual([
        [
          "cloud",
          "skip",
          true,
          "No login was found to sign in with. accessDenied: The token in env is not one the fake knows.",
        ],
        ["deploy", "blocked", true, "Waiting for cloud"],
      ])
    })

    it("that expects skip passes when it looked and found none, and the blocks that read it are blocked", async () => {
      runbook(CLOUD, skipThenBlocked(""))
      const { code, stdout } = await runCloud()
      expect(code).toBe(0)
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(
        test!.steps.map((step) => [step.block, step.actual, step.passed, step.message]),
      ).toEqual([
        ["cloud", "skip", true, "No login was found to sign in with."],
        ["deploy", "blocked", true, "Waiting for cloud"],
      ])
      expect(seen.runs).toBe(0)
    })

    it("fails, naming the provider's error, when the provider refuses the login it found once the step confirms it", async () => {
      runbook(
        CLOUD,
        skipThenBlocked("CLOUD_TOKEN: fake-key-0001").replace("expect: skip", "expect: success"),
      )
      const ended: unknown[] = []
      for (const [kind, message] of [
        ["accessDenied", "The key was revoked."],
        ["requirementNotMet", "The key lacks the Admin role."],
        ["timedOut", "The cloud did not answer."],
      ] as const) {
        const { stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
          registry: REGISTRY,
          cwd: folder.path,
          credentialProviders: fakeCredentialProviders({
            cloud: { ...cloud, refuse: { env: { kind, message } } },
          }),
        })
        const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
        ended.push(test!.steps.map((step) => [step.block, step.actual, step.message]))
      }
      expect(ended).toEqual([
        [["cloud", "fail", "Expected success, got fail: accessDenied: The key was revoked."]],
        [
          [
            "cloud",
            "fail",
            "Expected success, got fail: requirementNotMet: The key lacks the Admin role.",
          ],
        ],
        [["cloud", "fail", "Expected success, got fail: timedOut: The cloud did not answer."]],
      ])
    })

    it("fails with a page of the provider's words, labelled and marked, when the login it found lacks what the block requires", async () => {
      runbook(CLOUD, skipThenBlocked("").replace("expect: skip", "expect: success"))
      const words = `\x1b[31m${"x".repeat(1_048_000 - 5)}`
      const note = "… cut here: the provider's text is 1,048,000 characters long."
      const { stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
        registry: REGISTRY,
        cwd: folder.path,
        credentialProviders: fakeCredentialProviders({
          cloud: { ...cloud, refuse: { detect: { kind: "requirementNotMet", message: words } } },
        }),
      })
      const [step] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps
      expect([step?.block, step?.actual, step?.message]).toEqual([
        "cloud",
        "fail",
        `Expected success, got fail: requirementNotMet: The signed-in identity does not hold what the block requires. The provider said: [U+001B][31m${"x".repeat(2_000 - note.length - 5)}${note}`,
      ])
    })

    it("marks each invisible character of a refused login's error in the step's message", async () => {
      runbook(CLOUD, skipThenBlocked("").replace("expect: skip", "expect: success"))
      const { stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
        registry: REGISTRY,
        cwd: folder.path,
        credentialProviders: fakeCredentialProviders({
          cloud: {
            ...cloud,
            refuse: { detect: { kind: "accessDenied", message: "\x1b[2JNo \u202eesrever." } },
          },
        }),
      })
      const [step] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps
      expect(step?.message).toBe(
        "Expected success, got skip: No login was found to sign in with. accessDenied: [U+001B][2JNo [U+202E]esrever.",
      )
    })

    it("names a found login's principal cut to a page, each invisible character marked, in the JSON and the text report", async () => {
      const principal = `\x1b[2J\u202e${"x".repeat(1_000_000)}`
      const hostile: FakeScript = { ...cloud, logins: [{ ...cloud.logins[0]!, principal }] }
      runbook(CLOUD, skipThenBlocked("CLOUD_TOKEN: fake-key-0001"))
      const options = {
        registry: REGISTRY,
        cwd: folder.path,
        credentialProviders: fakeCredentialProviders({ cloud: hostile }),
      }
      const json = await runCliForTest(["test", "rb", "--output", "json"], options)
      const [step] = decodeReport(JSON.parse(json.stdout)).runbooks[0]!.tests[0]!.steps
      const note = "… cut here: the provider's text is 1,000,005 characters long."
      expect(step?.message).toEndWith(
        `It found a login: [U+001B][2J[U+202E]${"x".repeat(2_000 - note.length - 5)}${note}, from env. Empty the variables it reads in the test's env, or expect success.`,
      )
      const text = await runCliForTest(["test", "rb"], options)
      expect(text.stdout).toContain("It found a login: [U+001B][2J[U+202E]xxx")
      expect(text.stdout).not.toContain("\x1b")
      expect(text.stdout).not.toContain("\u202e")
      expect(text.stdout.length).toBeLessThan(10_000)
    })

    it("names a found login's source cut to a page, each invisible character marked, in the JSON and the text report", async () => {
      const escape = String.fromCodePoint(0x1b)
      const override = String.fromCodePoint(0x202e)
      const source = `${escape}[2J${override}${"x".repeat(1_000_000)}`
      runbook(CLOUD, skipThenBlocked("CLOUD_TOKEN: fake-key-0001"))
      const options = {
        registry: REGISTRY,
        cwd: folder.path,
        credentialProviders: Layer.effect(
          CredentialProviders,
          Effect.gen(function* () {
            const providers = yield* CredentialProviders
            return CredentialProviders.of({
              open: (name, config) =>
                Effect.map(providers.open(name, config), (provider) => ({
                  ...provider,
                  detect: (sources, constraints) =>
                    Effect.map(
                      provider.detect(sources, constraints),
                      Option.map((found) => ({ ...found, source })),
                    ),
                })),
            })
          }),
        ).pipe(Layer.provide(fakeCredentialProviders({ cloud }))),
      }
      const json = await runCliForTest(["test", "rb", "--output", "json"], options)
      const [step] = decodeReport(JSON.parse(json.stdout)).runbooks[0]!.tests[0]!.steps
      const note = "… cut here: the provider's text is 1,000,005 characters long."
      expect(step?.message).toEndWith(
        `It found a login: fake-key@example.com, from [U+001B][2J[U+202E]${"x".repeat(2_000 - note.length - 5)}${note}. Empty the variables it reads in the test's env, or expect success.`,
      )
      const text = await runCliForTest(["test", "rb"], options)
      expect(text.stdout).toContain("from [U+001B][2J[U+202E]xxx")
      expect(text.stdout).not.toContain(escape)
      expect(text.stdout).not.toContain(override)
      expect(text.stdout.length).toBeLessThan(10_000)
    })

    describe("whose provider's error quotes a value of the block's environment", () => {
      const SECRET = "fake-secret-0042"
      const signsIn = (env: Readonly<Record<string, string>>) =>
        [
          "version: 1",
          "tests:",
          "  - name: signs in",
          ...(Object.keys(env).length === 0
            ? []
            : [
                "    env:",
                ...Object.entries(env).map(([name, value]) => `      ${name}: ${value}`),
              ]),
          "    steps:",
          "      - block: cloud",
        ].join("\n")
      const printed = async (
        refuse: NonNullable<FakeScript["refuse"]>,
        env: Readonly<Record<string, string>> = {},
      ) => {
        const run = (args: ReadonlyArray<string>) =>
          runCliForTest(["test", "rb", ...args], {
            registry: REGISTRY,
            cwd: folder.path,
            env,
            credentialProviders: fakeCredentialProviders({ cloud: { ...cloud, refuse } }),
          })
        const text = await run(["--verbose"])
        const json = await run(["--output", "json"])
        const junit = await run(["--output", "junit"])
        const filed = await run(["--output", "junit", "--output-file", "report.xml"])
        return {
          message: decodeReport(JSON.parse(json.stdout)).runbooks[0]!.tests[0]!.steps[0]!.message,
          reports: {
            text: text.stdout,
            json: json.stdout,
            junit: junit.stdout,
            "--output-file": readFileSync(path.join(folder.path, "report.xml"), "utf8"),
          },
          stderr: [text, json, junit, filed].map((ran) => ran.stderr).join("\n"),
        }
      }

      for (const { ends, name, refuse, testEnv, processEnv, secret, message } of [
        {
          ends: "signed out, which the step reads as skip",
          name: "CLOUD_TOKEN, a name with a secret word",
          refuse: {
            detect: {
              kind: "accessDenied",
              message: `The token ${SECRET} is not one the cloud knows.`,
            },
          },
          testEnv: { CLOUD_TOKEN: SECRET },
          processEnv: {},
          secret: SECRET,
          message:
            "Expected success, got skip: No login was found to sign in with. accessDenied: The token [REDACTED] is not one the cloud knows.",
        },
        {
          ends: "failed, which the step reads as fail",
          name: "CLOUD_SECRET, a name with a secret word",
          refuse: {
            detect: {
              kind: "toolMissing",
              message: `The cloud CLI that reads ${SECRET} is missing.`,
            },
          },
          testEnv: { CLOUD_SECRET: SECRET },
          processEnv: {},
          secret: SECRET,
          message:
            "Expected success, got fail: toolMissing: The cloud CLI that reads [REDACTED] is missing.",
        },
        {
          ends: "signed out once the step confirms its login, which the step reads as fail",
          name: "CLOUD_TOKEN, a name with a secret word",
          refuse: { env: { kind: "accessDenied", message: "The key fake-key-0001 was revoked." } },
          testEnv: { CLOUD_TOKEN: "fake-key-0001" },
          processEnv: {},
          secret: "fake-key-0001",
          message: "Expected success, got fail: accessDenied: The key [REDACTED] was revoked.",
        },
        {
          ends: "signed out by a value of the environment runbooks test started in",
          name: "DEPLOY_API_KEY, a name with a secret word",
          refuse: {
            detect: {
              kind: "accessDenied",
              message: `The key ${SECRET} is not one the cloud knows.`,
            },
          },
          testEnv: {},
          processEnv: { DEPLOY_API_KEY: SECRET },
          secret: SECRET,
          message:
            "Expected success, got skip: No login was found to sign in with. accessDenied: The key [REDACTED] is not one the cloud knows.",
        },
        {
          ends: "signed out, quoting a value another sign-in block's variable holds",
          name: "GITHUB_TOKEN, which GitLogin reads and the cloud's provider doesn't get",
          refuse: {
            detect: {
              kind: "accessDenied",
              message: `The token ${SECRET} is not one the cloud knows.`,
            },
          },
          testEnv: { GITHUB_TOKEN: SECRET },
          processEnv: {},
          secret: SECRET,
          message:
            "Expected success, got skip: No login was found to sign in with. accessDenied: The token [REDACTED] is not one the cloud knows.",
        },
      ] satisfies ReadonlyArray<{
        readonly ends: string
        readonly name: string
        readonly refuse: NonNullable<FakeScript["refuse"]>
        readonly testEnv: Readonly<Record<string, string>>
        readonly processEnv: Readonly<Record<string, string>>
        readonly secret: string
        readonly message: string
      }>)
        it(`prints no value of ${name} in any report when the block ends ${ends}`, async () => {
          runbook(CLOUD, signsIn(testEnv))
          const run = await printed(refuse, processEnv)
          expect(run.message).toBe(message)
          expect(
            Object.entries(run.reports).map(([format, report]) => [
              format,
              report.includes("[REDACTED]"),
              report.includes(secret),
            ]),
          ).toEqual([
            ["text", true, false],
            ["json", true, false],
            ["junit", true, false],
            ["--output-file", true, false],
          ])
          expect(run.stderr).not.toContain(secret)
        })

      it("redacts a secret's value of 8 characters or more, whole when it holds a shorter one, and prints a shorter one and every other value, the block's account among them", async () => {
        runbook(
          CLOUD,
          // CLOUD_PASS, which SECRET starts with, comes first.
          signsIn({
            CLOUD_PASS: "fake-sec",
            CLOUD_TOKEN: SECRET,
            CLOUD_SESSION: "sess-07",
            CLOUD_ACCOUNT: "acct-123456789012",
            CLOUD_REGION: "us-east-1",
            CLOUD_CLI: "/opt/cloud/bin/cloud",
          }),
        )
        const run = await printed(
          {
            detect: {
              kind: "accessDenied",
              message: `The cloud refused ${SECRET} (session sess-07) for account acct-123456789012 in us-east-1, with /opt/cloud/bin/cloud and /home/runner/.cloud.`,
            },
          },
          { CLOUD_CONFIG_DIR: "/home/runner/.cloud" },
        )
        expect(run.message).toBe(
          "Expected success, got skip: No login was found to sign in with. accessDenied: The cloud refused [REDACTED] (session sess-07) for account acct-123456789012 in us-east-1, with /opt/cloud/bin/cloud and /home/runner/.cloud.",
        )
      })
    })

    // A page cut before GITHUB_TOKEN's value is taken out would keep the head of a value the cut falls inside.
    describe("whose provider's words quote a secret of the test's environment that its provider doesn't run with", () => {
      // No other text the run prints starts as it does: the fake login is fake-key@example.com.
      const OTHER = "zqxw-fake-other-secret-0042"
      const heads = Array.from({ length: OTHER.length - 3 }, (_, at) => OTHER.slice(0, at + 4))
      const leaksIn = (text: string) => heads.some((head) => text.includes(head))
      const pad = "b".repeat(1_000_000)
      const changed = (
        change: (
          provider: Effect.Success<ReturnType<CredentialProviders["Service"]["open"]>>,
          config: Parameters<CredentialProviders["Service"]["open"]>[1],
        ) => Effect.Success<ReturnType<CredentialProviders["Service"]["open"]>>,
      ) =>
        Layer.effect(
          CredentialProviders,
          Effect.gen(function* () {
            const providers = yield* CredentialProviders
            return CredentialProviders.of({
              open: (name, config) =>
                Effect.map(providers.open(name, config), (provider) => change(provider, config)),
            })
          }),
        ).pipe(Layer.provide(fakeCredentialProviders({ cloud })))

      it("prints no part of it in a step's message wherever the page's cut falls in it", async () => {
        // The cut falls near 1,938: the value starts at each place from 1,900 to 1,960.
        const places = Array.from({ length: 61 }, (_, at) => 1_900 + at)
        runbook(
          CLOUD,
          [
            "version: 1",
            "tests:",
            ...places.flatMap((at) => [
              `  - name: at ${at}`,
              "    env:",
              `      GITHUB_TOKEN: ${OTHER}`,
              `      REFUSED_AT: "${at}"`,
              "    steps:",
              "      - block: cloud",
              "        expect: skip",
            ]),
          ].join("\n"),
        )
        const refusing = changed((provider, config) => {
          const at = config.environment.get("REFUSED_AT")
          const words = `${"a".repeat(Number(at === undefined ? 0 : Redacted.value(at)))}${OTHER}${pad}`
          return {
            ...provider,
            detect: () =>
              Effect.fail(new CredentialError({ kind: "accessDenied", message: words })),
          }
        })
        const { stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
          registry: REGISTRY,
          cwd: folder.path,
          credentialProviders: refusing,
        })
        const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
        expect(tests.map((test) => test.name)).toEqual(places.map((at) => `at ${at}`))
        expect(
          tests.flatMap((test) => (leaksIn(test.steps[0]?.message ?? "") ? [test.name] : [])),
        ).toEqual([])
        // Taken out, not only cut off: placed first, it is redacted whole inside the page.
        expect(tests[0]!.steps[0]!.message).toContain(`${"a".repeat(1_900)}[REDACTED]b`)
        expect(leaksIn(stdout)).toBe(false)
      })

      it("prints no part of it in the message of a run its sign-in block could not give its credentials", async () => {
        runbook(
          CLOUD,
          [
            "version: 1",
            "tests:",
            "  - name: deploys",
            "    env:",
            "      CLOUD_TOKEN: fake-key-0001",
            `      GITHUB_TOKEN: ${OTHER}`,
            "    steps:",
            "      - block: cloud",
            "      - block: deploy",
          ].join("\n"),
        )
        const words = `The cloud refused ${OTHER} ${pad}`
        let envCalls = 0
        const failing = changed((provider) => ({
          ...provider,
          env: Effect.suspend(() =>
            (envCalls += 1) === 1
              ? provider.env
              : Effect.fail(new CredentialError({ kind: "network", message: words })),
          ),
        }))
        const run = (args: ReadonlyArray<string>) =>
          runCliForTest(["test", "rb", ...args], {
            registry: REGISTRY,
            cwd: folder.path,
            credentialProviders: failing,
          })
        const json = await run(["--output", "json"])
        envCalls = 0
        const text = await run(["--verbose"])
        const [test] = decodeReport(JSON.parse(json.stdout)).runbooks[0]!.tests
        expect(test!.steps.map((step) => [step.block, step.actual])).toEqual([
          ["cloud", "success"],
          ["deploy", "fail"],
        ])
        expect(test!.steps[1]!.message).toStartWith(
          "Expected success, got fail: cloud could not give the run its credentials: The cloud refused [REDACTED] b",
        )
        expect([json.stdout, json.stderr, text.stdout, text.stderr].map(leaksIn)).toEqual([
          false,
          false,
          false,
          false,
        ])
      })
    })

    it("whose block starts over waits for it to look again", async () => {
      runbook(
        [
          "# Cloud",
          '<Form id="cfg">\n```yaml\n- name: account\n  type: string\n  default: "000000000000"\n```\n</Form>',
          '<CloudLogin id="cloud" inputsId="cfg" account="{{ .inputs.account }}" />',
          '<Script id="deploy" envFrom={["cloud"]} say={["deploying"]} />',
        ].join("\n\n"),
        [
          "version: 1",
          "tests:",
          ...[
            ["its account", "111111111111", "success", "success"],
            ["another account", "222222222222", "skip", "blocked"],
          ].flatMap(([name, account, cloudExpects, deployExpects]) => [
            `  - name: ${name}`,
            "    inputs:",
            `      cfg.account: "${account}"`,
            "    env:",
            "      CLOUD_TOKEN: fake-key-0001",
            "    steps:",
            "      - block: cfg",
            "      - block: cloud",
            `        expect: ${cloudExpects}`,
            "      - block: deploy",
            `        expect: ${deployExpects}`,
          ]),
        ].join("\n"),
      )
      const { code, stdout } = await runCloud()
      const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(tests.map((test) => [test.name, test.outcome, test.message])).toEqual([
        ["its account", "passed", undefined],
        ["another account", "passed", undefined],
      ])
      expect(code).toBe(0)
    })

    const PUSH = `${CLOUD}\n\n<Push id="publish" envFrom={["cloud"]} say={["pushing"]} />`
    const blockedPush = (env: string, publishExpects: "blocked" | "ready" = "blocked") =>
      [
        "version: 1",
        "tests:",
        "  - name: waits",
        ...(env === "" ? [] : ["    env:", `      ${env}`]),
        "    steps:",
        "      - block: cloud",
        `        expect: ${env === "" ? "skip" : "success"}`,
        "      - block: publish",
        `        expect: ${publishExpects}`,
      ].join("\n")
    const runPush = () =>
      runCliForTest(["test", "rb", "--output", "json"], {
        registry: { ...REGISTRY, Push: { ...script, name: "Push", effects: ["process", "push"] } },
        cwd: folder.path,
        credentialProviders: fakeCredentialProviders({ cloud }),
      })
    const LOGIN = "CLOUD_TOKEN: fake-key-0001"

    it("that finds no login leaves an external block that reads it blocked, which a step can expect, and never runs it", async () => {
      runbook(PUSH, blockedPush(""))
      const { code, stdout } = await runPush()
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(
        test!.steps.map((step) => [step.block, step.actual, step.passed, step.message]),
      ).toEqual([
        ["cloud", "skip", true, "No login was found to sign in with."],
        ["publish", "blocked", true, "Waiting for cloud"],
      ])
      expect(code).toBe(0)
      expect(seen.runs).toBe(0)
    })

    it("that signs in fails an external block's step that expects blocked when it is ready, and doesn't run it either", async () => {
      runbook(PUSH, blockedPush(LOGIN))
      const { code, stdout } = await runPush()
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(test!.steps.map((step) => [step.block, step.actual, step.passed])).toEqual([
        ["cloud", "success", true],
        ["publish", "ready", false],
      ])
      expect(code).toBe(1)
      expect(seen.runs).toBe(0)
    })

    it("checks that an external block would run, its sign-in signed in, and never runs it", async () => {
      runbook(PUSH, blockedPush(LOGIN, "ready"))
      const { code, stdout } = await runPush()
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(
        test!.steps.map((step) => [step.block, step.expected, step.actual, step.passed]),
      ).toEqual([
        ["cloud", "success", "success", true],
        ["publish", "ready", "ready", true],
      ])
      expect(test!.outcome).toBe("passed")
      expect(code).toBe(0)
      expect(seen.runs).toBe(0)
    })

    it("fails an external block's ready step that waits, naming what it waits for, and doesn't run it", async () => {
      runbook(PUSH, blockedPush("", "ready"))
      const { code, stdout } = await runPush()
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(
        test!.steps.map((step) => [
          step.block,
          step.expected,
          step.actual,
          step.passed,
          step.message,
        ]),
      ).toEqual([
        ["cloud", "skip", "skip", true, "No login was found to sign in with."],
        ["publish", "ready", "blocked", false, "Expected ready, got blocked: Waiting for cloud"],
      ])
      expect(code).toBe(1)
      expect(seen.runs).toBe(0)
    })

    it("fails an external block's ready step while a block it reads hasn't run, or a value it reads is empty", async () => {
      runbook(
        [
          "# Publish",
          '<Form id="config">\n```yaml\n- name: tag\n  type: string\n```\n</Form>',
          '<Script id="build" say={["building"]} />',
          '<Push id="publish" dependsOn={["build"]} inputsId="config" env={{ TAG: "{{ .inputs.tag }}" }} />',
        ].join("\n\n"),
        [
          "version: 1",
          "tests:",
          ...(
            [
              ["nothing ran", []],
              ["built", ["build"]],
            ] as const
          ).flatMap(([name, before]) => [
            `  - name: ${name}`,
            "    steps:",
            ...before.map((block) => `      - block: ${block}`),
            "      - block: publish",
            "        expect: ready",
          ]),
          "  - name: given",
          "    inputs:",
          "      config.tag: v1",
          "    steps:",
          "      - block: build",
          "      - block: publish",
          "        expect: ready",
        ].join("\n"),
      )
      const { code, stdout } = await runPush()
      const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(tests.map((test) => [test.name, test.outcome, test.steps.at(-1)?.message])).toEqual([
        [
          "nothing ran",
          "failed",
          "Expected ready, got blocked: Waiting for build, a value for tag in config",
        ],
        ["built", "failed", "Expected ready, got blocked: Waiting for a value for tag in config"],
        ["given", "passed", undefined],
      ])
      expect(code).toBe(1)
      expect(seen.runs).toBe(2)
    })

    it("fails an external block's ready step while it is hidden, naming when it shows", async () => {
      runbook(
        [
          "# Publish",
          '<Script id="check" say={["checking"]} />',
          '<Push id="publish" showWhenBlock={{ id: "check", status: "fail" }} />',
        ].join("\n\n"),
        [
          "version: 1",
          "tests:",
          "  - name: hidden",
          "    steps:",
          "      - block: check",
          "      - block: publish",
          "        expect: ready",
        ].join("\n"),
      )
      const { code, stdout } = await runPush()
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(test!.steps.map((step) => [step.block, step.actual, step.passed])).toEqual([
        ["check", "success", true],
        ["publish", "hidden", false],
      ])
      expect(test!.steps[1]!.message).toStartWith("Expected ready, got hidden: It shows only when ")
      expect(code).toBe(1)
      expect(seen.runs).toBe(1)
    })

    it("fails an external block's ready step while its own form needs input, which nothing else keeps it from", async () => {
      runbook(
        '# Publish\n\n<Push id="publish" />',
        [
          "version: 1",
          "tests:",
          "  - name: untitled",
          "    steps:",
          "      - block: publish",
          "        expect: ready",
          "  - name: titled",
          "    inputs:",
          "      publish.title: Add the VPC",
          "    steps:",
          "      - block: publish",
          "        expect: ready",
        ].join("\n"),
      )
      const titled = toyFormSpec([{ name: "title", type: "string", required: true }])
      const { code, stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
        registry: {
          ...REGISTRY,
          Push: {
            ...script,
            name: "Push",
            effects: ["process", "push"],
            fields: () => Effect.succeed(titled),
          },
        },
        cwd: folder.path,
      })
      const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(
        tests.map((test) => [
          test.name,
          test.outcome,
          test.steps[0]!.actual,
          test.steps[0]!.message,
        ]),
      ).toEqual([
        ["untitled", "failed", "fail", "Expected ready, got fail: Needs input: title"],
        ["titled", "passed", "ready", undefined],
      ])
      expect(code).toBe(1)
      expect(seen.runs).toBe(0)
    })
  })

  it("doesn't run a block that isn't a sign-in block for a skip step", async () => {
    runbook(
      '# Deploy\n\n<Script id="deploy" say={["deploying"]} exit={1} />\n',
      "version: 1\ntests:\n  - name: skips\n    steps:\n      - block: deploy\n        expect: skip\n",
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(0)
    const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(test!.steps.map((step) => [step.block, step.actual, step.passed])).toEqual([
      ["deploy", "skip", true],
    ])
    expect(seen.runs).toBe(0)
  })

  it("fails every test case of a runbook that does not open, and lists its errors", async () => {
    runbook("# Bad\n\n<Nope />\n", DEPLOY_TEST)
    const { code, stdout } = await runTest(["rb"])
    expect(code).toBe(1)
    expect(stdout).toContain("rb/runbook.mdx:3:1: error unknownBlock")
    expect(stdout).toContain("✗ deploys")
    expect(stdout).toContain("The runbook does not open")
  })

  it("lists the errors of a block no step runs, and passes a case that has a config_error step for each block that has one", async () => {
    runbook(
      [
        "# Misconfigured",
        '<Script id="fine" say={["fine"]} />',
        '<Script id="broken" exit="one" />',
        '<Script id="unrun" exit="two" />',
      ].join("\n\n"),
      `version: 1
tests:
  - name: fine and two errors
    steps:
      - block: fine
      - block: broken
        expect: config_error
      - block: unrun
        expect: config_error
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(0)
    const [runbookReport] = decodeReport(JSON.parse(stdout)).runbooks
    expect(runbookReport!.errors.map((error) => [error.code, error.location.block?.id])).toEqual([
      ["badProp", "broken"],
      ["badProp", "unrun"],
    ])
    expect(runbookReport!.tests.map((test) => test.outcome)).toEqual(["passed"])
    expect(seen.runs).toBe(1)
    const text = await runTest(["rb"])
    expect(text.code).toBe(0)
    expect(text.stdout).toMatch(/^ {2}rb\/runbook\.mdx:\d+:\d+: error badProp/m)
  })

  describe("a runbook with configuration errors", () => {
    const MISCONFIGURED = [
      "# Misconfigured",
      '<Script id="fine" say={["fine"]} />',
      '<Script id="twice" say={["one"]} />',
      '<Script id="twice" say={["two"]} />',
      '<Script id="broken" exit="one" />',
    ].join("\n\n")

    it("fails a test case with no config_error step before any block runs, naming each error as the window lists it", async () => {
      runbook(
        MISCONFIGURED,
        `version: 1
tests:
  - name: fine only
    steps:
      - block: fine
  - name: every block
`,
      )
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      expect(code).toBe(1)
      const [runbookReport] = decodeReport(JSON.parse(stdout)).runbooks
      const [twice, broken] = runbookReport!.errors
      expect(runbookReport!.tests.map((test) => [test.name, test.outcome, test.steps])).toEqual([
        ["fine only", "failed", []],
        ["every block", "failed", []],
      ])
      const [first, next] = runbookReport!.tests
      expect(first!.message).toStartWith("The runbook has 2 configuration errors")
      expect(first!.message).toContain(`\n[Script] Line 7: ${twice!.message}`)
      expect(first!.message).toContain(`\n[Script] Line 9: ${broken!.message}`)
      expect(next!.message).toStartWith("The runbook has the same 2 configuration errors")
      expect(next!.message).not.toContain("\n")
      expect(seen.runs).toBe(0)
      const text = await runTest(["rb"])
      expect(text.code).toBe(1)
      expect(text.stdout).toContain("✗ fine only")
      expect(text.stdout).toContain("Results: 0 passed, 2 failed")
    })

    const ENGINE_ONLY = [
      "# Engine",
      '<Script id="fine" say={["fine"]} />',
      [
        '<Publisher id="pick" outputs={{ PATH: "missing" }}>',
        "```yaml",
        "- name: path",
        "  type: string",
        "```",
        "</Publisher>",
      ].join("\n"),
    ].join("\n\n")
    const ENGINE_ONLY_ERROR =
      'The output "PATH" carries the field "missing", which the form does not have. Its fields: path.'

    it("fails a test case with no config_error step on an error only the engine finds, which the parser doesn't", async () => {
      runbook(
        ENGINE_ONLY,
        `version: 1
tests:
  - name: fine only
    steps:
      - block: fine
`,
      )
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      expect(code).toBe(1)
      const [fineOnly] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(fineOnly).toMatchObject({ outcome: "failed", steps: [] })
      expect(fineOnly!.message).toStartWith("The runbook has 1 configuration error")
      expect(fineOnly!.message).toContain(`\n[Publisher] Line 5: ${ENGINE_ONLY_ERROR}`)
      expect(seen.runs).toBe(0)
    })

    it("reports an error only the engine finds as it does the parser's: in the runbook's errors, and under its name", async () => {
      runbook(
        ENGINE_ONLY,
        `version: 1
tests:
  - name: expects it
    steps:
      - block: fine
      - block: pick
        expect: config_error
        error_contains: which the form does not have
`,
      )
      const json = await runTest(["rb", "--output", "json"])
      expect(json.code).toBe(0)
      const [runbookReport] = decodeReport(JSON.parse(json.stdout)).runbooks
      expect(runbookReport!.errors.map((found) => [found.code, found.message])).toEqual([
        ["badProp", ENGINE_ONLY_ERROR],
      ])
      expect(runbookReport!.tests.map((test) => test.outcome)).toEqual(["passed"])
      const text = await runTest(["rb"])
      expect(text.stdout).toMatch(
        new RegExp(`^ {2}rb/runbook\\.mdx:\\d+:\\d+: error badProp: ${ENGINE_ONLY_ERROR}`, "m"),
      )
    })

    it("passes a test case of a runbook that has warnings and no errors", async () => {
      runbook(
        '# Warned\n\n<Script id="fine" say={["fine"]} bogus="x" />\n',
        "version: 1\ntests:\n  - name: fine\n    steps:\n      - block: fine\n",
      )
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      const report = decodeReport(JSON.parse(stdout))
      expect(report.runbooks[0]!.warnings.map((warning) => warning.code)).toEqual(["unknownProp"])
      expect(report.summary.warnings).toBe(1)
      expect(report.runbooks[0]!.errors).toEqual([])
      expect(report.runbooks[0]!.tests.map((test) => test.outcome)).toEqual(["passed"])
      expect(code).toBe(0)
    })

    it("keeps its report to a bound, however many blocks are broken and test cases fail on them", async () => {
      const broken = 3 * MAX_ERRORS
      const cases = 5
      runbook(
        [
          "# Broken",
          ...Array.from({ length: broken }, (_, index) => `<Script id="b${index}" exit="x" />`),
        ].join("\n\n"),
        `version: 1\ntests:\n${Array.from({ length: cases }, (_, index) => `  - name: case-${index}\n    steps:\n      - block: b0\n`).join("")}`,
      )
      const { code, stdout } = await runTest(["rb"])
      expect(code).toBe(1)
      expect(stdout).toContain(`Results: 0 passed, ${cases} failed`)
      // 316 lines and 19,386 bytes as measured; 720 lines when each case lists the errors again.
      expect(stdout.split("\n").length).toBeLessThan(320)
      expect(Buffer.byteLength(stdout)).toBeLessThan(21_000)
      expect(stdout.match(/^ {2}rb\/runbook\.mdx:\d+:\d+: error /gm)).toHaveLength(MAX_ERRORS + 1)
      expect(stdout.match(/^ {4}\[Script\] /gm)).toHaveLength(MAX_ERRORS + 1)
      const failures = (words: string) =>
        stdout.split(`\n    Error: The runbook has ${words} configuration errors`).length - 1
      expect(failures(`${broken}`)).toBe(1)
      expect(failures(`the same ${broken}`)).toBe(cases - 1)
      expect(stdout).toContain(
        `And ${broken - MAX_ERRORS} more errors from here on, not listed one by one.\n`,
      )
    })

    it("passes a test case that has a config_error step for each block with an error, judged by its steps", async () => {
      runbook(
        [
          "# Misconfigured",
          '<Script id="fine" say={["fine"]} />',
          '<Script id="broken" exit="one" />',
        ].join("\n\n"),
        `version: 1
tests:
  - name: expects an error
    steps:
      - block: fine
      - block: broken
        expect: config_error
        error_contains: EXIT
  - name: expects the wrong error
    steps:
      - block: broken
        expect: config_error
        error_contains: no such file
`,
      )
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      expect(code).toBe(1)
      const [expects, wrong] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(expects!.outcome).toBe("passed")
      expect(expects!.steps.map((step) => [step.block, step.actual, step.passed])).toEqual([
        ["fine", "success", true],
        ["broken", "config_error", true],
      ])
      expect(wrong!.outcome).toBe("failed")
      expect(wrong!.message).toContain('No configuration error contains "no such file"')
      expect(seen.runs).toBe(1)
    })

    it("reads the errors of every block with the id for error_contains, though the first block has an error of its own", async () => {
      runbook(
        [
          "# Twice, and the first is broken",
          '<Script id="twice" exit="one" />',
          '<Script id="twice" say={["two"]} />',
        ].join("\n\n"),
        `version: 1
tests:
  - name: the later block's error
    steps:
      - block: twice
        expect: config_error
        error_contains: already has the id
  - name: the first block's error
    steps:
      - block: twice
        expect: config_error
        error_contains: exit
  - name: an error no block has
    steps:
      - block: twice
        expect: config_error
        error_contains: no such error
`,
      )
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      expect(code).toBe(1)
      const [runbookReport] = decodeReport(JSON.parse(stdout)).runbooks
      expect(runbookReport!.errors.map((error) => error.code)).toEqual(["badProp", "duplicateId"])
      expect(runbookReport!.tests.map((test) => test.outcome)).toEqual([
        "passed",
        "passed",
        "failed",
      ])
      expect(runbookReport!.tests[2]!.message).toContain(
        'No configuration error contains "no such error"',
      )
    })

    it("passes a config_error step that names an id a later block repeats, on the later block's error and without running the first", async () => {
      runbook(
        [
          "# Twice",
          '<Script id="twice" say={["one"]} />',
          '<Script id="twice" say={["two"]} />',
        ].join("\n\n"),
        `version: 1
tests:
  - name: expects the duplicate
    steps:
      - block: twice
        expect: config_error
        error_contains: already has the id
  - name: runs the first and expects the duplicate
    steps:
      - block: twice
      - block: twice
        expect: config_error
  - name: expects no error
    steps:
      - block: twice
`,
      )
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      expect(code).toBe(1)
      const [runbookReport] = decodeReport(JSON.parse(stdout)).runbooks
      expect(runbookReport!.errors.map((error) => error.code)).toEqual(["duplicateId"])
      const [expects, runs, none] = runbookReport!.tests
      expect(expects!.outcome).toBe("passed")
      expect(expects!.steps.map((step) => [step.block, step.actual, step.passed])).toEqual([
        ["twice", "config_error", true],
      ])
      expect(runs!.steps.map((step) => [step.block, step.actual, step.passed])).toEqual([
        ["twice", "success", true],
        ["twice", "config_error", true],
      ])
      expect(none!.outcome).toBe("failed")
      expect(seen.runs).toBe(1)
    })

    describe("a config_error step expects only the errors of the blocks it names", () => {
      const TWO_BROKEN = [
        "# Two broken",
        '<Script id="fine" say={["fine"]} />',
        '<Script id="first" exit="one" />',
        '<Script id="second" exit="two" />',
      ].join("\n\n")

      it("fails a test case that names one block with an error and not the other, before any block runs, listing the one it leaves out", async () => {
        runbook(
          TWO_BROKEN,
          `version: 1
tests:
  - name: first only
    steps:
      - block: fine
      - block: first
        expect: config_error
  - name: first only again
    steps:
      - block: first
        expect: config_error
  - name: second only
    steps:
      - block: second
        expect: config_error
  - name: both
    steps:
      - block: first
        expect: config_error
      - block: second
        expect: config_error
`,
        )
        const { code, stdout } = await runTest(["rb", "--output", "json"])
        expect(code).toBe(1)
        const [runbookReport] = decodeReport(JSON.parse(stdout)).runbooks
        const [first, second] = runbookReport!.errors
        expect([first!.location.span.start.line, second!.location.span.start.line]).toEqual([5, 7])
        expect(runbookReport!.tests.map((test) => [test.name, test.outcome])).toEqual([
          ["first only", "failed"],
          ["first only again", "failed"],
          ["second only", "failed"],
          ["both", "passed"],
        ])
        const [firstOnly, again, secondOnly, both] = runbookReport!.tests
        expect(firstOnly!.steps).toEqual([])
        expect(firstOnly!.message).toStartWith("The runbook has 1 configuration error")
        expect(firstOnly!.message).toContain(`\n[Script] Line 7: ${second!.message}`)
        expect(firstOnly!.message).not.toContain("Line 5:")
        expect(again!.message).toStartWith("The runbook has the same 1 configuration error")
        expect(again!.message).not.toContain("\n")
        expect(secondOnly!.message).toStartWith("The runbook has 1 configuration error")
        expect(secondOnly!.message).toContain(`\n[Script] Line 5: ${first!.message}`)
        expect(both!.steps.map((step) => [step.block, step.passed])).toEqual([
          ["first", true],
          ["second", true],
        ])
        expect(seen.runs).toBe(0)
      })

      it("fails a test case that has a config_error step for a block that has none, on the errors of the blocks that do", async () => {
        runbook(
          TWO_BROKEN,
          `version: 1
tests:
  - name: names the wrong block
    steps:
      - block: fine
        expect: config_error
`,
        )
        const { code, stdout } = await runTest(["rb", "--output", "json"])
        expect(code).toBe(1)
        const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
        expect(test!.steps).toEqual([])
        expect(test!.message).toStartWith("The runbook has 2 configuration errors")
        expect(seen.runs).toBe(0)
      })

      it("says a later test case has the same errors when it leaves out the same ones, whichever blocks its steps name", async () => {
        runbook(
          TWO_BROKEN,
          `version: 1
tests:
  - name: names nothing
    steps:
      - block: fine
  - name: names a block with no error
    steps:
      - block: fine
        expect: config_error
  - name: names it twice, and runs it
    steps:
      - block: fine
        expect: config_error
      - block: fine
        expect: config_error
      - block: fine
`,
        )
        const { code, stdout } = await runTest(["rb", "--output", "json"])
        expect(code).toBe(1)
        const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
        expect(tests.map((test) => test.outcome)).toEqual(["failed", "failed", "failed"])
        const [first, ...later] = tests
        expect(first!.message).toStartWith("The runbook has 2 configuration errors")
        expect(first!.message).toContain("\n[Script] Line 5:")
        for (const test of later) {
          expect(test.message).toStartWith("The runbook has the same 2 configuration errors")
          expect(test.message).not.toContain("\n")
        }
        expect(seen.runs).toBe(0)
      })

      it("lists the errors again for a later test case that leaves another set, though it starts at the same block", async () => {
        runbook(
          [
            "# Three broken",
            '<Script id="one" exit="x" />',
            '<Script id="two" exit="y" />',
            '<Script id="three" exit="z" />',
          ].join("\n\n"),
          `version: 1
tests:
  - name: leaves one and two
    steps:
      - block: three
        expect: config_error
  - name: leaves one and three
    steps:
      - block: two
        expect: config_error
`,
        )
        const { code, stdout } = await runTest(["rb", "--output", "json"])
        expect(code).toBe(1)
        const [first, second] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
        expect(first!.message).toStartWith("The runbook has 2 configuration errors")
        expect(first!.message).toContain("\n[Script] Line 5:")
        expect(first!.message).not.toContain("Line 7:")
        expect(second!.message).toStartWith("The runbook has 2 configuration errors")
        expect(second!.message).toContain("\n[Script] Line 7:")
        expect(second!.message).not.toContain("Line 5:")
      })

      it("says a later test case has the same errors when its steps name the same blocks in another order", async () => {
        runbook(
          [
            "# Three broken",
            '<Script id="one" exit="x" />',
            '<Script id="two" exit="y" />',
            '<Script id="three" exit="z" />',
          ].join("\n\n"),
          `version: 1
tests:
  - name: one, then two
    steps:
      - block: one
        expect: config_error
      - block: two
        expect: config_error
  - name: two, then one
    steps:
      - block: two
        expect: config_error
      - block: one
        expect: config_error
`,
        )
        const { code, stdout } = await runTest(["rb", "--output", "json"])
        expect(code).toBe(1)
        const [first, second] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
        expect(first!.message).toStartWith("The runbook has 1 configuration error")
        expect(first!.message).toContain("\n[Script] Line 7:")
        expect(second!.message).toStartWith("The runbook has the same 1 configuration error")
        expect(second!.message).not.toContain("\n")
      })

      it("lists a set of errors once, however many test cases fail on it and whichever blocks they name", async () => {
        const broken = 100
        const cases = 5
        runbook(
          [
            "# Broken",
            ...Array.from({ length: broken }, (_, index) => `<Script id="b${index}" exit="x" />`),
            ...Array.from({ length: cases }, (_, index) => `<Script id="c${index}" say={["x"]} />`),
          ].join("\n\n"),
          `version: 1\ntests:\n${Array.from({ length: cases }, (_, index) => `  - name: case-${index}\n    steps:\n      - block: c${index}\n        expect: config_error\n`).join("")}`,
        )
        const { code, stdout } = await runTest(["rb"])
        expect(code).toBe(1)
        expect(stdout).toContain(`Results: 0 passed, ${cases} failed`)
        expect(stdout.match(/^ {4}Error: The runbook has 100 configuration errors/gm)).toHaveLength(
          1,
        )
        expect(
          stdout.match(/^ {4}Error: The runbook has the same 100 configuration errors/gm),
        ).toHaveLength(cases - 1)
        expect(stdout.match(/^ {4}\[Script\] /gm)).toHaveLength(broken)
        expect(seen.runs).toBe(0)
      })

      describe("what its failure says to do", () => {
        const advice = (message: string | undefined) => ({
          step: message?.includes("give the test case a `config_error` step") ?? false,
          id: message?.includes("give it an id") ?? false,
          fewer: message?.includes(`${MAX_ERRORS} or fewer`) ?? false,
        })

        it("advises a config_error step for a block with an id that no step names, and an id for a block with none, each only where it applies", async () => {
          runbook(
            [
              "# Kinds",
              '<Script id="named" exit="x" />',
              '<Script id="unnamed" exit="y" />',
              '<Script say={["no id"]} />',
            ].join("\n\n"),
            `version: 1
tests:
  - name: leaves both kinds
    steps:
      - block: named
        expect: config_error
`,
          )
          const { stdout } = await runTest(["rb", "--output", "json"])
          const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
          expect(test!.message).toStartWith("The runbook has 2 configuration errors")
          expect(advice(test!.message)).toEqual({ step: true, id: true, fewer: false })
        })

        it("advises only an id when the errors left are in blocks with none", async () => {
          runbook(
            ["# Kinds", '<Script id="named" exit="x" />', '<Script say={["no id"]} />'].join(
              "\n\n",
            ),
            `version: 1
tests:
  - name: leaves the block with no id
    steps:
      - block: named
        expect: config_error
`,
          )
          const { stdout } = await runTest(["rb", "--output", "json"])
          const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
          expect(test!.message).toStartWith("The runbook has 1 configuration error")
          expect(advice(test!.message)).toEqual({ step: false, id: true, fewer: false })
        })

        it("still prints its report, as text and as JSON, when both the parser and the opening found more errors than a report lists", async () => {
          const over = Array.from({ length: MAX_ERRORS + 1 }, (_, index) => index)
          runbook(
            [
              '<Form id="config">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
              ...over.map((index) => `<Script id="p${index}" exit="x" />`),
              ...over.map(
                (index) =>
                  `<Script id="o${index}" inputsId="config" env={{ X: "{{ .inputs.region.k }}" }} />`,
              ),
            ].join("\n\n"),
            "version: 1\ntests: [{ name: a }]\n",
          )
          const json = await runTest(["rb", "--output", "json"])
          expect(json.code).toBe(EXIT.failure)
          const [report] = decodeReport(JSON.parse(json.stdout)).runbooks
          expect(report!.errors).toHaveLength(MAX_ERRORS + 2)
          expect(report!.errors.flatMap(({ rest }) => rest ?? [])).toEqual([1, MAX_ERRORS + 1])
          const text = await runTest(["rb"])
          expect(text.code).toBe(EXIT.failure)
          expect(text.stdout).toContain("0 passed, 1 failed")
        })

        it("advises fewer errors, and no step, when only the error that counts the rest is left, though every block is named", async () => {
          const ids = Array.from({ length: MAX_ERRORS + 1 }, (_, index) => `b${index}`)
          runbook(
            ["# Over", ...ids.map((id) => `<Script id="${id}" exit="x" />`)].join("\n\n"),
            `version: 1
tests:
  - name: names every block
    steps:
${ids.map((id) => `      - block: ${id}\n        expect: config_error\n`).join("")}`,
          )
          const { stdout } = await runTest(["rb", "--output", "json"])
          const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
          expect(test!.message).toStartWith("The runbook has 1 configuration error")
          expect(advice(test!.message)).toEqual({ step: false, id: false, fewer: true })
        })

        it("names a config_error step whose block no runbook block has, which the case failed on its errors before reaching", async () => {
          runbook(
            ["# Typo", '<Script id="one" exit="x" />', '<Script id="two" say={["fine"]} />'].join(
              "\n\n",
            ),
            `version: 1
tests:
  - name: misspells it
    steps:
      - block: onee
        expect: config_error
  - name: misspells it again, and the same error is left
    steps:
      - block: oone
        expect: config_error
  - name: names it
    steps:
      - block: one
        expect: config_error
      - block: two
`,
          )
          const { stdout } = await runTest(["rb", "--output", "json"])
          const [misspells, again, names] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
          expect(misspells!.message).toStartWith("The runbook has 1 configuration error")
          expect(misspells!.message).toContain('"onee"')
          expect(again!.message).toStartWith("The runbook has the same 1 configuration error")
          expect(again!.message).toContain('"oone"')
          expect(again!.message).not.toContain('"onee"')
          expect(names!.outcome).toBe("passed")
        })
      })

      it("fails a test case on the error of a block with no id, which no step can name, though it names a repeated id", async () => {
        runbook(
          [
            "# No way to name it",
            '<Script id="twice" say={["one"]} />',
            '<Script id="twice" say={["two"]} />',
            '<Script say={["no id"]} />',
            '<Script id="broken" exit="one" />',
          ].join("\n\n"),
          `version: 1
tests:
  - name: names every block it can
    steps:
      - block: twice
        expect: config_error
      - block: broken
        expect: config_error
`,
        )
        const { code, stdout } = await runTest(["rb", "--output", "json"])
        expect(code).toBe(1)
        const [runbookReport] = decodeReport(JSON.parse(stdout)).runbooks
        expect(runbookReport!.errors.map((error) => error.code)).toEqual([
          "duplicateId",
          "missingId",
          "badProp",
        ])
        const [test] = runbookReport!.tests
        expect(test!.outcome).toBe("failed")
        expect(test!.steps).toEqual([])
        expect(test!.message).toStartWith("The runbook has 1 configuration error")
        expect(test!.message).toContain("needs an id")
        expect(test!.message).not.toContain("already has the id")
        expect(test!.message).not.toContain(runbookReport!.errors[2]!.message)
        expect(seen.runs).toBe(0)
      })

      it("fails a test case on the error that counts the errors a runbook lists no further, whichever blocks a step names, every block that carries it among them", async () => {
        const broken = MAX_ERRORS + 5
        const steps = (names: ReadonlyArray<string>) =>
          names.map((name) => `      - block: ${name}\n        expect: config_error\n`).join("")
        const ids = Array.from({ length: broken }, (_, index) => `b${index}`)
        runbook(
          ["# Broken", ...ids.map((id) => `<Script id="${id}" exit="x" />`)].join("\n\n"),
          `version: 1
tests:
  - name: names the ones it lists
    steps:
${steps(ids.slice(0, MAX_ERRORS))}  - name: names the ones it lists, and one that counts the rest
    steps:
${steps([...ids.slice(0, MAX_ERRORS), ids[broken - 1]!])}  - name: names every block
    steps:
${steps(ids)}`,
        )
        const { code, stdout } = await runTest(["rb", "--output", "json"])
        expect(code).toBe(1)
        const tests = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
        expect(tests.map((test) => [test.outcome, test.steps])).toEqual([
          ["failed", []],
          ["failed", []],
          ["failed", []],
        ])
        const [first, ...later] = tests
        expect(first!.message).toStartWith("The runbook has 5 configuration errors")
        expect(first!.message).toContain("And 5 more errors from here on, not listed one by one.")
        for (const test of later)
          expect(test.message).toStartWith("The runbook has the same 5 configuration errors")
        expect(later[1]!.message).toContain(`${MAX_ERRORS} or fewer`)
        expect(later[1]!.message).not.toContain("give the test case a `config_error` step")
        expect(seen.runs).toBe(0)
      })

      it("fails a test case that expects a config_error of a block whose name is too long", async () => {
        const long = "n".repeat(101)
        runbook(
          `# Bad\n\n<Script id="${long}" say={["x"]} />\n`,
          `version: 1
tests:
  - name: expects an error
    steps:
      - block: ${long}
        expect: config_error
`,
        )
        const { code, stdout } = await runTest(["rb"])
        expect(code).toBe(1)
        expect(stdout).toContain("rb/runbook.mdx:3:")
        expect(stdout).toContain("error nameTooLong")
        expect(stdout).toContain("✗ expects an error")
        expect(stdout).toContain("The runbook does not open: see its errors.")
        expect(seen.runs).toBe(0)
      })

      it("fails every test case of a runbook that does not open, whatever its steps expect", async () => {
        runbook(
          "# Bad\n\n<Nope />\n",
          `version: 1
tests:
  - name: expects an error
    steps:
      - block: nope
        expect: config_error
`,
        )
        const { code, stdout } = await runTest(["rb"])
        expect(code).toBe(1)
        expect(stdout).toContain("rb/runbook.mdx:3:1: error unknownBlock")
        expect(stdout).toContain("✗ expects an error")
        expect(stdout).toContain("The runbook does not open")
        expect(seen.runs).toBe(0)
      })
    })
  })

  it("fails every test case of a runbook file over 256 KiB, naming its size and the cap", async () => {
    const cap = 256 * 1024
    const big = `# Big\n\n${"a".repeat(cap)}\n`
    runbook(big, DEPLOY_TEST)
    const { code, stdout } = await runTest(["rb"])
    expect(code).toBe(1)
    expect(stdout).toContain(
      `rb/runbook.mdx:1:1: error tooLarge: The runbook is ${big.length} bytes, over the ${cap} bytes (256 KiB)`,
    )
    expect(stdout).toContain("✗ deploys")
  })

  it("skips a runbook named alone that has no test file, with a warning", async () => {
    runbook(BUILD, BUILD_TEST)
    mkdirSync(path.join(folder.path, "bare"))
    writeFileSync(path.join(folder.path, "bare/runbook.mdx"), "# Bare\n")
    const { code, stderr } = await runTest(["rb", "bare"])
    expect(code).toBe(0)
    expect(stderr).toBe(
      "warning: bare/runbook.mdx has no runbook_test.yml next to it, so it was not tested.",
    )
    const none = await runTest(["bare", "--output", "json"])
    expect(none.code).toBe(1)
    expect(none.stderr).toBe(
      "bare/runbook.mdx has no runbook_test.yml next to it, so it was not tested.",
    )
    expect(decodeReport(JSON.parse(none.stdout)).failure).toEqual({
      _tag: "NoTestFiles",
      runbooks: [path.join(folder.path, "bare/runbook.mdx")],
    })
  })

  const untestedRunbook = (name: string) => {
    mkdirSync(path.join(folder.path, name))
    writeFileSync(path.join(folder.path, name, "runbook.mdx"), "# Bare\n")
  }

  it("warns once, with their number, of the runbooks under /... that have no test file", async () => {
    runbook(BUILD, BUILD_TEST)
    untestedRunbook("second")
    untestedRunbook("first")
    const line =
      "warning: 2 runbooks have no runbook_test.yml next to them, so they were not tested: first/runbook.mdx, second/runbook.mdx."
    const under = await runTest(["./..."])
    expect(under.code).toBe(0)
    expect(under.stderr).toBe(line)
    expect((await runTest(["./...", "first"])).stderr).toBe(line)
  })

  it("names the first ten runbooks that have no test file, and counts the rest", async () => {
    runbook(BUILD, BUILD_TEST)
    const names = Array.from({ length: 12 }, (_, i) => `bare${String(i + 1).padStart(2, "0")}`)
    for (const name of names) untestedRunbook(name)
    const { code, stderr } = await runTest(["./..."])
    expect(code).toBe(0)
    const named = names.slice(0, 10).map((name) => `${name}/runbook.mdx`)
    expect(stderr).toBe(
      `warning: 12 runbooks have no runbook_test.yml next to them, so they were not tested: ${named.join(", ")} and 2 more.`,
    )
  })

  it.each([
    [10, "."],
    [11, " and 1 more."],
  ])("ends the names of %i runbooks that have no test file with %p", async (count, end) => {
    runbook(BUILD, BUILD_TEST)
    const names = Array.from({ length: count }, (_, i) => `bare${String(i).padStart(2, "0")}`)
    for (const name of names) untestedRunbook(name)
    const { stderr } = await runTest(["./..."])
    expect(stderr).toStartWith(`warning: ${count} runbooks have`)
    expect(stderr).toEndWith(`bare09/runbook.mdx${end}`)
  })

  it("fails with every runbook in the report, sorted and once each, when none has a test file", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `bare${String(i).padStart(2, "0")}`)
    for (const name of names) untestedRunbook(name)
    const { code, stdout, stderr } = await runTest([
      "bare11",
      "./...",
      "bare03/runbook.mdx",
      "--output",
      "json",
    ])
    expect(code).toBe(1)
    expect(JSON.parse(stdout).failure).toEqual({
      _tag: "NoTestFiles",
      runbooks: names.map((name) => path.join(folder.path, name, "runbook.mdx")),
    })
    expect(stderr).toStartWith("12 runbooks have no runbook_test.yml next to them")
    expect(stderr).toEndWith("bare09/runbook.mdx and 2 more.")
  })

  it("marks each character a reader doesn't see in the name of a runbook that has no test file, on one line", async () => {
    untestedRunbook("bare\u202E\n")
    const marked = "bare[U+202E][U+000A]/runbook.mdx"
    const words = `${marked} has no runbook_test.yml next to it, so it was not tested.`
    const none = await runTest(["./...", "--output", "json"])
    expect(none.stderr).toBe(words)
    expect(decodeReport(JSON.parse(none.stdout)).failure).toEqual({
      _tag: "NoTestFiles",
      runbooks: [path.join(folder.path, "bare\u202E\n", "runbook.mdx")],
    })
    runbook(BUILD, BUILD_TEST)
    const some = await runTest(["./...", "--output", "json"])
    expect(some.stderr).toBe(`warning: ${words}`)
    expect(decodeReport(JSON.parse(some.stdout)).outcome).toBe("passed")
  })

  it("counts and reports apart two folders whose names look alike once marked", async () => {
    for (const name of ["bare", "u\u202Ex", "u[U+202E]x"]) untestedRunbook(name)
    const { stdout, stderr } = await runTest(["./...", "--output", "json"])
    expect(stderr).toStartWith("3 runbooks have no runbook_test.yml next to them")
    expect(JSON.parse(stdout).failure).toEqual({
      _tag: "NoTestFiles",
      runbooks: ["bare", "u[U+202E]x", "u\u202Ex"].map((name) =>
        path.join(folder.path, name, "runbook.mdx"),
      ),
    })
  })

  it("says no runbook was found under a folder that holds none", async () => {
    mkdirSync(path.join(folder.path, "empty"))
    const { code, stdout } = await runTest(["empty/...", "--output", "json"])
    expect(code).toBe(1)
    expect(decodeReport(JSON.parse(stdout)).failure).toEqual({
      _tag: "NoRunbooks",
      patterns: ["empty/..."],
    })
  })

  // A link to itself can't be followed (ELOOP), for root too.
  it.each([["rb/..."], ["rb"]])(
    "fails the config test of a runbook whose test file can't be read, named as %s",
    async (pattern) => {
      const dir = runbook(BUILD, BUILD_TEST)
      rmSync(path.join(dir, "runbook_test.yml"))
      symlinkSync("runbook_test.yml", path.join(dir, "runbook_test.yml"))
      const { code, stdout, stderr } = await runTest([pattern, "--output", "json"])
      expect(stderr).toBe("")
      expect(code).toBe(1)
      const report = decodeReport(JSON.parse(stdout))
      expect(report.summary).toMatchObject({ runbooks: 1, failed: 1 })
      const [test] = report.runbooks[0]!.tests
      expect(test).toMatchObject({ name: "config", outcome: "failed" })
      expect(test!.message).toStartWith("rb/runbook_test.yml could not be read: ")
      expect(test!.message).toContain("ELOOP")
    },
  )

  const SHOWN_AFTER = [
    "# Shown after",
    '<Script id="check" exit={1} />',
    '<Script id="fix" say={["fixing"]} showWhenBlock={{ id: "check", status: "fail" }} />',
    '<Script id="apply" say={["applying"]} showWhenBlock={{ id: "check", status: "success" }} />',
    '<Script id="pick" outputs={["P=b"]} />',
    '<When id="for-a" of="pick" key="P" is={["a"]}>',
    '<Script id="inner" say={["inner"]} />',
    "</When>",
  ].join("\n\n")

  it("runs no hidden task: says why it is hidden, and runs none a step expects hidden", async () => {
    runbook(
      SHOWN_AFTER,
      `version: 1
tests:
  - name: as the app shows them
    steps:
      - block: check
        expect: fail
      - block: fix
      - block: apply
        expect: hidden
      - block: inner
        expect: skip
      - block: pick
      - block: inner
        expect: hidden
  - name: runs a hidden one
    steps:
      - block: check
        expect: fail
      - block: apply
  - name: expects one that shows hidden
    steps:
      - block: check
        expect: fail
      - block: fix
        expect: hidden
  - name: runs one inside a block that hides
    steps:
      - block: pick
      - block: inner
  - name: expects one with no condition hidden
    steps:
      - block: pick
        expect: hidden
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const [shown, hidden, expected, inside, none] = decodeReport(JSON.parse(stdout)).runbooks[0]!
      .tests
    expect(shown!.outcome).toBe("passed")
    expect(shown!.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["check", "fail", "The script exited with code 1."],
      ["fix", "success", undefined],
      ["apply", "hidden", "It shows only when check succeeds, and check ended in fail."],
      ["inner", "skip", undefined],
      ["pick", "success", undefined],
      [
        "inner",
        "hidden",
        'It is inside <When id="for-a">, which shows only when pick.P is "a", and it is "b".',
      ],
    ])
    expect([hidden, expected, inside, none].map((test) => test!.message)).toEqual([
      "apply: Expected success, got hidden: It shows only when check succeeds, and check ended in fail.",
      "fix: Expected hidden, got shown: It shows only when check fails, and that holds now.",
      'inner: Expected success, got hidden: It is inside <When id="for-a">, which shows only when pick.P is "a", and it is "b".',
      "pick: Expected hidden, got shown: It has no showWhenBlock and is inside no block that hides it.",
    ])
    expect(seen.runs).toBe(6)
  })

  it("names the outermost block that hides a task, and a secret its condition reads as <redacted>", async () => {
    runbook(
      [
        "# Nested",
        '<Script id="pick" outputs={["P=b"]} />',
        '<Picker id="where" secret />',
        '<When id="outer" of="pick" key="P" is={["a"]}>',
        '<When id="inner" of="pick" key="P" is={["c"]}>',
        '<Script id="deep" />',
        "</When>",
        "</When>",
        '<When id="secret-w" of="where" key="PATH" is={["y"]}>',
        '<Script id="kept" />',
        "</When>",
      ].join("\n\n"),
      `version: 1
tests:
  - name: hidden
    inputs:
      where.path: "."
    steps:
      - block: pick
      - block: deep
        expect: hidden
      - block: where
      - block: kept
        expect: hidden
`,
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(test!.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["pick", "success", undefined],
      [
        "deep",
        "hidden",
        'It is inside <When id="outer">, which shows only when pick.P is "a", and it is "b".',
      ],
      ["where", "success", undefined],
      [
        "kept",
        "hidden",
        'It is inside <When id="secret-w">, which shows only when where.PATH is "y", and it is <redacted>.',
      ],
    ])
    expect(code).toBe(0)
  })

  const HIDDEN_DISPLAYS = [
    "# Hidden displays",
    '<Script id="check" exit={1} />',
    '<Script id="pick" outputs={["P=b"]} />',
    '<When id="for-a" of="pick" key="P" is={["a"]}>',
    '<Note id="note-in-when" title="Note" />',
    '<Gauge id="gauge-in-when" value="1" />',
    "</When>",
    '<Run id="fix" command="fix" showWhenBlock={{ id: "check", status: "success" }}>',
    '<Note id="note-in-task" title="Note" />',
    '<Gauge id="gauge-in-task" value="1" />',
    "</Run>",
    '<When id="for-b" of="pick" key="P" is={["b"]}>',
    '<Gauge id="gauge-shown" value="1" />',
    "</When>",
    '<Note id="note-shown" title="Note" />',
  ].join("\n\n")

  const displaySteps = (steps: ReadonlyArray<readonly [block: string, expect: string]>) =>
    [
      "version: 1",
      "tests:",
      ...steps.flatMap(([block, expected]) => [
        `  - name: ${block} ${expected}`,
        "    steps:",
        "      - block: check",
        "        expect: fail",
        "      - block: pick",
        `      - block: ${block}`,
        `        expect: ${expected}`,
      ]),
      "",
    ].join("\n")

  const IN_WHEN =
    'It is inside <When id="for-a">, which shows only when pick.P is "a", and it is "b".'
  const IN_TASK =
    'It is inside <Run id="fix">, which shows only when check succeeds, and check ended in fail.'
  const HIDDEN_BY = [
    ["note-in-when", IN_WHEN],
    ["gauge-in-when", IN_WHEN],
    ["note-in-task", IN_TASK],
    ["gauge-in-task", IN_TASK],
    ["for-a", 'It shows only when pick.P is "a", and it is "b".'],
  ] as const

  it.each(HIDDEN_BY)(
    "fails a step that expects the hidden display block %s to succeed, and says why it is hidden",
    async (block, why) => {
      runbook(HIDDEN_DISPLAYS, displaySteps([[block, "success"]]))
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(test!.message).toBe(`${block}: Expected success, got hidden: ${why}`)
      expect(code).toBe(1)
    },
  )

  it("passes a step that expects a hidden display block to be hidden, or skips it", async () => {
    runbook(
      HIDDEN_DISPLAYS,
      displaySteps(
        HIDDEN_BY.flatMap(([block]) => [[block, "hidden"] as const, [block, "skip"] as const]),
      ),
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const { tests } = decodeReport(JSON.parse(stdout)).runbooks[0]!
    expect(tests.map((test) => [test.outcome, test.steps[2]?.actual])).toEqual(
      HIDDEN_BY.flatMap(() => [
        ["passed", "hidden"],
        ["passed", "skip"],
      ]),
    )
    expect(code).toBe(0)
  })

  it("fails a step that expects a display block that shows to be hidden", async () => {
    runbook(
      HIDDEN_DISPLAYS,
      displaySteps([
        ["note-shown", "hidden"],
        ["gauge-shown", "hidden"],
        ["for-b", "hidden"],
      ]),
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const { tests } = decodeReport(JSON.parse(stdout)).runbooks[0]!
    expect(tests.map((test) => test.message)).toEqual([
      "note-shown: Expected hidden, got shown: It has no showWhenBlock and is inside no block that hides it.",
      "gauge-shown: Expected hidden, got shown: Every block around it shows it.",
      'for-b: Expected hidden, got shown: It shows only when pick.P is "b", and that holds now.',
    ])
    expect(code).toBe(1)
  })

  it.each(["note-in-when", "note-in-task"])(
    "passes a step that expects the configuration error of the hidden display block %s",
    async (block) => {
      runbook(
        HIDDEN_DISPLAYS.replace(`<Note id="${block}"`, `<Note id="${block}" type="loud"`),
        displaySteps([[block, "config_error"]]),
      )
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
      expect(test!.steps[2]).toMatchObject({ block, actual: "config_error", passed: true })
      expect(code).toBe(0)
    },
  )

  it("passes a hidden task and the block in it in a test that lists no steps, as the app does not show them", async () => {
    runbook(
      [
        "# Implicit",
        '<Script id="check" />',
        '<Script id="fix" showWhenBlock={{ id: "check", status: "fail" }} />',
        '<Run id="mend" command="mend" showWhenBlock={{ id: "check", status: "fail" }}>',
        '<Note id="how" title="How" />',
        "</Run>",
        '<Script id="after" />',
      ].join("\n\n"),
      "version: 1\ntests:\n  - name: every block\n",
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(0)
    const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(
      test!.steps.map((step) => [step.block, step.expected, step.actual, step.passed]),
    ).toEqual([
      ["check", "success", "success", true],
      ["fix", "success", "hidden", true],
      ["mend", "success", "hidden", true],
      ["how", "success", "hidden", true],
      ["after", "success", "success", true],
    ])
    expect(seen.runs).toBe(2)
  })

  it("expects an external block to skip in a test that lists no steps, and never runs it", async () => {
    runbook(
      ["# Publish", '<Script id="build" />', '<Push id="publish" dependsOn={["build"]} />'].join(
        "\n\n",
      ),
      "version: 1\ntests:\n  - name: every block\n",
    )
    const { code, stdout } = await runCliForTest(["test", "rb", "--output", "json"], {
      registry: { ...REGISTRY, Push: { ...script, name: "Push", effects: ["process", "push"] } },
      cwd: folder.path,
    })
    expect(code).toBe(0)
    const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(
      test!.steps.map((step) => [step.block, step.expected, step.actual, step.passed]),
    ).toEqual([
      ["build", "success", "success", true],
      ["publish", "skip", "skip", true],
    ])
    expect(seen.runs).toBe(1)
  })

  describe("a form the test gives no inputs, in a test that lists no steps", () => {
    const FORMS = [
      "# Forms",
      '<Form id="where">\n```yaml\n- name: path\n  type: string\n  required: true\n```\n</Form>',
      '<Form id="pair">\n```yaml\n- name: a\n  type: string\n  required: true\n- name: b\n  type: string\n  required: true\n```\n</Form>',
      '<Form id="region">\n```yaml\n- name: name\n  type: string\n  required: true\n  default: us-east-1\n```\n</Form>',
      '<Script id="after" />',
    ].join("\n\n")

    const stepsOf = (stdout: string) =>
      decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps.map((step) => [
        step.block,
        step.expected,
        step.actual,
        step.passed,
      ])

    it("is left as it is when it needs input: its step is reported skipped and passes, and the message names the field", async () => {
      runbook(
        FORMS,
        "version: 1\ntests:\n  - name: every block\n    inputs:\n      pair.a: x\n      pair.b: y\n",
      )
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      expect(code).toBe(0)
      expect(stepsOf(stdout)).toEqual([
        ["where", "success", "skip", true],
        ["pair", "success", "success", true],
        ["region", "success", "success", true],
        ["after", "success", "success", true],
      ])
      const [where] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps
      expect(where!.message).toContain("path")
      expect(seen.runs).toBe(1)
    })

    it("is still checked once the test names it in its inputs", async () => {
      runbook(FORMS, "version: 1\ntests:\n  - name: every block\n    inputs:\n      pair.a: x\n")
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      expect(code).toBe(1)
      expect(stepsOf(stdout)).toEqual([
        ["where", "success", "skip", true],
        ["pair", "success", "fail", false],
      ])
    })

    it("still holds up a block that reads it", async () => {
      runbook(
        [FORMS, '<Script id="use" inputsId="where" env={{ P: "{{ .inputs.path }}" }} />'].join(
          "\n\n",
        ),
        "version: 1\ntests:\n  - name: every block\n    inputs:\n      pair.a: x\n      pair.b: y\n",
      )
      const { code, stdout } = await runTest(["rb", "--output", "json"])
      expect(code).toBe(1)
      expect(stepsOf(stdout).at(-1)).toEqual(["use", "success", "blocked", false])
      expect(stdout).toContain("got blocked: Waiting for where")
    })
  })

  it("fails a test that uses a key this build does not run yet, never passing it", async () => {
    runbook(BUILD, `${BUILD_TEST}    cleanup:\n      - command: rm -f out.txt\n`)
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(test!.message).toBe(
      "cleanup is not built yet: runbooks test runs no command of its own.",
    )
    expect(seen.runs).toBe(0)
  })

  const fuzzed = (fuzz: string, assertion: string) =>
    BUILD_TEST.replace(
      "      config.region: us-west-2\n",
      `      config.region:\n        fuzz: ${fuzz}\n`,
    ).replace("{ type: output_equals, block: config, output: region, value: us-west-2 }", assertion)

  it("draws a fuzz input within its settings, and enters it", async () => {
    runbook(
      BUILD,
      fuzzed(
        "{ type: string, length: 6, prefix: us- }",
        '{ type: output_matches, block: config, output: region, pattern: "^us-[A-Za-z0-9]{6}$" }',
      ),
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect([test!.outcome, test!.message]).toEqual(["passed", undefined])
    expect(code).toBe(0)
    expect(seen.runs).toBe(2)
  })

  it("fails a test case whose fuzz settings draw nothing, naming the input, and runs nothing", async () => {
    runbook(
      BUILD,
      fuzzed(
        "{ type: string, minLength: 5, maxLength: 3 }",
        "{ type: output_exists, block: config, output: region }",
      ),
    )
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    expect(code).toBe(1)
    const [test] = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests
    expect(test!.message).toBe(
      "inputs config.region: fuzz string: maxLength (3) is less than minLength (5)",
    )
    expect(test!.steps).toEqual([])
    expect(seen.runs).toBe(0)
  })

  const TWO_FUZZED = ["first", "second"]
    .map(
      (name) =>
        `  - name: ${name}\n    inputs:\n      config.region:\n        fuzz: { type: string, length: 12 }\n    steps:\n      - block: config\n`,
    )
    .join("")

  const drawnWith = async (args: ReadonlyArray<string>) => {
    const { code, stdout } = await runTest(["--output", "json", ...args])
    expect(code).toBe(0)
    const report = decodeReport(JSON.parse(stdout))
    const regions = report.runbooks.map((r) =>
      Object.fromEntries(r.tests.map((t) => [t.name, t.steps[0]!.outputs["region"]])),
    )
    return { seed: report.fuzzSeed, regions }
  }

  it("draws fuzz inputs from a seed it reports, and the same seed draws them again", async () => {
    runbook(BUILD, `version: 1\ntests:\n${TWO_FUZZED}`)
    const drawn = await drawnWith(["rb"])
    expect(drawn.seed).toMatch(/^\d+$/u)
    const { first, second } = drawn.regions[0]!
    expect(first).toEqual({ _tag: "Shown", value: expect.stringMatching(/^\w{12}$/u) })
    expect(second).not.toEqual(first)
    expect(await drawnWith(["rb", "--fuzz-seed", drawn.seed!])).toEqual(drawn)
    expect(await drawnWith(["rb", "--fuzz-seed", drawn.seed!, "--test", "second"])).toEqual({
      seed: drawn.seed,
      regions: [{ second }],
    })
    const other = await drawnWith(["rb", "--fuzz-seed", "other"])
    expect(other.seed).toBe("other")
    expect(other.regions[0]!["first"]).not.toEqual(first)
    expect((await drawnWith(["rb"])).seed).not.toBe(drawn.seed)
  })

  it("draws its own value for each input, test case and runbook, from one seed", async () => {
    runbook(BUILD, `version: 1\ntests:\n${TWO_FUZZED}`, "one")
    runbook(BUILD, `version: 1\ntests:\n${TWO_FUZZED}`, "two")
    const { regions } = await drawnWith(["one", "two", "--fuzz-seed", "7"])
    expect(regions[0]!["first"]).not.toEqual(regions[1]!["first"])
    runbook(
      '<Form id="config">\n```yaml\n- name: region\n  type: string\n- name: zone\n  type: string\n```\n</Form>',
      "version: 1\ntests:\n  - name: both\n    inputs:\n      config.region:\n        fuzz: { type: string, length: 12 }\n      config.zone:\n        fuzz: { type: string, length: 12 }\n    steps:\n      - block: config\n",
      "pair",
    )
    const { stdout } = await runTest(["pair", "--output", "json", "--fuzz-seed", "7"])
    const { outputs } = decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]!.steps[0]!
    expect(outputs["region"]).toEqual({ _tag: "Shown", value: expect.stringMatching(/^\w{12}$/u) })
    expect(outputs["zone"]).not.toEqual(outputs["region"])
  })

  it("reports no seed when no test case it runs has a fuzz input", async () => {
    runbook(BUILD, BUILD_TEST)
    runbook(BUILD, `version: 1\ntests:\n${TWO_FUZZED}`, "fuzzed")
    const { stdout } = await runTest(["rb", "--output", "json"])
    expect(JSON.parse(stdout)).not.toHaveProperty("fuzzSeed")
    const text = await runTest(["rb", "--fuzz-seed", "7"])
    expect(text.stdout).not.toContain("Fuzz seed")
    expect((await runTest(["fuzzed", "--fuzz-seed", "7"])).stdout).toContain(
      "Fuzz seed: 7 (--fuzz-seed 7 draws the same values)",
    )
  })

  it("writes nothing in the runbook's folder or the working directory", async () => {
    runbook(BUILD, BUILD_TEST)
    const before = readdirSync(folder.path, { recursive: true }).map(String).sort()
    const { code } = await runTest(["rb"])
    expect(code).toBe(0)
    expect(readdirSync(folder.path, { recursive: true }).map(String).sort()).toEqual(before)
  })
})

describe("runbooks test, a block spelled with a hyphen in the runbook and an underscore in the test file", () => {
  const FORMS = [
    "# Spelled",
    '<Form id="my-config">\n```yaml\n- name: region\n  type: string\n  required: true\n- name: zone\n  type: string\n```\n</Form>',
    '<Form id="other-form">\n```yaml\n- name: size\n  type: string\n  required: true\n```\n</Form>',
    '<Script id="my-build" inputsId="my-config" env={{ REGION: "{{ .inputs.region }}", ZONE: "{{ .inputs.zone }}" }} reportsEnv={["REGION", "ZONE"]} />',
  ].join("\n\n")

  const reportOf = async (yaml: string, mdx = FORMS) => {
    runbook(mdx, yaml)
    const { code, stdout } = await runTest(["rb", "--output", "json"])
    return { code, test: decodeReport(JSON.parse(stdout)).runbooks[0]!.tests[0]! }
  }

  it("takes an input, a step and an assertion by either spelling, giving the form's values to the one run that reads them", async () => {
    const { code, test } = await reportOf(`version: 1
tests:
  - name: spelled
    inputs:
      my_config.region: us-west-2
      my-config.zone: b
    steps:
      - block: my_build
        assertions:
          - { type: output_equals, block: my_build, output: region, value: us-west-2 }
          - { type: output_equals, block: my-build, output: zone, value: b }
`)
    expect([code, test.outcome, test.message]).toEqual([0, "passed", undefined])
    expect(seen.runs).toBe(1)
  })

  it("names an input's block, for each value the form refuses, as its first key spelled it", async () => {
    const { code, test } = await reportOf(`version: 1
tests:
  - name: refused
    inputs:
      my_config.region: us-west-2
      my-config.nope: x
`)
    expect(code).toBe(1)
    expect(test.message).toContain("inputs my_config.nope: ")
    expect(test.message).not.toContain("my-config.nope")
    expect(seen.runs).toBe(0)
  })

  it("prints each input of a form once under the spelling its first key used, with --verbose", async () => {
    runbook(
      FORMS,
      "version: 1\ntests:\n  - name: spelled\n    inputs:\n      my_config.region: us-west-2\n      my-config.zone: b\n",
    )
    const { stderr } = await runTest(["rb", "--verbose"])
    const lines = stderr.split("\n")
    const at = lines.indexOf("rb/runbook.mdx --- Test Inputs: spelled ---")
    expect(at).toBeGreaterThanOrEqual(0)
    expect(lines.slice(at + 1, at + 3)).toEqual([
      "rb/runbook.mdx   my_config.region = us-west-2",
      "rb/runbook.mdx   my_config.zone = b",
    ])
  })

  it("expects a step blocked on a value missing, and fails it when an output spelled the other way is set", async () => {
    const missing = await reportOf(`version: 1
tests:
  - name: blocked
    steps:
      - block: my_build
        expect: blocked
        missing_outputs: [outputs.my_config.region, outputs.my-config.zone]
`)
    expect([missing.code, missing.test.outcome]).toEqual([0, "passed"])

    const both = [
      FORMS,
      '<Script id="needs-both" inputsId="my-config" env={{ A: "{{ .inputs.region }}", B: "{{ .outputs.other-form.size }}" }} />',
    ].join("\n\n")
    const set = await reportOf(
      `version: 1
tests:
  - name: set
    inputs:
      my_config.region: us-west-2
    steps:
      - block: my-config
      - block: needs_both
        expect: blocked
        missing_outputs: [outputs.my_config.region]
`,
      both,
    )
    expect(set.code).toBe(1)
    expect(set.test.steps[1]?.message).toBe(
      "Expected these outputs to be missing, but they are set: outputs.my_config.region",
    )
    expect(seen.runs).toBe(0)
  })

  it("runs every block of a test that lists no steps, and checks a form its inputs name by the other spelling", async () => {
    const run = await reportOf(`version: 1
tests:
  - name: every block
    inputs:
      my_config.region: us-west-2
      my-config.zone: b
`)
    expect(run.code).toBe(0)
    expect(run.test.steps.map((step) => [step.block, step.actual, step.passed])).toEqual([
      ["my-config", "success", true],
      ["other-form", "skip", true],
      ["my-build", "success", true],
    ])
    expect(seen.runs).toBe(1)

    const named = await reportOf(`version: 1
tests:
  - name: every block
    inputs:
      my_config.zone: b
`)
    expect(named.code).toBe(1)
    expect(named.test.message).toBe("my-config: Expected success, got fail: Needs input: region")
  })
})
