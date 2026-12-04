/**
 * The baseline gate's toy blocks: a block added in one folder and the
 * registry's lines runs in the app, in `runbooks test` and in
 * `runbooks mcp`, of each class but those NO_TOY names. Each toy is a
 * patch in toys/, named for its folder, that adds blocks/<name>/ (the
 * block, its docs, a fixture, and a view if it has one) and its lines in
 * blocks/index.ts and, with a view, blocks/views.ts. toyBlock.test.ts
 * checks that they cover each class (`uncovered`).
 *
 *   just gate-toy-block-count   (bun baseline/gate/toyBlock.ts count)
 *   just gate-toy-block         (bun baseline/gate/toyBlock.ts run)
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
 * runs the typecheck, lint, format check, knip and the unit tests a block
 * added must pass (`UNIT_TESTS`); runs the toys' fixtures through
 * `runbooks test`, then through `runbooks mcp` as an agent
 * (baseline/step3Fixtures.test.ts); builds the app and drives them in the
 * window (e2e/step-3-fixtures.spec.ts). It then takes the folders and
 * those lines out again, so the tree is as it was, byte for byte, and
 * exits 1 if any step failed. A run killed before it took the toys out
 * leaves them in, or part of them; the next run takes out what is there
 * first. `--no-window` leaves out the build and the window, for a machine
 * where an e2e run would take the screen.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Option, Schema } from "effect"
import { BlockClass } from "@runbooks/blocks-core/contract"
import { TestReport } from "@runbooks/cli/contract"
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

/** The most lines a block may add outside its folder: its line in each of the registry's two files, the view map's only if it has a view. */
export const REGISTRY_LINES = 2

/**
 * The registry's files a toy may add its lines to: the blocks', the views'
 * and the in-process credential providers'.
 */
export const REGISTRY_FILES = ["blocks/index.ts", "blocks/views.ts", "blocks/inProcess.ts"] as const

/**
 * A toy block, as its patch's block.ts declares it: its folder, its tag,
 * its class, whether its `references` lists a prop, so it names another
 * block, and whether its `outputs` gives any.
 */
export interface ToyBlock {
  readonly folder: string
  readonly tag: string
  readonly class: BlockClass
  readonly namesABlock: boolean
  readonly givesOutputs: boolean
}

/** The lines `patch` adds to `file`, each without its "+", in order. */
function linesAddedTo(patch: string, file: string): ReadonlyArray<string> {
  const added: string[] = []
  let at: string | undefined
  for (const text of patch.split("\n")) {
    const header = /^diff --git a\/\S+ b\/(\S+)$/u.exec(text)
    if (header) at = header[1]
    else if (at === file && text.startsWith("+") && !text.startsWith("+++"))
      added.push(text.slice(1))
  }
  return added
}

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

/**
 * `patch`'s toy block, read from the block.ts it adds, as oxfmt writes it:
 * each of `name`, `class`, `references` and, but in a display block,
 * `outputs`, a property of the block on a line of its own. A patch that
 * adds no block.ts, or more than one, or whose block.ts doesn't say one of
 * these so, throws, naming what it lacks.
 */
export function toyOf(patch: string): ToyBlock {
  const folder = folderOf(patch)
  const lines = linesAddedTo(patch, `${folder}block.ts`)
  const property = (name: string): string | undefined => {
    const found = lines.flatMap((line) => {
      const value = new RegExp(`^ {2}${name}: (.+?),?$`, "u").exec(line)?.[1]
      return value === undefined ? [] : [value]
    })
    if (found.length > 1) throw new Error(`${folder}block.ts has ${found.length} lines of ${name}`)
    return found[0]
  }
  const needed = (name: string): string => {
    const value = property(name)
    if (value === undefined)
      throw new Error(`${folder}block.ts has no line \`  ${name}: ...,\` of its own`)
    return value
  }
  const tag = /^"(\w+)"$/u.exec(needed("name"))?.[1]
  if (tag === undefined) throw new Error(`${folder}block.ts's name is not a string literal`)
  const decoded = Schema.decodeUnknownOption(BlockClass)(/^"(\w+)"$/u.exec(needed("class"))?.[1])
  if (Option.isNone(decoded)) throw new Error(`${folder}block.ts's class is not a block class`)
  const outputs = property("outputs")
  return {
    folder,
    tag,
    class: decoded.value,
    namesABlock: needed("references") !== "{}",
    givesOutputs: outputs !== undefined && outputs !== "() => ({})",
  }
}

/**
 * The classes the gate has no toy of, each with why: a block of it needs
 * more than its folder and the registry's lines.
 */
export const NO_TOY: Readonly<Partial<Record<BlockClass, string>>> = {
  credential:
    "A credential block names its provider, which is not in its folder: a plugin binary from gruntwork-io/runbooks-plugins, pinned in resources/plugins.lock and fetched by `just fetch-plugins`, or an in-process provider wired by name in packages/app-main/src/engine.ts and packages/cli/src/credentialProviders.ts, as GitAuth's `git` is. Its fake (blocks/<name>/fake.ts, with its line in blocks/fakes.ts) serves only a run from source with RUNBOOKS_FAKE_CREDENTIALS=1: without it, `runbooks test` fails the block with providerFailed, as no plugin of that name is installed.",
}

/** A toy the gate adds: its block, its patch's path, and the lines it adds outside its folder. */
export interface Toy extends ToyBlock {
  readonly patch: string
  readonly lines: ReadonlyArray<RegistryLine>
}

/** The toy the patch at `patch` adds. */
export function toyAt(patch: string): Toy {
  const text = readFileSync(patch, "utf8")
  const block = toyOf(text)
  return { ...block, patch, lines: registryLinesOf(text, block.folder) }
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
 * What `toys` leave unproven: each class the contract has with no toy, but
 * those `noToy` names, and a task that names another block and gives
 * outputs, if no toy is one.
 */
export function uncovered(
  toys: ReadonlyArray<ToyBlock>,
  noToy: Readonly<Partial<Record<BlockClass, string>>> = NO_TOY,
): ReadonlyArray<string> {
  const classes = BlockClass.literals.filter(
    (each) => !Object.hasOwn(noToy, each) && !toys.some((toy) => toy.class === each),
  )
  const reads = toys.some((toy) => toy.class === "task" && toy.namesABlock && toy.givesOutputs)
  return reads ? classes : [...classes, "a task that names another block and gives outputs"]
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

/**
 * Whether any of `toy` is in the tree under `root`: its folder, as its
 * patch adds it, or any of its registry lines, as a run killed before it
 * took the toy out leaves them.
 */
export function toyIn(root: string, toy: Placed): boolean {
  return (
    gitIn(root, "apply", "--reverse", "--check", includeOf(toy), toy.patch).exitCode === 0 ||
    toy.lines.some((each) => hasLine(root, each))
  )
}

/**
 * Adds `toy` to the tree under `root`: its folder from its patch, and each
 * registry line at the end of its file. Says why not, or undefined once it
 * is in.
 */
export function addToy(root: string, toy: Placed): string | undefined {
  const applied = gitIn(root, "apply", includeOf(toy), toy.patch)
  // The toy's folder is the gate's: a block of the tree's own there fails
  // here, so no line of the registry's can be the toy's but one the gate wrote.
  if (applied.exitCode !== 0)
    return `The toy's folder does not apply: ${toy.folder} is the gate's own, and the tree may hold nothing there.\n${applied.stderr.toString()}`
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
 * Takes `toy` out of the tree under `root`, as much of it as is there: its
 * folder, and each of its registry lines, wherever in its file. The lines
 * are the toy's own: no other block can have one, since the gate owns its
 * folder (`addToy`). It rewrites only a file it takes a line out of. Says
 * why the toy is not out, or undefined once it is: its folder is still
 * there, as a file in it changed or was added since it went in, so its
 * patch no longer takes it out; a line is still there; or reading or
 * writing a file failed.
 */
export function takeOutToy(root: string, toy: Placed): string | undefined {
  const cannot = (why: string) => `Could not take out ${toy.folder}: ${why}`
  try {
    if (gitIn(root, "apply", "--reverse", "--check", includeOf(toy), toy.patch).exitCode === 0) {
      const out = gitIn(root, "apply", "--reverse", includeOf(toy), toy.patch)
      if (out.exitCode !== 0) return cannot(out.stderr.toString().trim())
    }
    for (const { file, line } of toy.lines)
      rewrite(path.join(root, file), (text) => withoutLine(text, line))
    if (existsSync(path.join(root, toy.folder)))
      return cannot(
        `${toy.folder} is still in the tree: a file in it changed, or was added, since it went in, so its patch no longer takes it out.`,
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

/**
 * Puts each of `toys` in the tree under `root`, in order. If one can't go
 * in, or putting it in throws, as a registry file it can't write makes it,
 * takes out those it put in, the last first, with the one that threw, as
 * part of it may be in. Says why, naming each toy it could not take out
 * and why (`takeOutToy`), or undefined once all are in. It throws nothing.
 */
export function putToysIn(root: string, toys: ReadonlyArray<Placed>): string | undefined {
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
      const added = [...toys.slice(0, at), ...(partly ? [toy] : [])].reverse()
      return [refused, ...added.flatMap((each) => takeOutToy(root, each) ?? [])].join("\n")
    }
  }
  return undefined
}

/**
 * What a run says when a step with the toys in fails: a toy may be out of
 * date with the tree, and these remake its patch.
 */
const REMAKE =
  "A toy that no longer passes may be out of date with the tree. `just gate-toy-block-put <name>` puts blocks/<name>/ in from its patch; once it passes, `just gate-toy-block-patch <name>` remakes the patch and takes the toy out."

/** The exit code of a run a SIGINT stopped, as a shell gives a command it stops so. */
const INTERRUPTED = 130

async function run(window: boolean): Promise<number> {
  const toys = toysIn(TOYS_FOLDER)
  const folders = toys.map(({ folder }) => folder)
  const fixtures = toys.flatMap(({ patch, folder }) =>
    fixturesIn(git("apply", "--numstat", patch).stdout.toString(), folder),
  )
  // A SIGINT stops the step that runs and runs no more: the toys are then
  // taken out, as at the end of any run.
  const interrupt = new AbortController()
  const { signal } = interrupt
  const onInterrupt = () => interrupt.abort()
  process.on("SIGINT", onInterrupt)
  const results: Array<readonly [string, boolean]> = []
  /** Runs `check` as the step `name`, but once interrupted, and records how it ended, but if interrupted. */
  const ran = async (name: string, check: () => Promise<boolean>): Promise<boolean> => {
    if (signal.aborted) return false
    const passed = await check()
    if (!signal.aborted) results.push([name, passed])
    return passed
  }
  // The toys in the tree: none until all are, as putToysIn takes out those
  // it put in when one can't go in.
  let placed: ReadonlyArray<Toy> = []
  let work: string | undefined
  try {
    const refused = putToysIn(ROOT, toys)
    if (refused !== undefined) {
      console.error(refused)
      results.push(["toys put in", false])
      return 1
    }
    placed = toys
    const folder = mkdtempSync(path.join(tmpdir(), "baseline-toy-"))
    work = folder
    const bun = process.execPath
    await ran("typecheck", () => step("typecheck", [bun, "check"], signal))
    await ran("lint", () => step("lint", [bun, "run", "lint"], signal))
    await ran("format", () => step("format", [bun, "run", "fmt:check"], signal))
    await ran("knip", () => step("knip", [bun, "run", "knip"], signal))
    await ran("unit tests", () => step("unit tests", [bun, "test", ...UNIT_TESTS], signal))
    await ran(
      "runbooks test",
      async () => fixtures.length > 0 && (await throughTheCli(fixtures, folder, signal)),
    )
    await ran(
      "runbooks mcp",
      async () => fixtures.length > 0 && (await throughMcp(fixtures, folders, folder, signal)),
    )
    if (window) {
      const built = await ran("app build", () => step("app build", ["just", "app-build"], signal))
      await ran(
        "window",
        async () =>
          built && fixtures.length > 0 && (await inTheWindow(fixtures, folders, folder, signal)),
      )
    }
  } finally {
    const left = [...placed].reverse().flatMap((toy) => takeOutToy(ROOT, toy) ?? [])
    for (const why of left) console.error(why)
    if (placed.length > 0) results.push(["taken out", left.length === 0])
    if (work !== undefined) rmSync(work, { recursive: true, force: true })
    for (const [name, ok] of results) console.log(`${ok ? "PASS" : "FAIL"} ${name}`)
    process.off("SIGINT", onInterrupt)
  }
  if (signal.aborted) {
    console.error("Interrupted: the run stopped, and the toys were taken out as above.")
    return INTERRUPTED
  }
  const failed = results.filter(([, ok]) => !ok)
  if (failed.some(([name]) => name !== "taken out" && name !== "toys put in")) console.error(REMAKE)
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
    console.error(refused)
    return 1
  }
  console.log(
    `The toy block in ${toy.folder} is in the tree. Once it passes, \`just gate-toy-block-patch ${name}\` remakes its patch and takes it out.`,
  )
  return 0
}

/**
 * Writes the patch of the toy blocks/`name`/ from the tree, then takes the
 * toy out: its folder, which git does not track, and each line the
 * registry's files have that git's index lacks. Each of those lines must
 * name the folder, so the patch holds only the toy's own: one toy at a
 * time, put in by `put` or by hand.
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
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--",
    folder,
    ...REGISTRY_FILES,
  )
  git("reset", "-q", "--", folder)
  if (diff.exitCode !== 0) return refuse(diff.stderr.toString().trim())
  const text = diff.stdout.toString()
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
  writeFileSync(patchNamed(name), text)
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
  else if (command === "put" && name !== undefined && flags.length === 1)
    process.exitCode = putIn(name)
  else if (command === "patch" && name !== undefined && flags.length === 1)
    process.exitCode = writePatch(name)
  else {
    console.error(
      "Usage: bun baseline/gate/toyBlock.ts count | run [--no-window] | put <name> | patch <name>",
    )
    process.exitCode = 2
  }
}
