import path from "node:path"
import {
  Clock,
  Console,
  Deferred,
  Effect,
  type Layer,
  Option,
  Random,
  Result,
  type Scope,
} from "effect"
import type { Registry, ServicesOf } from "@runbooks/blocks-core/registry"
import type { CredentialProviders } from "@runbooks/core/credential/provider"
import { tallyProblems } from "@runbooks/core/document/issueGroups"
import { homeFoldersOf } from "@runbooks/core/document/files"
import { loadRunbook } from "@runbooks/core/document/load"
import type { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import type { GitClient } from "@runbooks/core/services/GitClient"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { describeFailure, untestedWords } from "./cliFailure.ts"
import { shownPath } from "./configProblems.ts"
import type {
  CliFailure,
  RunbookTestReport,
  TestArgs,
  TestCaseReport,
  TestReport,
} from "./contract.ts"
import { openingProblems } from "./openingProblems.ts"
import { findRunbooks, TEST_FILE } from "./runbookPaths.ts"
import { boundTestFile, isFuzzInput, readTestFile, targetsOf, type TestFile } from "./testFile.ts"
import { renderTestReport } from "./testReport.ts"
import { type Loaded, millisSince, runTests } from "./testRun.ts"

interface TestOptions<R extends Registry> {
  readonly registry: R
  readonly appVersion: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly stop: Deferred.Deferred<void>
  readonly credentialProviders: Layer.Layer<CredentialProviders, never, FileSystem>
}

type Services<R extends Registry> =
  | FileSystem
  | BoilerplateRenderer
  | GitClient
  | Exclude<ServicesOf<R>, Scope.Scope>

interface Found extends Omit<Loaded, "document" | "testFile"> {
  readonly document: Loaded["document"] | undefined
  readonly testFile: Result.Result<TestFile, string>
  readonly errors: RunbookTestReport["errors"]
  readonly warnings: RunbookTestReport["warnings"]
}

interface Chosen extends Found {
  readonly tests: TestFile["tests"]
}

const causeText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

const runbooksWithTests = (paths: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const found = new Set<string>()
    const untested = new Set<string>()
    for (const pattern of paths) {
      const files = yield* findRunbooks([pattern], cwd).pipe(
        Effect.catchIf(
          (failure) => failure._tag === "NoRunbooks",
          () => Effect.succeed([]),
        ),
      )
      for (const file of files) {
        if (found.has(file)) continue
        const tested = yield* fs.stat(path.join(path.dirname(file), TEST_FILE)).pipe(
          Effect.as(true),
          Effect.catchTags({
            FileNotFoundError: () => Effect.succeed(false),
            FileReadError: () => Effect.succeed(true),
          }),
        )
        if (tested) found.add(file)
        else untested.add(file)
      }
    }
    const [first, ...rest] = [...untested].sort()
    if (found.size === 0)
      return yield* Effect.fail<CliFailure>(
        first === undefined
          ? { _tag: "NoRunbooks", patterns: [...paths] }
          : { _tag: "NoTestFiles", runbooks: [first, ...rest] },
      )
    if (first !== undefined)
      yield* Console.error(`warning: ${untestedWords([first, ...rest], cwd)}`)
    return [...found].sort()
  })

const load = <R extends Registry>(file: string, options: TestOptions<R>) =>
  Effect.gen(function* () {
    const parsed = yield* loadRunbook(file, options.registry, {
      appVersion: options.appVersion,
      homeFolders: homeFoldersOf((name) => options.env[name]),
    }).pipe(
      Effect.catchTags({
        FileNotFoundError: () => Effect.fail<CliFailure>({ _tag: "PathNotFound", path: file }),
        FileReadError: ({ cause }) =>
          Effect.fail<CliFailure>({ _tag: "Unreadable", path: file, message: causeText(cause) }),
      }),
    )
    const testPath = path.join(path.dirname(file), TEST_FILE)
    const targets = parsed._tag === "Parsed" ? targetsOf(parsed.document) : new Map()
    const testFile = yield* Effect.result(
      readTestFile(
        testPath,
        parsed._tag === "Parsed" ? boundTestFile(targets) : undefined,
        shownPath(testPath, options.cwd),
      ).pipe(Effect.mapError(({ message }) => message)),
    )
    return {
      file,
      parsed,
      testFile,
      targets,
    }
  })

const badTestFile = (message: string): TestCaseReport => ({
  name: "config",
  outcome: "failed",
  durationMillis: 0,
  message,
  steps: [],
  assertions: [],
})

const notOpened = (name: string): TestCaseReport => ({
  name,
  outcome: "failed",
  durationMillis: 0,
  message: "The runbook does not open: see its errors.",
  steps: [],
  assertions: [],
})

export const test = <R extends Registry>(
  args: TestArgs,
  options: TestOptions<R>,
): Effect.Effect<boolean, never, Services<R>> =>
  Effect.gen(function* () {
    const runbooks: RunbookTestReport[] = []
    let failure: CliFailure | undefined
    const fuzzSeed = Option.isSome(args.fuzzSeed)
      ? args.fuzzSeed.value
      : String(yield* Random.nextIntBetween(0, 2 ** 32 - 1))
    let fuzzed = false
    const wanted = args.test._tag === "Some" ? args.test.value : undefined

    const prepared = yield* Effect.result(
      Effect.gen(function* () {
        const files = yield* runbooksWithTests(args.paths, options.cwd)
        const problemsOf = yield* openingProblems(options)
        const chosen: Chosen[] = []
        for (const file of files) {
          if (yield* Deferred.isDone(options.stop))
            return yield* Effect.fail<CliFailure>({ _tag: "Cancelled" })
          const { parsed, testFile, targets } = yield* load(file, options)
          const tests = Result.isFailure(testFile)
            ? []
            : testFile.success.tests.filter((t) => wanted === undefined || t.name === wanted)
          if (Result.isSuccess(testFile) && tests.length === 0) continue
          const { errors, warnings } = yield* problemsOf(parsed)
          chosen.push({
            file,
            label: shownPath(file, options.cwd),
            document: parsed._tag === "Parsed" ? parsed.document : undefined,
            targets,
            testFile,
            errors,
            warnings,
            tests,
          })
        }
        return { runbookCount: files.length, chosen }
      }).pipe(Effect.scoped),
    )
    if (prepared._tag === "Failure") failure = prepared.failure
    else {
      const { runbookCount, chosen } = prepared.success
      if (wanted !== undefined && chosen.length === 0)
        failure = { _tag: "TestCaseNotFound", name: wanted, runbooks: runbookCount }
      else {
        fuzzed = chosen.some((found) =>
          found.tests.some((t) =>
            Object.values(t.inputs ?? {}).some((input) => isFuzzInput(input)),
          ),
        )
        const verbose = args.verbose
        const run = (found: (typeof chosen)[number]) =>
          Effect.gen(function* () {
            const started = yield* Clock.monotonicTimeNanos
            const { document, testFile } = found
            const tests = Result.isFailure(testFile)
              ? [badTestFile(testFile.failure)]
              : document === undefined
                ? found.tests.map((t) => notOpened(t.name))
                : yield* runTests(
                    {
                      registry: options.registry,
                      appVersion: options.appVersion,
                      env: options.env,
                      verbose,
                      log: (line) => Console.error(line),
                      stop: options.stop,
                      fuzzSeed,
                      credentialProviders: options.credentialProviders,
                    },
                    { ...found, document, testFile: testFile.success },
                    found.tests,
                  )
            return {
              path: found.file,
              durationMillis: yield* millisSince(started),
              errors: found.errors,
              warnings: found.warnings,
              tests,
            } satisfies RunbookTestReport
          })
        const alone = (found: (typeof chosen)[number]) =>
          Result.isSuccess(found.testFile) &&
          found.testFile.success.settings?.parallelizable === false
        const together = chosen.filter((found) => !alone(found))
        const reports = new Map<string, RunbookTestReport>()
        yield* Effect.forEach(
          together,
          (found) => Effect.map(run(found), (report) => reports.set(found.file, report)),
          { concurrency: args.maxParallel, discard: true },
        )
        for (const found of chosen.filter(alone)) reports.set(found.file, yield* run(found))
        for (const found of chosen) runbooks.push(reports.get(found.file)!)
        if (yield* Deferred.isDone(options.stop)) failure = { _tag: "Cancelled" }
      }
    }

    const count = (outcome: "passed" | "failed" | "skipped") =>
      runbooks.reduce((n, r) => n + r.tests.filter((t) => t.outcome === outcome).length, 0)
    const failed = count("failed")
    const report: TestReport = {
      version: 1,
      outcome: failure === undefined && failed === 0 ? "passed" : "failed",
      runbooks,
      summary: {
        runbooks: runbooks.length,
        passed: count("passed"),
        failed,
        skipped: count("skipped"),
        warnings: runbooks.reduce((n, r) => n + tallyProblems(r.warnings).warnings, 0),
      },
      ...(fuzzed ? { fuzzSeed } : {}),
      ...(failure === undefined ? {} : { failure }),
    }
    if (failure !== undefined) yield* Console.error(describeFailure(failure, "test", options.cwd))
    const rendered = renderTestReport(report, args.output, {
      cwd: options.cwd,
      verbose: args.verbose,
    })
    if (args.outputFile._tag === "Some") {
      const fs = yield* FileSystem
      const target = path.resolve(options.cwd, args.outputFile.value)
      const written = yield* Effect.result(fs.writeFile(target, rendered))
      if (written._tag === "Failure") {
        yield* Console.error(
          `${args.outputFile.value} could not be written (${causeText(written.failure.cause)}), so the report follows here.`,
        )
        yield* Console.log(rendered.trimEnd())
      }
    } else yield* Console.log(rendered.trimEnd())
    return report.outcome === "passed"
  })
