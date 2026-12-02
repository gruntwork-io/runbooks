/**
 * The baseline gate's toy block: a block added in one folder and the
 * registry's lines runs in the app, in `runbooks test` and in
 * `runbooks mcp`. The block is toy-block.patch: blocks/toy/ (a task that
 * says its greeting and publishes it, its view, docs and a fixture) and its
 * lines in blocks/index.ts and blocks/views.ts.
 *
 *   just gate-toy-block-count   (bun baseline/gate/toyBlock.ts count)
 *   just gate-toy-block         (bun baseline/gate/toyBlock.ts run)
 *
 * `count` exits 1 if the patch adds more than two lines outside
 * blocks/toy/, naming each file it adds lines to.
 *
 * `run` applies the patch to the tree and, with the toy in it, runs the
 * typecheck, lint, format check, knip and the unit tests a block added
 * must pass (`UNIT_TESTS`); runs the toy's fixtures through `runbooks test`, then through `runbooks mcp` as
 * an agent (baseline/step3Fixtures.test.ts); builds the app and drives
 * them in the window (e2e/step-3-fixtures.spec.ts). It then takes the
 * patch out again, so the tree is as it was, and exits 1 if any step
 * failed. A run killed before it took the patch out leaves the toy in;
 * the next run takes it out first. `--no-window` leaves out the build and
 * the window, for a machine where an e2e run would take the screen.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"
import { TestReport } from "@runbooks/cli/contract"
import { describeVerdict, testFilesOf, type Verdict, verdictOf, verdictPassed } from "./fixtures.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const PATCH = path.join(import.meta.dir, "toy-block.patch")
const FOLDER = "blocks/toy/"

/**
 * The unit tests the gate runs with the toy in: the registry's, every
 * script's (docs coverage, the site's pages, the import graph, the lint's
 * rules, the test files' skips) and the frozen tags'. Not all of
 * baseline/: its step3Fixtures.test.ts is what the CLI and MCP steps run
 * for the toy, and its toyBlock.test.ts checks the patch against a tree
 * without the toy.
 */
export const UNIT_TESTS = [
  "blocks/index.test.ts",
  "blocks/views.test.ts",
  "scripts",
  "baseline/baseline.test.ts",
] as const

/** The most lines a block may add outside its folder: its line in each of the registry's two files, the view map's only if it has a view. */
export const REGISTRY_LINES = 2

/** Of `git apply --numstat`'s lines, the files outside `folder` the patch adds lines to, and how many. */
export function linesOutside(
  numstat: string,
  folder: string,
): ReadonlyArray<{ readonly file: string; readonly added: number }> {
  return numstat
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [added = "", , file = ""] = line.split("\t")
      // Binary files are "-": not a line count, so not one this gate takes.
      if (!/^\d+$/u.test(added)) throw new Error(`Not a line count in --numstat: ${line}`)
      return { file, added: Number(added) }
    })
    .filter(({ file, added }) => !file.startsWith(folder) && added > 0)
}

/** The lines `outside` adds in all, and whether a block may add them: at most `REGISTRY_LINES`. */
export function registryLines(outside: ReadonlyArray<{ readonly added: number }>): {
  readonly total: number
  readonly fits: boolean
} {
  const total = outside.reduce((sum, { added }) => sum + added, 0)
  return { total, fits: total <= REGISTRY_LINES }
}

/** The fixture folders the patch adds under `folder`: each with a runbook_test.yml. */
export function fixturesIn(numstat: string, folder: string): ReadonlyArray<string> {
  const pattern = new RegExp(`^${folder}testdata/[^/]+/runbook_test\\.yml$`, "u")
  return numstat
    .split("\n")
    .map((line) => line.split("\t")[2] ?? "")
    .filter((file) => pattern.test(file))
    .map((file) => path.dirname(file))
}

/**
 * Of `fixtures`, those bun's JUnit report has a passing test case for: one
 * whose name holds the fixture's folder, with no failure, error or skip.
 */
export function passedIn(junit: string, fixtures: ReadonlyArray<string>): ReadonlyArray<string> {
  const cases = [
    ...junit.matchAll(/<testcase name="([^"]*)"[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/gu),
  ].map(([, name = "", body = ""]) => ({
    name,
    passed: !/<(?:failure|error|skipped)\b/u.test(body),
  }))
  return fixtures.filter((fixture) =>
    cases.some(({ name, passed }) => passed && name.includes(`${fixture},`)),
  )
}

/** How a Playwright test ended, or was marked to end. */
const PlaywrightStatus = Schema.Literals(["passed", "failed", "timedOut", "skipped", "interrupted"])

/** A test in Playwright's JSON report, of what the window step reads: how it was marked to end, and how each try ended, in order. */
const PlaywrightTest = Schema.Struct({
  expectedStatus: PlaywrightStatus,
  results: Schema.Array(Schema.Struct({ status: PlaywrightStatus })),
})

/** A suite in Playwright's JSON report: a spec file, or a describe in one. */
interface PlaywrightSuite {
  readonly title: string
  readonly specs: ReadonlyArray<{
    readonly title: string
    readonly tests: ReadonlyArray<typeof PlaywrightTest.Type>
  }>
  readonly suites?: ReadonlyArray<PlaywrightSuite>
}
const PlaywrightSuite: Schema.Codec<PlaywrightSuite> = Schema.Struct({
  title: Schema.String,
  specs: Schema.Array(Schema.Struct({ title: Schema.String, tests: Schema.Array(PlaywrightTest) })),
  suites: Schema.optionalKey(
    Schema.Array(Schema.suspend((): Schema.Codec<PlaywrightSuite> => PlaywrightSuite)),
  ),
})

const PlaywrightReport = Schema.fromJsonString(
  Schema.Struct({ suites: Schema.Array(PlaywrightSuite) }),
)

/** A test of the window's run: its titles from the spec file's down, how its last try ended, and whether it passed. */
interface WindowTest {
  readonly titles: ReadonlyArray<string>
  readonly ended: typeof PlaywrightStatus.Type | "not run"
  readonly passed: boolean
}

/** Each test under `suites`, whose titles above them are `above`. */
function testsIn(
  suites: ReadonlyArray<PlaywrightSuite>,
  above: ReadonlyArray<string> = [],
): ReadonlyArray<WindowTest> {
  return suites.flatMap((suite) => {
    const titles = [...above, suite.title]
    return [
      ...suite.specs.flatMap((spec) =>
        spec.tests.map((test): WindowTest => {
          const ended = test.results.at(-1)?.status
          return {
            titles: [...titles, spec.title],
            ended: ended ?? "not run",
            passed: test.expectedStatus === "passed" && ended === "passed",
          }
        }),
      ),
      ...testsIn(suite.suites ?? [], titles),
    ]
  })
}

/**
 * Why the window's run, as Playwright's JSON reporter wrote it (`json`),
 * doesn't show each of `fixtures` driven, or none when it does: a fixture
 * with no test that has its folder for a title (e2e/step-3-fixtures.spec.ts
 * gives each fixture a describe so titled), and each of a fixture's tests
 * that did not pass, with how it ended. Playwright exits 0 on a run that
 * ran none of the toy's tests, so its exit code alone shows nothing of them.
 */
export function windowFaults(json: string, fixtures: ReadonlyArray<string>): ReadonlyArray<string> {
  const tests = testsIn(Schema.decodeUnknownSync(PlaywrightReport)(json).suites)
  return fixtures.flatMap((fixture) => {
    const own = tests.filter(({ titles }) => titles.includes(fixture))
    if (own.length === 0) return [`${fixture}: no test in the window's run has it for a title`]
    return own
      .filter(({ passed }) => !passed)
      .map(({ titles, ended }) => `${titles.join(" › ")}: ${ended}`)
  })
}

const git = (...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" })

/**
 * Runs `command` from the root, with `env` on top of this process's
 * environment, its output to this process's, and says whether it exited 0.
 */
function step(
  name: string,
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
): boolean {
  console.log(`== ${name}: ${command.join(" ")}`)
  const ran = Bun.spawnSync([...command], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdout: "inherit",
    stderr: "inherit",
  })
  console.log(`== ${name}: exit ${ran.exitCode ?? ran.signalCode}`)
  return ran.exitCode === 0
}

function count(): number {
  const numstat = git("apply", "--numstat", PATCH)
  if (numstat.exitCode !== 0) {
    console.error(`git apply --numstat failed:\n${numstat.stderr.toString()}`)
    return 1
  }
  const outside = linesOutside(numstat.stdout.toString(), FOLDER)
  for (const { file, added } of outside) console.log(`${file}: ${added} added`)
  const { total, fits } = registryLines(outside)
  console.log(
    `The toy block adds ${total} lines outside ${FOLDER}; a block may add at most ${REGISTRY_LINES}.`,
  )
  return fits ? 0 : 1
}

/**
 * Whether the toy's `runbooks test` step passed: the run exited 0, the gate
 * passes its verdict, and at least one test case ran.
 */
export const cliPassed = (ran: boolean, verdict: Verdict): boolean =>
  ran && verdictPassed(verdict) && verdict.passed > 0

/** Runs the toy's fixtures through `runbooks test`, and says whether each test case passed. */
function throughTheCli(fixtures: ReadonlyArray<string>, work: string): boolean {
  const reportFile = path.join(work, "report.json")
  const folders = fixtures.map((fixture) => path.join(ROOT, fixture))
  const command = [
    process.execPath,
    "packages/cli/src/main.ts",
    "test",
    "--output",
    "json",
    "--output-file",
    reportFile,
    ...folders,
  ]
  const ran = step("runbooks test", command)
  if (!existsSync(reportFile)) return false
  const report = Schema.decodeUnknownSync(Schema.fromJsonString(TestReport))(
    readFileSync(reportFile, "utf8"),
  )
  const verdict = verdictOf(
    folders.map((folder) => path.join(folder, "runbook.mdx")),
    report,
    testFilesOf(folders),
  )
  console.log(describeVerdict(verdict, ROOT, fixtures.length))
  return cliPassed(ran, verdict)
}

/** Runs the toy's fixtures through `runbooks mcp`, and says whether each one's test passed. */
function throughMcp(fixtures: ReadonlyArray<string>, work: string): boolean {
  const junit = path.join(work, "mcp.xml")
  const ran = step("runbooks mcp", [
    process.execPath,
    "test",
    "--timeout",
    "120000",
    "baseline/step3Fixtures.test.ts",
    "--test-name-pattern",
    FOLDER,
    "--reporter=junit",
    `--reporter-outfile=${junit}`,
  ])
  const passed = existsSync(junit) ? passedIn(readFileSync(junit, "utf8"), fixtures) : []
  for (const fixture of fixtures)
    console.log(`${passed.includes(fixture) ? "PASS" : "FAIL"} ${fixture} through runbooks mcp`)
  return ran && passed.length === fixtures.length
}

/**
 * Drives the toy's fixtures in the window of the build in app-out/, with the
 * registry's own test, and says whether each fixture's tests passed.
 */
function inTheWindow(fixtures: ReadonlyArray<string>, work: string): boolean {
  const report = path.join(work, "window.json")
  const ran = step(
    "window",
    [
      "bunx",
      "playwright",
      "test",
      "--config",
      "e2e/playwright.config.ts",
      "--output",
      "e2e/test-results/toy-block",
      "step-3-fixtures.spec.ts",
      "--grep",
      `${FOLDER}|drives each block's fixtures`,
      "--reporter=list,json",
    ],
    { PLAYWRIGHT_JSON_OUTPUT_FILE: report },
  )
  const faults = existsSync(report)
    ? windowFaults(readFileSync(report, "utf8"), fixtures)
    : [`Playwright wrote no report to ${report}`]
  for (const fault of faults) console.log(`FAIL ${fault}`)
  if (faults.length === 0)
    for (const fixture of fixtures) console.log(`PASS ${fixture} in the window`)
  return ran && faults.length === 0
}

/** Takes the patch out if it is in the tree, and says whether the tree is then without it. */
function takeOut(): boolean {
  if (git("apply", "--reverse", "--check", PATCH).exitCode === 0) {
    const out = git("apply", "--reverse", PATCH)
    if (out.exitCode !== 0) console.error(out.stderr.toString())
  }
  return git("apply", "--check", PATCH).exitCode === 0
}

function run(window: boolean): number {
  if (git("apply", "--reverse", "--check", PATCH).exitCode === 0) {
    console.log("The toy block is in the tree, from a run that did not end: taking it out first.")
    if (!takeOut()) return 1
  }
  const numstat = git("apply", "--numstat", PATCH).stdout.toString()
  const fixtures = fixturesIn(numstat, FOLDER)
  const applied = git("apply", PATCH)
  if (applied.exitCode !== 0) {
    console.error(`toy-block.patch does not apply to this tree:\n${applied.stderr.toString()}`)
    return 1
  }
  const work = mkdtempSync(path.join(tmpdir(), "baseline-toy-"))
  const results: Array<readonly [string, boolean]> = []
  try {
    const bun = process.execPath
    results.push(["typecheck", step("typecheck", [bun, "check"])])
    results.push(["lint", step("lint", [bun, "run", "lint"])])
    results.push(["format", step("format", [bun, "run", "fmt:check"])])
    results.push(["knip", step("knip", [bun, "run", "knip"])])
    results.push(["unit tests", step("unit tests", [bun, "test", ...UNIT_TESTS])])
    results.push(["runbooks test", fixtures.length > 0 && throughTheCli(fixtures, work)])
    results.push(["runbooks mcp", fixtures.length > 0 && throughMcp(fixtures, work)])
    if (window) {
      const built = step("app build", ["just", "app-build"])
      results.push(["app build", built])
      results.push(["window", built && fixtures.length > 0 && inTheWindow(fixtures, work)])
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
    results.push(["taken out", takeOut()])
  }
  for (const [name, ok] of results) console.log(`${ok ? "PASS" : "FAIL"} ${name}`)
  return results.every(([, ok]) => ok) ? 0 : 1
}

if (import.meta.main) {
  const [command, ...flags] = process.argv.slice(2)
  if (command === "count") process.exitCode = count()
  else if (command === "run") process.exitCode = run(!flags.includes("--no-window"))
  else {
    console.error("Usage: bun baseline/gate/toyBlock.ts count | run [--no-window]")
    process.exitCode = 2
  }
}
