import { describe, expect, it } from "bun:test"
import {
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Stdio,
  Terminal,
} from "effect"
import { CliError, Command } from "effect/cli"
import { ChildProcessSpawner } from "effect/process"
import { MAX_ERRORS } from "@runbooks/core/document/configError"
import { makeCli, StepReport, TestReport, ValidateReport } from "./contract.ts"

type Call = { readonly command: string; readonly args: unknown }

async function run(argv: ReadonlyArray<string>, env: Record<string, string> = {}) {
  const calls: Array<Call> = []
  const record = (command: string) => (args: unknown) =>
    Effect.sync(() => {
      calls.push({ command, args })
    })
  const cli = makeCli({
    test: record("test"),
    validate: record("validate"),
    mcp: record("mcp"),
  })
  const layer = Layer.mergeAll(
    FileSystem.layerNoop({}),
    Path.layer,
    Stdio.layerTest({}),
    Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Effect.die("unused"),
        readInput: Effect.die("unused"),
        readLine: Effect.die("unused"),
        display: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("unused")),
    ),
    ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
  )
  const exit = await Effect.runPromiseExit(
    Command.runWith(cli, { version: "0.0.0-test", renderErrors: false })(argv).pipe(
      Effect.provide(layer),
    ),
  )
  return { exit, calls, errors: parseErrors(exit) }
}

function parseErrors(exit: Exit.Exit<unknown, unknown>): string[] {
  if (Exit.isSuccess(exit)) return []
  return exit.cause.reasons
    .filter(Cause.isFailReason)
    .flatMap(({ error }) =>
      error instanceof CliError.ShowHelp
        ? error.errors.map((e) => `${e._tag}:${"option" in e ? e.option : ""}`)
        : [String(error)],
    )
}

describe("runbooks test", () => {
  it("takes the documented CI invocation", async () => {
    const { exit, calls } = await run([
      "test",
      "./runbooks/...",
      "--output",
      "junit",
      "--output-file",
      "results.xml",
    ])
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(calls).toEqual([
      {
        command: "test",
        args: {
          paths: ["./runbooks/..."],
          verbose: false,
          test: Option.none(),
          output: "junit",
          outputFile: Option.some("results.xml"),
          maxParallel: 1,
          fuzzSeed: Option.none(),
        },
      },
    ])
  })

  it("takes -v and --test", async () => {
    const { calls } = await run(["test", "./my-runbook", "-v", "--test", "happy-path"])
    expect(calls[0]?.args).toMatchObject({ verbose: true, test: Option.some("happy-path") })
  })

  it("refuses an --output it does not know instead of printing text", async () => {
    const { errors, calls } = await run(["test", "./x", "--output", "xml"])
    expect(errors).toEqual(["InvalidValue:output"])
    expect(calls).toEqual([])
  })

  it("refuses --max-parallel below 1 and a test with no paths", async () => {
    expect((await run(["test", "./x", "--max-parallel", "0"])).errors).toEqual([
      "InvalidValue:max-parallel",
    ])
    expect((await run(["test"])).errors).toEqual(["MissingArgument:"])
  })

  it("refuses RUNBOOKS_MAX_PARALLEL below 1, as it does --max-parallel", async () => {
    for (const value of ["0", "-1"]) {
      const { errors, calls } = await run(["test", "./x"], { RUNBOOKS_MAX_PARALLEL: value })
      expect({ value, errors, calls }).toEqual({
        value,
        errors: ["InvalidValue:max-parallel"],
        calls: [],
      })
    }
    expect(
      (await run(["test", "./x", "--max-parallel", "-1"], { RUNBOOKS_MAX_PARALLEL: "2" })).errors,
    ).toEqual(["InvalidValue:max-parallel"])
    expect(
      (await run(["test", "./x"], { RUNBOOKS_MAX_PARALLEL: "1" })).calls[0]?.args,
    ).toMatchObject({ maxParallel: 1 })
  })

  it("reads RUNBOOKS_ variables, and a flag wins over its variable", async () => {
    const env = { RUNBOOKS_OUTPUT: "json", RUNBOOKS_MAX_PARALLEL: "4" }
    expect((await run(["test", "./x"], env)).calls[0]?.args).toMatchObject({
      output: "json",
      maxParallel: 4,
    })
    expect((await run(["test", "./x", "--output", "text"], env)).calls[0]?.args).toMatchObject({
      output: "text",
    })
  })

  it("takes --fuzz-seed, or RUNBOOKS_FUZZ_SEED, the flag winning", async () => {
    const args = async (argv: ReadonlyArray<string>, env?: Record<string, string>) =>
      (await run(["test", "./x", ...argv], env)).calls[0]?.args
    const env = { RUNBOOKS_FUZZ_SEED: "from-env" }
    expect(await args([])).toMatchObject({ fuzzSeed: Option.none() })
    expect(await args(["--fuzz-seed", "4 2"])).toMatchObject({ fuzzSeed: Option.some("4 2") })
    expect(await args([], env)).toMatchObject({ fuzzSeed: Option.some("from-env") })
    expect(await args(["--fuzz-seed", "flag"], env)).toMatchObject({
      fuzzSeed: Option.some("flag"),
    })
  })

  it("refuses an empty --fuzz-seed, and takes an empty RUNBOOKS_FUZZ_SEED as unset", async () => {
    const refused = await run(["test", "./x", "--fuzz-seed", ""], { RUNBOOKS_FUZZ_SEED: "7" })
    expect(refused.errors).toEqual(["InvalidValue:fuzz-seed"])
    expect(refused.calls).toEqual([])
    expect((await run(["test", "./x"], { RUNBOOKS_FUZZ_SEED: "" })).calls[0]?.args).toMatchObject({
      fuzzSeed: Option.none(),
    })
  })
})

describe("runbooks validate and mcp", () => {
  it("takes paths and a machine format", async () => {
    const { calls } = await run(["validate", "./a", "./b/...", "--output", "json"])
    expect(calls[0]).toEqual({
      command: "validate",
      args: { paths: ["./a", "./b/..."], output: "json" },
    })
    expect((await run(["validate", "./a", "--output", "junit"])).errors).toEqual([
      "InvalidValue:output",
    ])
  })

  it("serves MCP headless by default, with the runbooks it is given", async () => {
    expect((await run(["mcp"])).calls[0]).toEqual({
      command: "mcp",
      args: { runbooks: [], app: false, userDataDir: Option.none() },
    })
    expect((await run(["mcp", "./a/runbook.mdx", "./b/runbook.mdx"])).calls[0]).toEqual({
      command: "mcp",
      args: {
        runbooks: ["./a/runbook.mdx", "./b/runbook.mdx"],
        app: false,
        userDataDir: Option.none(),
      },
    })
  })

  it("attaches to the app with --app or RUNBOOKS_APP, the flag winning", async () => {
    const app = async (argv: ReadonlyArray<string>, env?: Record<string, string>) =>
      (await run(["mcp", ...argv], env)).calls[0]?.args
    expect(await app([], { RUNBOOKS_APP: "true" })).toMatchObject({ app: true })
    expect(await app(["--app=false"], { RUNBOOKS_APP: "true" })).toMatchObject({ app: false })
    expect(await app([], { RUNBOOKS_APP: "false" })).toMatchObject({ app: false })
  })

  it("attaches to the app with --app, in the user data folder --user-data-dir or its variable names", async () => {
    expect((await run(["mcp", "--app", "--user-data-dir", "/tmp/ud"])).calls[0]).toEqual({
      command: "mcp",
      args: { runbooks: [], app: true, userDataDir: Option.some("/tmp/ud") },
    })
    const env = { RUNBOOKS_USER_DATA_DIR: "/tmp/env" }
    expect((await run(["mcp", "--app"], env)).calls[0]).toEqual({
      command: "mcp",
      args: { runbooks: [], app: true, userDataDir: Option.some("/tmp/env") },
    })
    expect(
      (await run(["mcp", "--app", "--user-data-dir", "/tmp/flag"], env)).calls[0],
    ).toMatchObject({ args: { userDataDir: Option.some("/tmp/flag") } })
  })
})

describe("--output json", () => {
  it("still has a report when the command failed", () => {
    const report = Schema.decodeUnknownSync(TestReport)({
      version: 1,
      outcome: "failed",
      runbooks: [],
      summary: { runbooks: 0, passed: 0, failed: 0, skipped: 0, warnings: 0 },
      failure: { _tag: "TestCaseNotFound", name: "happy-path", runbooks: 3 },
    })
    expect(report.failure?._tag).toBe("TestCaseNotFound")
    const stopped = Schema.decodeUnknownSync(TestReport)({
      version: 1,
      outcome: "failed",
      runbooks: [],
      summary: { runbooks: 0, passed: 0, failed: 0, skipped: 0, warnings: 0 },
      failure: { _tag: "Cancelled" },
    })
    expect(stopped.failure).toEqual({ _tag: "Cancelled" })
    const validate = Schema.decodeUnknownSync(ValidateReport)({
      version: 1,
      outcome: "invalid",
      runbooks: [],
      failure: { _tag: "TooManyFiles", path: "./runbooks/...", limit: 10_000 },
    })
    expect(validate.failure).toEqual({
      _tag: "TooManyFiles",
      path: "./runbooks/...",
      limit: 10_000,
    })
    expect(() =>
      Schema.decodeUnknownSync(ValidateReport)({ version: 2, outcome: "valid", runbooks: [] }),
    ).toThrow()
  })

  it("reads a step whose `actual` a later version added", () => {
    const step = {
      block: "a",
      expected: "success",
      actual: "queued",
      passed: false,
      durationMillis: 0,
      outputs: {},
      assertions: [],
    }
    expect(Schema.decodeUnknownSync(StepReport)(step).actual).toBe("queued")
  })

  it("holds no more errors of a runbook than it lists, one for the rest and one for the engine's", () => {
    const at = { line: 1, column: 1 }
    const error = {
      _tag: "ConfigError",
      code: "badProp",
      message: "No title.",
      location: { file: "runbook.mdx", span: { start: at, end: at } },
    }
    const taken = (count: number) => {
      const errors = Array.from({ length: count }, () => error)
      const runbook = { path: "runbook.mdx", errors, warnings: [] }
      const summary = { runbooks: 1, passed: 0, failed: 1, skipped: 0, warnings: 0 }
      return [
        Schema.decodeUnknownResult(TestReport)({
          version: 1,
          outcome: "failed",
          runbooks: [{ ...runbook, durationMillis: 0, tests: [] }],
          summary,
        }),
        Schema.decodeUnknownResult(ValidateReport)({
          version: 1,
          outcome: "invalid",
          runbooks: [{ ...runbook, errorCount: count, warningCount: 0 }],
        }),
      ].map(({ _tag }) => _tag)
    }
    expect(taken(MAX_ERRORS + 2)).toEqual(["Success", "Success"])
    expect(taken(MAX_ERRORS + 3)).toEqual(["Failure", "Failure"])
  })
})
