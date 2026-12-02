/**
 * The baseline gate's fixtures: every fixture in `FIXTURES`, with the
 * behaviour-change patches that rewrite fixtures applied, through the
 * rebuilt `runbooks test`:
 *
 *   just gate-fixtures [folder...]   (bun baseline/gate/fixtures.ts [folder...])
 *
 * With fixture folders, as FIXTURES names them, it runs only those.
 *
 * It copies testdata/ into a temporary folder, applies there each patch
 * that touches a fixture (`fixturePatches`), and runs
 * packages/cli/src/main.ts over the copies with this process's
 * environment, so a job's test credentials reach the runbooks. The tree is
 * left as it was. It exits 0 when the report names every fixture, every
 * test case passed, no step of a test with no steps was skipped
 * (`unwrittenSkips`), and it read each runbook's test file to tell, and 1
 * otherwise, naming each runbook and test case that did not
 * (`verdictPassed`).
 *
 * It runs them in two passes. The real pass signs credential blocks in
 * through the plugins `just fetch-plugins` fetches, with
 * RUNBOOKS_FAKE_CREDENTIALS taken out of its environment. The fakes pass
 * runs the fixtures SIGNS_IN_WITH_FAKES names, and only those, with
 * RUNBOOKS_FAKE_CREDENTIALS=1, so their credential blocks sign in against
 * the fake providers, which never contact a cloud. The verdict counts
 * both, and its summary says how many ran on the fakes.
 *
 * A testdata/ fixture signs in with the fakes in two steps. A test case
 * sets a fake's login in its `env`, as its block's page names it, such as
 * `AWS_SECRET_ACCESS_KEY: fake-aws-secret-0001` for AwsAuth
 * (blocks/aws-auth/fake.ts); and SIGNS_IN_WITH_FAKES names the fixture's
 * folder, as FIXTURES names it, with why. An entry that names no fixture's
 * folder fails the gate before anything runs.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Result, Schema } from "effect"
import { TestReport } from "@runbooks/cli/contract"
import { FAKE_CREDENTIALS } from "@runbooks/cli/credentialProviders"
import { parseTestFile, type TestFile } from "@runbooks/cli/testFile"
import {
  type UnwrittenSkip,
  unwrittenSkipMessage,
  unwrittenSkips,
} from "../../scripts/test-files/skips.ts"
import { FIXTURES } from "../baseline.ts"
import { filesIn, PATCH_DIR, patchFiles } from "../behaviour-changes.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const MAIN = path.join(ROOT, "packages", "cli", "src", "main.ts")

/** How long each pass may take: the fixtures' own timeouts are 2 to 10 minutes each. */
const RUN_TIMEOUT_MILLIS = 45 * 60_000

/** The last lines of a failed step's log that the summary prints. */
const LOG_TAIL_LINES = 40

/** The folder of each fixture, from the root: its `runbook_test.yml`'s. */
export const FIXTURE_FOLDERS: ReadonlyArray<string> = FIXTURES.map((file) => path.dirname(file))

/**
 * The fixtures whose credential blocks sign in with the fake providers'
 * logins, by folder as FIXTURES names it, and why. The gate runs them on
 * the fakes, and leaves them out of the real pass.
 */
export const SIGNS_IN_WITH_FAKES: Readonly<Record<string, string>> = {
  "testdata/sample-runbooks/lambda":
    "its signed-in case's AwsAuth block signs in with the fake AWS provider's secret key, so its plan, apply and invoke run",
}

/**
 * The selected fixture folders in their passes: those `onFakes` names run
 * on the fakes, every other in the real pass. An entry of `onFakes` that is
 * not a fixture's folder is `unknown`: a folder that doesn't exist, or one
 * spelled so that its fixture would run in the real pass as well.
 */
export function passesOf(
  folders: ReadonlyArray<string>,
  selected: ReadonlyArray<string>,
  onFakes: Readonly<Record<string, string>>,
): {
  readonly real: ReadonlyArray<string>
  readonly fakes: ReadonlyArray<string>
  readonly unknown: ReadonlyArray<string>
} {
  return {
    real: selected.filter((folder) => !Object.hasOwn(onFakes, folder)),
    fakes: selected.filter((folder) => Object.hasOwn(onFakes, folder)),
    unknown: Object.keys(onFakes).filter((folder) => !folders.includes(folder)),
  }
}

/**
 * The environment a pass runs in: `env` with RUNBOOKS_FAKE_CREDENTIALS=1
 * on the fakes, and without it in the real pass, whatever `env` holds.
 */
export function passEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  fakes: boolean,
): Record<string, string | undefined> {
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => name !== FAKE_CREDENTIALS))
  return fakes ? { ...rest, [FAKE_CREDENTIALS]: "1" } : rest
}

/**
 * Of the patches, by name and the files each changes, those that rewrite
 * fixtures: every file they change is in a fixture's folder. A patch that
 * changes a fixture and a file outside the fixtures is an error, since the
 * gate would apply only half of it.
 */
export function fixturePatches(
  folders: ReadonlyArray<string>,
  patches: ReadonlyArray<{ readonly name: string; readonly files: ReadonlyArray<string> }>,
): { readonly apply: ReadonlyArray<string>; readonly mixed: ReadonlyArray<string> } {
  const inFixture = (file: string) => folders.some((folder) => file.startsWith(`${folder}/`))
  const apply = patches.filter(({ files }) => files.length > 0 && files.every(inFixture))
  const mixed = patches.filter(({ files }) => files.some(inFixture) && !files.every(inFixture))
  return { apply: apply.map(({ name }) => name), mixed: mixed.map(({ name }) => name) }
}

/** The fixture folders `wanted` names, all of them when it names none, or those it names that are not fixtures. */
export function selectedFixtures(
  folders: ReadonlyArray<string>,
  wanted: ReadonlyArray<string>,
): { readonly run: ReadonlyArray<string>; readonly unknown: ReadonlyArray<string> } {
  const named = wanted.map((folder) => folder.replace(/\/+$/u, ""))
  return {
    run: named.length === 0 ? folders : folders.filter((folder) => named.includes(folder)),
    unknown: named.filter((folder) => !folders.includes(folder)),
  }
}

/** A test case that did not pass, with the steps that did not. */
export interface Failure {
  readonly runbook: string
  readonly test: string
  readonly message: string | undefined
  readonly steps: ReadonlyArray<{
    readonly block: string
    readonly expected: string
    readonly actual: string
    readonly message: string | undefined
    readonly log: string | undefined
  }>
}

/** What the report says of the fixtures `runbooks` are the runbook files of. */
export interface Verdict {
  /** Fixtures the report has no runbook for. */
  readonly missing: ReadonlyArray<string>
  /** Runbooks the report has that are not fixtures. */
  readonly unexpected: ReadonlyArray<string>
  readonly failures: ReadonlyArray<Failure>
  /** Steps of a test with no steps that the run skipped, which no step's `expect: skip` says. */
  readonly unwrittenSkips: ReadonlyArray<{ readonly runbook: string; readonly skip: UnwrittenSkip }>
  /** Runbooks of the report whose test file the gate has not read, so it can't tell their skips. */
  readonly noTestFile: ReadonlyArray<string>
  readonly passed: number
}

/**
 * The report against the runbook files it should name, each test case of
 * each passed, and none skipping a block no step says to: `testFiles` holds
 * each runbook's test file, by the runbook's path.
 */
export function verdictOf(
  runbooks: ReadonlyArray<string>,
  report: TestReport,
  testFiles: ReadonlyMap<string, TestFile>,
): Verdict {
  const named = report.runbooks.map((runbook) => runbook.path)
  const failures = report.runbooks.flatMap((runbook) =>
    runbook.tests
      .filter((test) => test.outcome !== "passed")
      .map((test): Failure => ({
        runbook: runbook.path,
        test: test.name,
        message: test.message,
        steps: test.steps
          .filter((step) => !step.passed)
          .map((step) => ({
            block: step.block,
            expected: step.expected,
            actual: step.actual,
            message: step.message,
            log: step.log,
          })),
      })),
  )
  return {
    missing: runbooks.filter((runbook) => !named.includes(runbook)),
    unexpected: named.filter((runbook) => !runbooks.includes(runbook)),
    failures,
    unwrittenSkips: report.runbooks.flatMap((runbook) => {
      const testFile = testFiles.get(runbook.path)
      return testFile === undefined
        ? []
        : unwrittenSkips(testFile, runbook.tests).map((skip) => ({ runbook: runbook.path, skip }))
    }),
    noTestFile: named.filter((runbook) => !testFiles.has(runbook)),
    passed: report.runbooks.reduce(
      (sum, runbook) => sum + runbook.tests.filter((test) => test.outcome === "passed").length,
      0,
    ),
  }
}

/** A pass the gate ran: the runbook files it gave `runbooks test`, and the verdict of its report. */
export interface PassVerdict {
  readonly runbooks: ReadonlyArray<string>
  readonly verdict: Verdict
}

/**
 * The passes' verdicts as one, over `runbooks`, the runbook file of every
 * selected fixture: one that no pass's report names is missing, whichever
 * pass was to run it, or if none was.
 */
export function combinedVerdict(
  runbooks: ReadonlyArray<string>,
  passes: ReadonlyArray<PassVerdict>,
): Verdict {
  const verdicts = passes.map((pass) => pass.verdict)
  const named = (runbook: string) =>
    passes.some(
      (pass) => pass.runbooks.includes(runbook) && !pass.verdict.missing.includes(runbook),
    )
  return {
    missing: runbooks.filter((runbook) => !named(runbook)),
    unexpected: verdicts.flatMap((verdict) => verdict.unexpected),
    failures: verdicts.flatMap((verdict) => verdict.failures),
    unwrittenSkips: verdicts.flatMap((verdict) => verdict.unwrittenSkips),
    noTestFile: verdicts.flatMap((verdict) => verdict.noTestFile),
    passed: verdicts.reduce((sum, verdict) => sum + verdict.passed, 0),
  }
}

/**
 * Whether the gate passes `verdict`: the report named every fixture and
 * nothing else, every test case passed, no test with no steps skipped a
 * block, and each runbook's test file was read to tell.
 */
export const verdictPassed = (verdict: Verdict): boolean =>
  verdict.missing.length === 0 &&
  verdict.unexpected.length === 0 &&
  verdict.failures.length === 0 &&
  verdict.unwrittenSkips.length === 0 &&
  verdict.noTestFile.length === 0

const tail = (text: string, lines: number) => text.trimEnd().split("\n").slice(-lines).join("\n")

/**
 * The verdict as lines a person reads in CI's log: with `onFakes`, its
 * summary says how many of the fixtures ran on the fakes.
 */
export function describeVerdict(
  verdict: Verdict,
  under: string,
  fixtures: number,
  onFakes?: number,
): string {
  const short = (runbook: string) => path.relative(under, path.dirname(runbook))
  const failed = new Set(verdict.failures.map((failure) => failure.runbook))
  return [
    ...verdict.missing.map((runbook) => `MISSING ${short(runbook)}: the report has no runbook`),
    ...verdict.unexpected.map((runbook) => `UNEXPECTED ${short(runbook)}: not a fixture`),
    ...verdict.failures.flatMap((failure) => [
      `FAIL ${short(failure.runbook)} > ${failure.test}${failure.message === undefined ? "" : `: ${failure.message}`}`,
      ...failure.steps.flatMap((step) => [
        // The test case's message is usually its failed step's, said once.
        ...(step.message !== undefined && failure.message?.includes(step.message) === true
          ? []
          : [
              `  ${step.block}: ${step.message ?? `expected ${step.expected}, got ${step.actual}`}`,
            ]),
        ...(step.log === undefined || step.log.trim() === ""
          ? []
          : [
              `  last ${LOG_TAIL_LINES} lines of its log:`,
              ...tail(step.log, LOG_TAIL_LINES)
                .split("\n")
                .map((line) => `    ${line}`),
            ]),
      ]),
    ]),
    ...verdict.unwrittenSkips.map(
      ({ runbook, skip }) => `SKIPPED ${short(runbook)} > ${unwrittenSkipMessage(skip)}`,
    ),
    ...verdict.noTestFile.map(
      (runbook) =>
        `NO TEST FILE ${short(runbook)}: the gate could not read its runbook_test.yml, so it can't tell which of its skips a step wrote`,
    ),
    `${fixtures} fixtures: ${fixtures - verdict.missing.length - failed.size} passed every test case, ${failed.size} failed, ${verdict.missing.length} missing; ${onFakes === undefined ? "" : `${onFakes} of them ran on the fake credentials; `}${verdict.passed} test cases passed, ${verdict.failures.length} did not${verdict.unwrittenSkips.length === 0 ? "" : `; ${verdict.unwrittenSkips.length} skipped a block no step says to skip`}${verdict.noTestFile.length === 0 ? "" : `; ${verdict.noTestFile.length} had no test file the gate could read`}.`,
  ].join("\n")
}

/** The gate's summary of both passes: every fixture they ran, and those on the fakes. */
export const describeGate = (
  verdict: Verdict,
  under: string,
  passes: { readonly real: ReadonlyArray<string>; readonly fakes: ReadonlyArray<string> },
): string =>
  describeVerdict(verdict, under, passes.real.length + passes.fakes.length, passes.fakes.length)

/**
 * Each fixture folder's test file, by its runbook's path, as the report
 * names it. One that doesn't decode is left out: the run fails its test
 * cases, saying why, and the verdict names it in `noTestFile`.
 */
export function testFilesOf(folders: ReadonlyArray<string>): ReadonlyMap<string, TestFile> {
  return new Map(
    folders.flatMap((folder) => {
      const file = path.join(folder, "runbook_test.yml")
      const decoded = Effect.runSync(Effect.result(parseTestFile(file, readFileSync(file, "utf8"))))
      return Result.isSuccess(decoded)
        ? [[path.join(folder, "runbook.mdx"), decoded.success] as const]
        : []
    }),
  )
}

/** A run of `runbooks test` the gate starts: over `runbooks`, from `cwd`, with `env`, its JSON report to `reportFile`. */
export interface CliRun {
  readonly cwd: string
  readonly runbooks: ReadonlyArray<string>
  readonly reportFile: string
  readonly env: Readonly<Record<string, string | undefined>>
}

/** How a run of `runbooks test` ended: its exit code, or the signal that ended it. */
export interface CliExit {
  readonly exitCode: number | null
  readonly signalCode: string | null
}

/** What the gate runs with: the fixtures on the fakes, the environment its passes start from, and how it runs `runbooks test`. */
export interface GateOptions {
  readonly onFakes: Readonly<Record<string, string>>
  readonly env: Readonly<Record<string, string | undefined>>
  readonly runCli: (run: CliRun) => CliExit
}

/** What the gate decided: its exit code, and the summary it printed when it came to a verdict. */
export interface GateRun {
  readonly code: 0 | 1
  readonly summary: string | undefined
}

/** `runbooks test` from source, as CI runs it, held to RUN_TIMEOUT_MILLIS. */
function runCliFromSource(run: CliRun): CliExit {
  const ran = Bun.spawnSync(
    [
      process.execPath,
      MAIN,
      "test",
      "--output",
      "json",
      "--output-file",
      run.reportFile,
      ...run.runbooks,
    ],
    {
      cwd: run.cwd,
      env: run.env,
      stdout: "inherit",
      stderr: "inherit",
      timeout: RUN_TIMEOUT_MILLIS,
    },
  )
  const signal = ran.signalCode ?? null
  return { exitCode: ran.exitCode, signalCode: signal === null ? null : String(signal) }
}

/**
 * Runs `runbooks test` over the copies of `folders` under `work`, on the
 * fakes or in the real pass: the runbooks it gave the run, its verdict,
 * and whether the run itself succeeded, or undefined when it wrote no
 * report.
 */
function runPass(
  work: string,
  folders: ReadonlyArray<string>,
  fakes: boolean,
  options: GateOptions,
): (PassVerdict & { readonly clean: boolean }) | undefined {
  const copies = folders.map((folder) => path.join(work, folder))
  const reportFile = path.join(work, fakes ? "report-fakes.json" : "report.json")
  if (fakes) console.log(`On the fake credentials (${FAKE_CREDENTIALS}=1): ${folders.join(", ")}`)
  const ran = options.runCli({
    cwd: work,
    runbooks: copies,
    reportFile,
    env: passEnvironment(options.env, fakes),
  })
  if (!existsSync(reportFile)) {
    console.error(`runbooks test wrote no report: it exited ${ran.exitCode ?? ran.signalCode}.`)
    return undefined
  }
  const report = Schema.decodeUnknownSync(Schema.fromJsonString(TestReport))(
    readFileSync(reportFile, "utf8"),
  )
  const runbooks = copies.map((folder) => path.join(folder, "runbook.mdx"))
  return {
    runbooks,
    verdict: verdictOf(runbooks, report, testFilesOf(copies)),
    clean: report.failure === undefined && ran.exitCode === 0,
  }
}

/** Runs the gate over the fixtures `wanted` names, or every one: code 0 when every fixture passed, 1 otherwise. */
export function main(wanted: ReadonlyArray<string>, options: GateOptions): GateRun {
  const stopped = { code: 1, summary: undefined } as const
  const { run, unknown } = selectedFixtures(FIXTURE_FOLDERS, wanted)
  if (unknown.length > 0) {
    console.error(`Not fixtures the baseline names: ${unknown.join(", ")}`)
    return stopped
  }
  const passes = passesOf(FIXTURE_FOLDERS, run, options.onFakes)
  if (passes.unknown.length > 0) {
    console.error(
      `SIGNS_IN_WITH_FAKES names folders that are not fixtures: ${passes.unknown.join(", ")}. Name each fixture's folder as FIXTURES names it.`,
    )
    return stopped
  }
  const { apply, mixed } = fixturePatches(
    FIXTURE_FOLDERS,
    patchFiles().map((name) => ({ name, files: filesIn(name) })),
  )
  if (mixed.length > 0) {
    console.error(
      `These patches change a fixture and a file outside the fixtures, so the gate can't apply them: ${mixed.join(", ")}. Split each into a fixture patch and the rest.`,
    )
    return stopped
  }
  const work = mkdtempSync(path.join(tmpdir(), "baseline-gate-"))
  try {
    cpSync(path.join(ROOT, "testdata"), path.join(work, "testdata"), { recursive: true })
    const patched = Bun.spawnSync(
      ["git", "apply", ...apply.map((patch) => path.join(PATCH_DIR, patch))],
      { cwd: work, stderr: "pipe" },
    )
    if (patched.exitCode !== 0) {
      console.error(`git apply of the fixture patches failed:\n${patched.stderr.toString()}`)
      return stopped
    }
    console.log(`Applied ${apply.length} behaviour-change patches: ${apply.join(", ")}`)
    const ran = [
      ...(passes.real.length === 0 ? [] : [runPass(work, passes.real, false, options)]),
      ...(passes.fakes.length === 0 ? [] : [runPass(work, passes.fakes, true, options)]),
    ]
    const done = ran.filter((pass) => pass !== undefined)
    if (done.length < ran.length) return stopped
    const verdict = combinedVerdict(
      run.map((folder) => path.join(work, folder, "runbook.mdx")),
      done,
    )
    const summary = describeGate(verdict, work, passes)
    console.log(summary)
    return {
      code: verdictPassed(verdict) && done.every((pass) => pass.clean) ? 0 : 1,
      summary,
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main)
  process.exitCode = main(process.argv.slice(2), {
    onFakes: SIGNS_IN_WITH_FAKES,
    env: process.env,
    runCli: runCliFromSource,
  }).code
