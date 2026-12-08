/**
 * The baseline gate's toy blocks: a block of each class, added in one
 * folder and the registry's lines, runs in the app, in `runbooks test` and
 * in `runbooks mcp`. For a credential block, that is one whose provider is
 * served in process: one a plugin serves also needs a pin in
 * resources/plugins.lock and a line in blocks/fakes.ts, which no toy
 * shows. Each toy is a patch in toys/, named for its folder,
 * that adds blocks/<name>/ (the block, its docs, a fixture, and a view or
 * an in-process provider if it has one) and its lines in blocks/index.ts
 * and, with a view, blocks/views.ts or, with an in-process provider,
 * blocks/inProcess.ts.
 *
 *   just gate-toy-block-count        (bun baseline/gate/toyBlock.ts count)
 *   just gate-toy-block              (bun baseline/gate/toyBlock.ts run)
 *   just gate-toy-block-put <name>   (bun baseline/gate/toyBlock.ts put <name>)
 *   just gate-toy-block-patch <name> (bun baseline/gate/toyBlock.ts patch <name>)
 *
 * `count` exits 1 if a toy's patch adds more than two lines outside its
 * folder, naming each file each patch adds lines to. It reads each whole
 * patch's `git apply --numstat`, which needs no tree to apply to: the
 * patch is the one record of its toy's lines.
 *
 * `run` adds every toy to the tree: each patch's folder part, applied with
 * `git apply --include`, and each line the patch adds to a registry file,
 * appended to the end of that file (`registryLinesOf`), so the tree's own
 * registry lines may be in any order and any number. With the toys in, it
 * first checks that they cover every class (`covered`, in a process of its
 * own, which loads the registry and the toys' fixtures: `uncovered`), and
 * runs no other step if they don't; then it runs the
 * typecheck, lint, format check, knip and the unit tests a block added
 * must pass (`UNIT_TESTS`); runs the toys' fixtures through `runbooks
 * test`, then through `runbooks mcp` as an agent
 * (baseline/step3Fixtures.test.ts); builds the app and drives them in the
 * window (e2e/step-3-fixtures.spec.ts). It then takes the folders and
 * those lines out again, so the tree is as it was, byte for byte, and
 * exits 1 if any step failed. A SIGINT or a SIGTERM stops the step that
 * runs, and the run takes the toys out and exits 130 or 143, as a shell
 * gives a command the signal stops (`STOP_SIGNALS`). A run that can't
 * take out a toy it put in exits 3 (`LEFT_IN`), whatever else happened,
 * naming each toy still in, why, and how to take it out by hand. A run
 * killed so that it can't take them out leaves them in, or part of them;
 * the next run takes out what is there first. `--no-window` leaves out the
 * build and the window, for a machine where an e2e run would take the
 * screen.
 *
 * `put` adds one toy, to change it; `patch` writes its patch from the tree
 * as it is and takes it out. A patch holds its folder's files as git diffs
 * them, and for each registry file only the lines it adds
 * (`registrySections`): nothing of what the registry's files hold, so a
 * block added to them leaves every patch as it is.
 */
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"
import { BlockClass } from "@runbooks/blocks-core/contract"
import { isAlias, isChooser, type Registry } from "@runbooks/blocks-core/registry"
import { appVersion } from "@runbooks/cli/appVersion"
import { TestReport } from "@runbooks/cli/contract"
import { targetsOf, type TestFile } from "@runbooks/cli/testFile"
import type { RunbookDocument } from "@runbooks/core/document/document"
import { parseRunbook } from "@runbooks/core/document/parse"
import { describeVerdict, testFilesOf, type Verdict, verdictOf, verdictPassed } from "./fixtures.ts"

const ROOT = path.resolve(import.meta.dir, "../..")

/** The toys' patches, one per toy, each named for its folder. */
export const TOYS_FOLDER = path.join(import.meta.dir, "toys")

/**
 * The unit tests the gate runs with the toys in: the registry's, every
 * script's (docs coverage, the site's pages, the import graph, the lint's
 * rules, the test files' skips) and the frozen tags'. Not all of
 * baseline/: its step3Fixtures.test.ts is what the CLI and MCP steps run
 * for the toys, and its toyBlock.test.ts checks the patches against a tree
 * without the toys.
 */
export const UNIT_TESTS = [
  "blocks/index.test.ts",
  "blocks/views.test.ts",
  "scripts",
  "baseline/baseline.test.ts",
] as const

/**
 * `bun test`'s arguments for `UNIT_TESTS`: each file in a global of its own,
 * as `just test-unit` runs them, since more than one installs a page.
 */
export const UNIT_TEST_ARGS: ReadonlyArray<string> = ["test", "--isolate", ...UNIT_TESTS]

/**
 * The most lines a block may add outside its folder: its line in
 * blocks/index.ts, and one more in blocks/views.ts if it has a view, or in
 * blocks/inProcess.ts if it has an in-process provider (`REGISTRY_FILES`).
 */
export const REGISTRY_LINES = 2

/**
 * The registry's files a toy may add its lines to: the blocks', the views'
 * and the in-process credential providers'.
 */
export const REGISTRY_FILES = ["blocks/index.ts", "blocks/views.ts", "blocks/inProcess.ts"] as const

/**
 * The folder of the one blocks/<name>/block.ts `patch` adds, as
 * "blocks/<name>/". A patch that adds none, or more than one, throws.
 */
export function folderOf(patch: string): string {
  const files = [...patch.matchAll(/^diff --git a\/\S+ b\/(blocks\/[^/]+\/)block\.ts$/gmu)].map(
    ([, folder = ""]) => folder,
  )
  const [folder] = files
  if (folder === undefined || files.length > 1)
    throw new Error(`A toy's patch adds one blocks/<name>/block.ts; this one adds ${files.length}`)
  return folder
}

/** A toy the gate adds: its patch's path, its folder, and the lines it adds outside its folder. */
export interface Toy {
  readonly patch: string
  readonly folder: string
  readonly lines: ReadonlyArray<RegistryLine>
}

/** The toy the patch at `patch` adds. */
export function toyAt(patch: string): Toy {
  const text = readFileSync(patch, "utf8")
  const folder = folderOf(text)
  return { patch, folder, lines: registryLinesOf(text, folder) }
}

/** The path of each patch in `folder`, in name order. */
export const patchesIn = (folder: string): ReadonlyArray<string> =>
  readdirSync(folder)
    .filter((name) => name.endsWith(".patch"))
    .sort()
    .map((name) => path.join(folder, name))

/** The toy of each patch in `folder`, in name order. */
export const toysIn = (folder: string): ReadonlyArray<Toy> => patchesIn(folder).map(toyAt)

/**
 * A toy's block, as the registry has it with the toys in, and what its
 * fixtures show of it: its folder, its tag, its class, whether it names
 * another block (its `references` lists a prop), whether a block of it in
 * its fixtures gives outputs, and whether a step of their test files
 * expects one of those blocked.
 */
export interface ToyBlock {
  readonly folder: string
  readonly tag: string
  readonly class: BlockClass
  readonly namesABlock: boolean
  readonly givesOutputs: boolean
  readonly blocked: boolean
}

/** A runbook of a toy's fixtures, parsed with the toys in, and its test file. */
export interface ToyFixture {
  readonly document: RunbookDocument
  readonly testFile: TestFile
}

/** A line of blocks/index.ts: a block's definition, exported as its tag from its folder's block.ts. */
const BLOCK_LINE = /^export \{ \w+ as (\w+) \} from "\.\/([\w-]+)\/block\.ts"$/u

/**
 * `toy`'s block, as `registry` has it under the tag its line in
 * blocks/index.ts exports, with what `fixtures` show of it; or why it
 * can't be read, naming the toy's folder.
 */
export function toyBlockIn(
  registry: Registry,
  toy: Toy,
  fixtures: ReadonlyArray<ToyFixture>,
): ToyBlock | string {
  const tags = toy.lines.flatMap(({ file, line }) => {
    const [, tag = "", folder = ""] = (file === "blocks/index.ts" && BLOCK_LINE.exec(line)) || []
    return tag !== "" && `blocks/${folder}/` === toy.folder ? [tag] : []
  })
  const [tag] = tags
  if (tag === undefined || tags.length > 1)
    return `${toy.folder}: its patch adds ${tags.length} lines to blocks/index.ts that export its folder's block.ts; a toy adds 1`
  const entry = Object.hasOwn(registry, tag) ? registry[tag] : undefined
  if (entry === undefined || isAlias(entry) || isChooser(entry))
    return `${toy.folder}: the registry has no block ${tag}. Are the toys in the tree? \`bun baseline/gate/toyBlock.ts run\` puts them in first.`
  const targets = fixtures.map(({ document, testFile }) => {
    const ofIt = [...targetsOf(document)].filter(([, target]) => target.tag === tag)
    const ids = new Set(ofIt.map(([id]) => id))
    return {
      givesOutputs: ofIt.some(([, target]) => (target.outputs?.length ?? 0) > 0),
      blocked: testFile.tests.some(({ steps }) =>
        (steps ?? []).some(({ block, expect }) => ids.has(block) && expect === "blocked"),
      ),
    }
  })
  return {
    folder: toy.folder,
    tag,
    class: entry.class,
    namesABlock: Object.keys(entry.references).length > 0,
    givesOutputs: targets.some(({ givesOutputs }) => givesOutputs),
    blocked: targets.some(({ blocked }) => blocked),
  }
}

/**
 * What a task needs besides its class for the toys to prove the blocks
 * that read another: it names one, gives outputs, and a step of its fixture
 * expects it blocked, so the fixture shows it waits for the block it names
 * and does not only run once that one is done.
 */
const TASK_THAT_WAITS =
  "a task that names another block and gives outputs, which a step of its fixture expects blocked"

/**
 * What `toys` leave unproven: each class the contract has with no toy,
 * and a task that waits (`TASK_THAT_WAITS`), if no toy is one. No class
 * may go without a toy: a class added to the contract is one this names.
 */
export function uncovered(toys: ReadonlyArray<ToyBlock>): ReadonlyArray<string> {
  const classes = BlockClass.literals.filter((each) => !toys.some((toy) => toy.class === each))
  const waits = toys.some(
    (toy) => toy.class === "task" && toy.namesABlock && toy.givesOutputs && toy.blocked,
  )
  return waits ? classes : [...classes, TASK_THAT_WAITS]
}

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
 * ran none of the toys' tests, so its exit code alone shows nothing of them.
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
 * Once `signal` aborts, it stops the command, or runs none.
 */
async function step(
  name: string,
  command: ReadonlyArray<string>,
  signal: AbortSignal,
  env: Readonly<Record<string, string>> = {},
): Promise<boolean> {
  if (signal.aborted) return false
  console.log(`== ${name}: ${command.join(" ")}`)
  const ran = Bun.spawn([...command], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdout: "inherit",
    stderr: "inherit",
    signal,
  })
  await ran.exited
  console.log(`== ${name}: exit ${ran.exitCode ?? ran.signalCode}`)
  return ran.exitCode === 0
}

/**
 * Reads each toy's block from the registry, which it loads, and its
 * fixtures, and says whether the toys cover every class and a task that
 * waits (`uncovered`), printing what each toy is and what none is. It
 * reads the tree as it is, so the toys must be in: `run` runs it in a
 * process of its own once it has put them in.
 */
async function covered(): Promise<number> {
  const registry: Registry = await import("@runbooks/blocks")
  const read = toysIn(TOYS_FOLDER).map((toy) => {
    if (!existsSync(path.join(ROOT, toy.folder)))
      return `${toy.folder} is not in the tree. \`bun baseline/gate/toyBlock.ts run\` puts the toys in first.`
    const folders = fixturesIn(git("apply", "--numstat", toy.patch).stdout.toString(), toy.folder)
    const fixtures: ToyFixture[] = []
    for (const [runbook, testFile] of testFilesOf(folders.map((each) => path.join(ROOT, each)))) {
      const parsed = parseRunbook(readFileSync(runbook, "utf8"), registry, {
        file: runbook,
        appVersion: appVersion(),
      })
      if (parsed._tag === "Invalid")
        return `${path.relative(ROOT, runbook)} does not parse: ${parsed.errors.map(({ message }) => message).join("; ")}`
      fixtures.push({ document: parsed.document, testFile })
    }
    return toyBlockIn(registry, toy, fixtures)
  })
  const unread = read.filter((each) => typeof each === "string")
  const toys = read.filter((each) => typeof each !== "string")
  for (const why of unread) console.error(why)
  for (const toy of toys)
    console.log(
      `${toy.folder}: ${toy.tag}, a ${toy.class} block that ${toy.namesABlock ? "names a" : "names no"} block, ${toy.givesOutputs ? "gives" : "gives no"} outputs and ${toy.blocked ? "is" : "is not"} expected blocked`,
    )
  const missing = uncovered(toys)
  for (const what of missing) console.error(`No toy is ${what}.`)
  return unread.length === 0 && missing.length === 0 ? 0 : 1
}

/** Counts each toy's lines outside its folder, and says whether every toy's fit. */
function count(): number {
  const fit = patchesIn(TOYS_FOLDER).map((patch) => {
    const numstat = git("apply", "--numstat", patch)
    if (numstat.exitCode !== 0) {
      console.error(`git apply --numstat ${patch} failed:\n${numstat.stderr.toString()}`)
      return false
    }
    const folder = folderOf(readFileSync(patch, "utf8"))
    const outside = linesOutside(numstat.stdout.toString(), folder)
    for (const { file, added } of outside) console.log(`${file}: ${added} added`)
    const { total, fits } = registryLines(outside)
    console.log(
      `The toy block in ${folder} adds ${total} ${total === 1 ? "line" : "lines"} outside it; a block may add at most ${REGISTRY_LINES}.`,
    )
    return fits
  })
  return fit.every(Boolean) ? 0 : 1
}

/**
 * Whether the toys' `runbooks test` step passed: the run exited 0, the gate
 * passes its verdict, and at least one test case ran.
 */
export const cliPassed = (ran: boolean, verdict: Verdict): boolean =>
  ran && verdictPassed(verdict) && verdict.passed > 0

/** Runs the toys' fixtures through `runbooks test`, and says whether each test case passed. */
async function throughTheCli(
  fixtures: ReadonlyArray<string>,
  work: string,
  signal: AbortSignal,
): Promise<boolean> {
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
  const ran = await step("runbooks test", command, signal)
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

/**
 * Runs the toys' fixtures, those of `folders`, through `runbooks mcp`, and
 * says whether each one's test passed. A block's folder is its tag in
 * kebab case (blocks/index.test.ts), so it holds nothing a pattern reads.
 */
async function throughMcp(
  fixtures: ReadonlyArray<string>,
  folders: ReadonlyArray<string>,
  work: string,
  signal: AbortSignal,
): Promise<boolean> {
  const junit = path.join(work, "mcp.xml")
  const ran = await step(
    "runbooks mcp",
    [
      process.execPath,
      "test",
      "--timeout",
      "120000",
      "baseline/step3Fixtures.test.ts",
      "--test-name-pattern",
      folders.join("|"),
      "--reporter=junit",
      `--reporter-outfile=${junit}`,
    ],
    signal,
  )
  const passed = existsSync(junit) ? passedIn(readFileSync(junit, "utf8"), fixtures) : []
  for (const fixture of fixtures)
    console.log(`${passed.includes(fixture) ? "PASS" : "FAIL"} ${fixture} through runbooks mcp`)
  return ran && passed.length === fixtures.length
}

/**
 * Drives the toys' fixtures, those of `folders`, in the window of the build
 * in app-out/, with the registry's own test, and says whether each
 * fixture's tests passed.
 */
async function inTheWindow(
  fixtures: ReadonlyArray<string>,
  folders: ReadonlyArray<string>,
  work: string,
  signal: AbortSignal,
): Promise<boolean> {
  const report = path.join(work, "window.json")
  const ran = await step(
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
      [...folders, "drives each block's fixtures"].join("|"),
      "--reporter=list,json",
    ],
    signal,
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

/**
 * A line the patch adds to a file outside the toy's folder: one of its
 * registry lines.
 */
export interface RegistryLine {
  readonly file: string
  readonly line: string
}

/**
 * The lines `patch` adds to files outside `folder`, each with its file, in
 * the patch's order. The gate appends each to the end of its file, so a
 * line's place in the patch's hunk, and the lines around it there, do not
 * matter. A patch that removes or changes a line outside the folder can't
 * be added that way, and throws.
 */
export function registryLinesOf(patch: string, folder: string): ReadonlyArray<RegistryLine> {
  const lines: RegistryLine[] = []
  let file: string | undefined
  let inHunk = false
  for (const text of patch.split("\n")) {
    const header = /^diff --git a\/\S+ b\/(\S+)$/u.exec(text)
    if (header) {
      file = header[1]
      inHunk = false
    } else if (text.startsWith("@@")) inHunk = true
    else if (inHunk && file !== undefined && !file.startsWith(folder)) {
      if (text.startsWith("+")) lines.push({ file, line: text.slice(1) })
      else if (text.startsWith("-"))
        throw new Error(
          `The patch removes a line of ${file}: it may only add lines outside ${folder}`,
        )
    }
  }
  return lines
}

/** `text`'s lines, each with its own line ending: "\r\n", "\n", or "" for a last line without one. */
const linesOf = (text: string): ReadonlyArray<string> => (text === "" ? [] : text.split(/(?<=\n)/u))

const withoutEnding = (line: string): string => line.replace(/\r?\n$/u, "")

/**
 * `text` with `line` as its last line, ended as the file's lines are
 * ("\r\n" if any is), or `text` as it is if a line of it is `line` already.
 * A file whose last line has no ending keeps it so: `line` goes after a
 * new ending, and `withoutLine` takes both out.
 */
export function withLine(text: string, line: string): string {
  const lines = linesOf(text)
  if (lines.some((each) => withoutEnding(each) === line)) return text
  const ending = text.includes("\r\n") ? "\r\n" : "\n"
  const last = lines.at(-1)
  return last === undefined || last.endsWith("\n")
    ? `${text}${line}${ending}`
    : `${text}${ending}${line}`
}

/**
 * `text` without each line that is `line`, its ending with it. If the last
 * line was `line` with no ending, the line before it loses the ending
 * `withLine` gave it, so the file is again byte for byte as it was.
 */
export function withoutLine(text: string, line: string): string {
  const lines = linesOf(text)
  const kept = lines.filter((each) => withoutEnding(each) !== line)
  if (kept.length === lines.length) return text
  const joined = kept.join("")
  return lines.at(-1) === line ? joined.replace(/\r?\n$/u, "") : joined
}

/** What putting a toy in a tree, and taking it out, reads of it. */
export type Placed = Pick<Toy, "patch" | "folder" | "lines">

/** A toy's folder, its part of its patch, as `git apply` takes it. */
const includeOf = ({ folder }: Placed) => `--include=${folder}*`

const gitIn = (root: string, ...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })

const hasLine = (root: string, { file, line }: RegistryLine): boolean =>
  linesOf(readFileSync(path.join(root, file), "utf8")).some((each) => withoutEnding(each) === line)

/** The files under `folder` in the tree under `root`, each from the root: none if it is not there. */
function filesUnder(root: string, folder: string): ReadonlyArray<string> {
  const at = path.join(root, bare(folder))
  const stat = lstatSync(at, { throwIfNoEntry: false })
  if (stat === undefined) return []
  // A symlink or a file there is never the gate's: it counts as one file,
  // and a symlink is not followed.
  if (!stat.isDirectory()) return [path.relative(root, at)]
  return readdirSync(at, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
}

/** The files `patch`, a toy's patch's text, adds under `folder`. */
const filesAddedUnder = (patch: string, folder: string): ReadonlySet<string> =>
  new Set(
    [...patch.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gmu)].flatMap(([, file = ""]) =>
      file.startsWith(folder) ? [file] : [],
    ),
  )

/**
 * The files of `toy`'s folder in the tree under `root`, if each is one its
 * patch adds, as its patch adds it: what the gate put in and a run left,
 * all of it, part of it, or none. Undefined if any is not, so the folder
 * is not provably the gate's: a file in it changed or was added since it
 * went in, or the tree has a block of its own there.
 */
function ownFilesIn(root: string, toy: Placed): ReadonlyArray<string> | undefined {
  const present = filesUnder(root, toy.folder)
  if (present.length === 0) return present
  const added = filesAddedUnder(readFileSync(toy.patch, "utf8"), toy.folder)
  if (!present.every((file) => added.has(file))) return undefined
  const asAdded = gitIn(root, "apply", "--reverse", "--check", ...includesOf(present), toy.patch)
  return asAdded.exitCode === 0 ? present : undefined
}

/** `files`, each by its whole path, as `git apply` takes them. */
const includesOf = (files: ReadonlyArray<string>) => files.map((file) => `--include=${file}`)

/**
 * Whether any of `toy` is in the tree under `root`: a file of its folder,
 * each there as its patch adds it (`ownFilesIn`), or any of its registry
 * lines, as a run killed before it took the toy out, or while it did,
 * leaves them.
 */
export function toyIn(root: string, toy: Placed): boolean {
  return (ownFilesIn(root, toy)?.length ?? 0) > 0 || toy.lines.some((each) => hasLine(root, each))
}

/**
 * Adds `toy` to the tree under `root`: its folder from its patch, and each
 * registry line at the end of its file. Says why not, or undefined once it
 * is in: the tree holds files in its folder, or its patch is not one git
 * can read, quoting git.
 */
export function addToy(root: string, toy: Placed): string | undefined {
  const linked = linkedFolder(root, toy)
  if (linked !== undefined) return linked
  const applied = gitIn(root, "apply", includeOf(toy), toy.patch)
  if (applied.exitCode !== 0) {
    const patch = path.relative(root, toy.patch)
    const said = applied.stderr.toString().trim()
    const readable = gitIn(root, "apply", "--numstat", toy.patch).exitCode === 0
    // The toy's folder is the gate's: a block of the tree's own there fails
    // here, so no line of the registry's can be the toy's but one the gate wrote.
    return readable
      ? `${toy.folder} is the gate's own, and the tree holds files there that ${patch} does not add as they are. If a run left them, \`${removal(toy)}\` removes them.\n${said}`
      : `${patch} does not apply: ${said}`
  }
  for (const { file, line } of toy.lines)
    rewrite(path.join(root, file), (text) => withLine(text, line))
  return undefined
}

/** Writes the file at `at` as `change` gives its text, only if that changes it. */
function rewrite(at: string, change: (text: string) => string): void {
  const text = readFileSync(at, "utf8")
  const changed = change(text)
  if (changed !== text) writeFileSync(at, changed)
}

/** What a thrown value says: an error's message, or the value. */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * The command that removes `toy`'s folder by hand. It names the folder
 * with no slash after it: on macOS, `rm -rf` given a symlink to a folder
 * with a slash after it deletes the folder it points at, outside the tree.
 */
const removal = (toy: Placed): string => `rm -rf ${bare(toy.folder)}`

/**
 * `folder` with no slash after it, so a call on the path acts on a
 * symlink there and not on the folder it points at.
 */
const bare = (folder: string): string => folder.replace(/\/+$/u, "")

/**
 * Why the gate touches nothing through a symlink at `toy`'s folder under
 * `root`, or undefined where none is there. The gate never puts one there,
 * and what it did through one would act on the folder it points at.
 */
const linkedFolder = (root: string, toy: Placed): string | undefined =>
  lstatSync(path.join(root, bare(toy.folder)), { throwIfNoEntry: false })?.isSymbolicLink() === true
    ? `${toy.folder} is a symlink, which the gate never puts there, so it takes nothing in or out through it. \`${removal(toy)}\` removes the link alone.`
    : undefined

/** How to take `toy` out of a tree by hand: its folder, and each of its lines still in a registry file. */
const byHand = (toy: Placed): string =>
  [
    `To take it out by hand: \`${removal(toy)}\`, and delete each of its lines still in the registry's files:`,
    ...toy.lines.map(({ file, line }) => `  ${file}: ${line}`),
  ].join("\n")

/**
 * Takes `toy` out of the tree under `root`, as much of it as is there: the
 * files of its folder, if each is there as its patch adds it
 * (`ownFilesIn`), and each of its registry lines, wherever in its file.
 * The lines are the toy's own: no other block can have one, since the gate
 * owns its folder (`addToy`). It rewrites only a file it takes a line out
 * of. Says why the toy is not out, or undefined once it is: its folder is
 * still there, as a file in it changed or was added since it went in, or
 * git did not remove a file; a line is still there; or reading or writing
 * a file failed, each with how to take it out by hand.
 */
export function takeOutToy(root: string, toy: Placed): string | undefined {
  const cannot = (why: string) => `Could not take out ${toy.folder}: ${why}\n${byHand(toy)}`
  try {
    const own = ownFilesIn(root, toy)
    let said = ""
    if (own !== undefined && own.length > 0) {
      const out = gitIn(root, "apply", "--reverse", ...includesOf(own), toy.patch)
      said = out.stderr.toString().trim()
      if (out.exitCode !== 0) return cannot(said)
    }
    for (const { file, line } of toy.lines)
      rewrite(path.join(root, file), (text) => withoutLine(text, line))
    const linked = linkedFolder(root, toy)
    if (linked !== undefined) return cannot(linked)
    const folder = path.join(root, bare(toy.folder))
    const there = () => lstatSync(folder, { throwIfNoEntry: false }) !== undefined
    // Folders with no file in them: what a take-out stopped part way leaves.
    if (own !== undefined && there() && filesUnder(root, toy.folder).length === 0)
      rmSync(folder, { recursive: true })
    if (there())
      return cannot(
        own === undefined
          ? `${toy.folder} is still in the tree: a file in it changed, or was added, since it went in, so its patch no longer takes it out.`
          : `${toy.folder} is still in the tree: git did not remove it${said === "" ? "." : `, saying: ${said}`}`,
      )
    const left = toy.lines.filter((each) => hasLine(root, each))
    return left.length === 0
      ? undefined
      : cannot(`its line is still in ${left.map(({ file }) => file).join(", ")}.`)
  } catch (error) {
    return cannot(messageOf(error))
  }
}

/**
 * Puts `toy` in the tree under `root`, as `run` does before its steps:
 * first takes out what a run that did not end left of it, then adds it.
 * Says why not, or undefined once it is in. Reading or writing a file can
 * throw, after part of the toy went in.
 */
export function putToyIn(root: string, toy: Placed): string | undefined {
  if (toyIn(root, toy)) {
    console.log(
      `The toy block in ${toy.folder} is in the tree, from a run that did not end: taking it out first.`,
    )
    const left = takeOutToy(root, toy)
    if (left !== undefined)
      return `The toy block in ${toy.folder} is in the tree, and can't be taken out. ${left}`
  }
  return addToy(root, toy)
}

/** A toy put in a tree that could not be taken out again, and why, with how to take it out by hand (`takeOutToy`). */
export interface LeftIn {
  readonly folder: string
  readonly why: string
}

/** Takes each of `toys` out of the tree under `root`, the last first: those it could not take out. */
function takeOutAll(root: string, toys: ReadonlyArray<Placed>): ReadonlyArray<LeftIn> {
  return [...toys].reverse().flatMap((toy) => {
    const why = takeOutToy(root, toy)
    return why === undefined ? [] : [{ folder: toy.folder, why }]
  })
}

/** Why toys could not all go in, and those put in that could not be taken out again. */
export interface Refused {
  readonly why: string
  readonly left: ReadonlyArray<LeftIn>
}

/**
 * Puts each of `toys` in the tree under `root`, in order. If one can't go
 * in, or putting it in throws, as a registry file it can't write makes it,
 * takes out those it put in, the last first, with the one that threw, as
 * part of it may be in. Says why, with each toy it could not take out
 * (`takeOutAll`), or undefined once all are in. It throws nothing.
 */
export function putToysIn(root: string, toys: ReadonlyArray<Placed>): Refused | undefined {
  for (const [at, toy] of toys.entries()) {
    let refused: string | undefined
    let partly = false
    try {
      refused = putToyIn(root, toy)
    } catch (error) {
      refused = `Could not put in ${toy.folder}: ${messageOf(error)}`
      partly = true
    }
    if (refused !== undefined) {
      // A later toy an earlier run left in comes out too, or is named, so
      // a run that stops here leaves no toy in the tree unsaid.
      const later = toys.slice(at + 1).flatMap((each): ReadonlyArray<LeftIn> => {
        try {
          if (!toyIn(root, each)) return []
        } catch (error) {
          return [
            {
              folder: each.folder,
              why: `Could not tell whether ${each.folder} is in the tree: ${messageOf(error)}\n${byHand(each)}`,
            },
          ]
        }
        return takeOutAll(root, [each])
      })
      return {
        why: [refused, ...later.map((each) => each.why)].join("\n"),
        left: takeOutAll(root, [...toys.slice(0, at), ...(partly ? [toy] : [])]),
      }
    }
  }
  return undefined
}

/**
 * What a run says when a check with the toys in fails: a toy may be out of
 * date with the tree, and these remake its patch.
 */
const REMAKE =
  "A toy that no longer passes may be out of date with the tree. `just gate-toy-block-put <name>` puts blocks/<name>/ in from its patch; once it passes, `just gate-toy-block-patch <name>` remakes the patch and takes the toy out."

/**
 * The exit code of a run that leaves in the tree a toy it put in, whatever
 * else happened: the tree is not as it was.
 */
const LEFT_IN = 3

/**
 * The signals that stop a run, and the exit code of a run each stopped, as
 * a shell gives a command it stops so: 128 and the signal's number.
 */
const STOP_SIGNALS = [
  { name: "SIGINT", exit: 130 },
  { name: "SIGTERM", exit: 143 },
] as const

type StopSignal = (typeof STOP_SIGNALS)[number]

/**
 * A step of a run, by what its failure means: putting the toys in or
 * taking them out (`toys`); `covered`, after whose failure no check can
 * prove anything; or a check with the toys in (`check`), which a toy out
 * of date with the tree fails, and a remade patch can fix.
 */
type StepKind = "toys" | "covered" | "check"

/** How a step of a run ended. */
interface StepResult {
  readonly name: string
  readonly kind: StepKind
  readonly passed: boolean
}

async function run(window: boolean): Promise<number> {
  const toys = toysIn(TOYS_FOLDER)
  const folders = toys.map(({ folder }) => folder)
  const fixtures = toys.flatMap(({ patch, folder }) =>
    fixturesIn(git("apply", "--numstat", patch).stdout.toString(), folder),
  )
  // A SIGINT or SIGTERM stops the step that runs and runs no more: the toys
  // are then taken out, as at the end of any run. The handlers stay until
  // they are out, so the SIGTERM a cancel sends after its SIGINT can't stop
  // the take-out.
  const interrupt = new AbortController()
  const { signal } = interrupt
  let stoppedBy: StopSignal | undefined
  const handlers = STOP_SIGNALS.map(
    (stop) =>
      [
        stop.name,
        () => {
          stoppedBy ??= stop
          interrupt.abort()
        },
      ] as const,
  )
  for (const [name, handler] of handlers) process.on(name, handler)
  const results: Array<StepResult> = []
  /** Runs `check` as the step `name`, but once interrupted, and records how it ended, but if interrupted. */
  const ran = async (
    name: string,
    kind: StepKind,
    check: () => Promise<boolean>,
  ): Promise<boolean> => {
    if (signal.aborted) return false
    const passed = await check()
    if (!signal.aborted) results.push({ name, kind, passed })
    return passed
  }
  /** The steps with the toys in, `work` their folder for reports: none after covered fails. */
  const steps = async (work: string): Promise<void> => {
    const bun = process.execPath
    const isCovered = await ran("covered", "covered", () =>
      step("covered", [bun, import.meta.path, "covered"], signal),
    )
    if (!isCovered) return
    const check = (name: string, command: ReadonlyArray<string>) =>
      ran(name, "check", () => step(name, command, signal))
    await check("typecheck", [bun, "check"])
    await check("lint", [bun, "run", "lint"])
    await check("format", [bun, "run", "fmt:check"])
    await check("knip", [bun, "run", "knip"])
    await check("unit tests", [bun, ...UNIT_TEST_ARGS])
    await ran(
      "runbooks test",
      "check",
      async () => fixtures.length > 0 && (await throughTheCli(fixtures, work, signal)),
    )
    await ran(
      "runbooks mcp",
      "check",
      async () => fixtures.length > 0 && (await throughMcp(fixtures, folders, work, signal)),
    )
    if (!window) return
    const built = await check("app build", ["just", "build"])
    await ran(
      "window",
      "check",
      async () =>
        built && fixtures.length > 0 && (await inTheWindow(fixtures, folders, work, signal)),
    )
  }
  // The toys in the tree: none until all are, as putToysIn takes out those
  // it put in when one can't go in.
  let placed: ReadonlyArray<Toy> = []
  const left: Array<LeftIn> = []
  let work: string | undefined
  try {
    const refused = putToysIn(ROOT, toys)
    if (refused === undefined) {
      placed = toys
      work = mkdtempSync(path.join(tmpdir(), "baseline-toy-"))
      await steps(work)
    } else {
      console.error(refused.why)
      left.push(...refused.left)
      results.push({ name: "toys put in", kind: "toys", passed: false })
    }
  } finally {
    const out = takeOutAll(ROOT, placed)
    left.push(...out)
    for (const { why } of left) console.error(why)
    if (placed.length > 0)
      results.push({ name: "taken out", kind: "toys", passed: out.length === 0 })
    if (work !== undefined) rmSync(work, { recursive: true, force: true })
    for (const { name, passed } of results) console.log(`${passed ? "PASS" : "FAIL"} ${name}`)
    for (const [name, handler] of handlers) process.off(name, handler)
  }
  if (left.length > 0) {
    console.error(
      `Still in the tree: ${left.map(({ folder }) => folder).join(", ")}. The run${stoppedBy === undefined ? "" : ` stopped on ${stoppedBy.name}, and`} could not take ${left.length === 1 ? "it" : "them"} out: above, each says why, and how to take it out by hand.`,
    )
    return LEFT_IN
  }
  if (stoppedBy !== undefined) {
    console.error(
      `Stopped by ${stoppedBy.name}: the run stopped, and the toys were taken out as above.`,
    )
    return stoppedBy.exit
  }
  const failed = results.filter(({ passed }) => !passed)
  if (failed.some(({ kind }) => kind === "check")) console.error(REMAKE)
  return failed.length === 0 ? 0 : 1
}

/** The patch of the toy whose folder is blocks/`name`/. */
const patchNamed = (name: string): string => path.join(TOYS_FOLDER, `${name}.patch`)

/** Puts the toy blocks/`name`/ in the tree from its patch, to change it. */
function putIn(name: string): number {
  if (!existsSync(patchNamed(name))) {
    console.error(`There is no toy ${name}: no ${path.relative(ROOT, patchNamed(name))}.`)
    return 1
  }
  const toy = toyAt(patchNamed(name))
  const refused = putToysIn(ROOT, [toy])
  if (refused !== undefined) {
    console.error(refused.why)
    for (const { why } of refused.left) console.error(why)
    return 1
  }
  console.log(
    `The toy block in ${toy.folder} is in the tree. Once it passes, \`just gate-toy-block-patch ${name}\` remakes its patch and takes it out.`,
  )
  return 0
}

/**
 * A patch's sections for the registry's files: each file that `lines` add
 * to, in path order, with its lines in one hunk. They hold no `index` line,
 * no context and no place in the file: `run` appends each line to the end
 * of its file, so a patch that named the file's blob or the lines around
 * its end would go stale whenever another block is added. The hunk header
 * is the file's start, which `git apply --numstat` counts and
 * `registryLinesOf` reads, and which no step applies (`--include` leaves
 * these sections out).
 */
export function registrySections(lines: ReadonlyArray<RegistryLine>): string {
  const files = [...new Set(lines.map(({ file }) => file))].sort()
  return files
    .flatMap((file) => {
      const added = lines.filter((each) => each.file === file).map(({ line }) => `+${line}`)
      return [
        `diff --git a/${file} b/${file}`,
        `--- a/${file}`,
        `+++ b/${file}`,
        `@@ -0,0 +1,${added.length} @@`,
        ...added,
      ]
    })
    .map((line) => `${line}\n`)
    .join("")
}

/**
 * Writes the patch of the toy blocks/`name`/ from the tree, then takes the
 * toy out: its folder, which git does not track, and each line the
 * registry's files have that git's index lacks. Each of those lines must
 * name the folder, so the patch holds only the toy's own: one toy at a
 * time, put in by `put` or by hand. The folder's files are written as git
 * diffs them, the registry's lines as `registrySections` gives them, so the
 * patch changes only when the toy does.
 */
function writePatch(name: string): number {
  const folder = `blocks/${name}/`
  const refuse = (why: string) => {
    console.error(`Can't write ${name}.patch: ${why}`)
    return 1
  }
  if (!existsSync(path.join(ROOT, folder, "block.ts")))
    return refuse(`${folder}block.ts is not in the tree.`)
  if (git("ls-files", "--", folder).stdout.toString() !== "")
    return refuse(`git tracks files in ${folder}, and a toy's folder is only ever in its patch.`)
  const added = git("add", "--intent-to-add", "--", folder)
  if (added.exitCode !== 0) return refuse(added.stderr.toString().trim())
  const diff = git(
    "-c",
    "color.ui=never",
    "diff",
    "--no-ext-diff",
    "--no-renames",
    "--full-index",
    "--unified=0",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--",
    folder,
    ...REGISTRY_FILES,
  )
  git("reset", "-q", "--", folder)
  if (diff.exitCode !== 0) return refuse(diff.stderr.toString().trim())
  const text = diff.stdout.toString()
  const ofFolder = text
    .split(/^(?=diff --git )/mu)
    .filter((section) => section.startsWith(`diff --git a/${folder}`))
  let lines: ReadonlyArray<RegistryLine>
  try {
    lines = registryLinesOf(text, folder)
  } catch (error) {
    return refuse(messageOf(error))
  }
  const others = lines.filter(({ line }) => !line.includes(`"./${name}/`))
  if (others.length > 0)
    return refuse(
      `these lines in the registry's files are not ${folder}'s: take them out, or commit them, first.\n${others.map(({ file, line }) => `${file}: ${line}`).join("\n")}`,
    )
  writeFileSync(patchNamed(name), registrySections(lines) + ofFolder.join(""))
  console.log(`Wrote ${path.relative(ROOT, patchNamed(name))}.`)
  const left = takeOutToy(ROOT, toyAt(patchNamed(name)))
  if (left !== undefined) {
    console.error(left)
    return 1
  }
  console.log(`Took the toy block in ${folder} out of the tree.`)
  return 0
}

if (import.meta.main) {
  const [command, ...flags] = process.argv.slice(2)
  const [name] = flags
  if (command === "count") process.exitCode = count()
  else if (command === "run") process.exitCode = await run(!flags.includes("--no-window"))
  else if (command === "covered" && flags.length === 0) process.exitCode = await covered()
  else if (command === "put" && name !== undefined && flags.length === 1)
    process.exitCode = putIn(name)
  else if (command === "patch" && name !== undefined && flags.length === 1)
    process.exitCode = writePatch(name)
  else {
    console.error(
      "Usage: bun baseline/gate/toyBlock.ts count | run [--no-window] | covered | put <name> | patch <name>",
    )
    process.exitCode = 2
  }
}
