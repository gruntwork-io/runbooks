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
import { Option, Schema } from "effect"
import { BlockClass, BlockId } from "@runbooks/blocks-core/contract"
import { isAlias, isChooser, type Registry } from "@runbooks/blocks-core/registry"
import { appVersion } from "@runbooks/cli/appVersion"
import { TestReport } from "@runbooks/cli/contract"
import { targetsOf, type TestFile } from "@runbooks/cli/testFile"
import type { RunbookDocument } from "@runbooks/core/document/document"
import { parseRunbook } from "@runbooks/core/document/parse"
import { describeVerdict, testFilesOf, type Verdict, verdictOf, verdictPassed } from "./fixtures.ts"

const ROOT = path.resolve(import.meta.dir, "../..")

const decodeBlockId = Schema.decodeUnknownOption(BlockId)

export const TOYS_FOLDER = path.join(import.meta.dir, "toys")

export const TOY_FOLDERS_VARIABLE = "RUNBOOKS_TOY_FOLDERS"

/** The unit tests a toy can change, run with the toys in: all of scripts/ but LEFT_OUT. TOY_FOLDERS_VARIABLE has author-text's guard and cli open only the toys' fixtures, since the Unit Tests jobs open every block's. Not the feature list's: a toy has no row. */
export const UNIT_TESTS = [
  "blocks/index.test.ts",
  "blocks/views.test.ts",
  "blocks/trustGate.test.ts",
  "blocks/anyRunbook.test.ts",
  "blocks/approvedRun.test.ts",
  "blocks/credentialEnvironment.test.ts",
  "blocks/credentialOutputs.test.ts",
  "blocks/envGroups.test.ts",
  "blocks/fakes.test.ts",
  "blocks/heldRequests.test.ts",
  "blocks/oneUserMembers.test.ts",
  "blocks/returningSignIn.test.ts",
  "blocks/unusedEffects.test.ts",
  "scripts",
  "baseline/baseline.test.ts",
] as const

/** Tests that no toy can change, by why. */
export const LEFT_OUT = {
  readNoToy: [
    "scripts/apt-tries.test.ts",
    "scripts/author-text/gitAddressLink.test.ts",
    "scripts/bun-install.test.ts",
    "scripts/oxlint-plugin.test.ts",
    "scripts/plugins/lock.test.ts",
    "scripts/release-skill/capture.test.ts",
    "scripts/release.test.ts",
    "scripts/source/cli-spawns-use-hygiene-env.test.ts",
    "scripts/source/comment-budget.test.ts",
    "scripts/source/git-in-tests.test.ts",
  ],
  loadTheRegistryForOtherBlocks: [
    "blocks/submittedSignIn.test.ts",
    "blocks/suggest.test.ts",
    "scripts/author-text/celebration.test.ts",
    "scripts/author-text/problemCounts.test.ts",
    "scripts/author-text/runLine.test.ts",
    "scripts/source/repo-within-limits.test.ts",
  ],
  runAProgramOnOtherBlocks: [
    "scripts/cli/compile.test.ts",
    "scripts/cli/templateChanges.test.ts",
    "scripts/justfile.test.ts",
  ],
  askWhatAnotherStepAsks: [
    "scripts/packages.test.ts",
    "scripts/source/unsafe-casts.test.ts",
    "scripts/worker-bundle.test.ts",
  ],
  askOnlyOfAChoiceByClass: ["scripts/fifth-class.test.ts"],
} as const

export const UNIT_TEST_ARGS: ReadonlyArray<string> = [
  "test",
  "--isolate",
  "--parallel=4",
  ...Object.values(LEFT_OUT)
    .flat()
    .map((file) => `--path-ignore-patterns=${file}`),
  ...UNIT_TESTS,
]

export const REGISTRY_LINES = 2

export const REGISTRY_FILES = ["blocks/index.ts", "blocks/views.ts", "blocks/inProcess.ts"] as const

export function folderOf(patch: string): string {
  const files = [...patch.matchAll(/^diff --git a\/\S+ b\/(blocks\/[^/]+\/)block\.ts$/gmu)].map(
    ([, folder = ""]) => folder,
  )
  const [folder] = files
  if (folder === undefined || files.length > 1)
    throw new Error(`A toy's patch adds one blocks/<name>/block.ts; this one adds ${files.length}`)
  return folder
}

export interface Toy {
  readonly patch: string
  readonly folder: string
  readonly lines: ReadonlyArray<RegistryLine>
}

export function toyAt(patch: string): Toy {
  const text = readFileSync(patch, "utf8")
  const folder = folderOf(text)
  return { patch, folder, lines: registryLinesOf(text, folder) }
}

export const patchesIn = (folder: string): ReadonlyArray<string> =>
  readdirSync(folder)
    .filter((name) => name.endsWith(".patch"))
    .sort()
    .map((name) => path.join(folder, name))

export const toysIn = (folder: string): ReadonlyArray<Toy> => patchesIn(folder).map(toyAt)

export interface ToyBlock {
  readonly folder: string
  readonly tag: string
  readonly class: BlockClass
  readonly namesABlock: boolean
  readonly givesOutputs: boolean
  readonly blocked: boolean
}

export interface ToyFixture {
  readonly document: RunbookDocument
  readonly testFile: TestFile
}

const BLOCK_LINE = /^export \{ \w+ as (\w+) \} from "\.\/([\w-]+)\/block\.ts"$/u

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
        (steps ?? []).some(({ block, expect }) => {
          const id = decodeBlockId(block)
          return Option.isSome(id) && ids.has(id.value) && expect === "blocked"
        }),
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

const TASK_THAT_WAITS =
  "a task that names another block and gives outputs, which a step of its fixture expects blocked"

export function uncovered(toys: ReadonlyArray<ToyBlock>): ReadonlyArray<string> {
  const classes = BlockClass.literals.filter((each) => !toys.some((toy) => toy.class === each))
  const waits = toys.some(
    (toy) => toy.class === "task" && toy.namesABlock && toy.givesOutputs && toy.blocked,
  )
  return waits ? classes : [...classes, TASK_THAT_WAITS]
}

export function linesOutside(
  numstat: string,
  folder: string,
): ReadonlyArray<{ readonly file: string; readonly added: number }> {
  return numstat
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [added = "", , file = ""] = line.split("\t")
      if (!/^\d+$/u.test(added)) throw new Error(`Not a line count in --numstat: ${line}`)
      return { file, added: Number(added) }
    })
    .filter(({ file, added }) => !file.startsWith(folder) && added > 0)
}

export function registryLines(outside: ReadonlyArray<{ readonly added: number }>): {
  readonly total: number
  readonly fits: boolean
} {
  const total = outside.reduce((sum, { added }) => sum + added, 0)
  return { total, fits: total <= REGISTRY_LINES }
}

export function fixturesIn(numstat: string, folder: string): ReadonlyArray<string> {
  const pattern = new RegExp(`^${folder}testdata/[^/]+/runbook_test\\.yml$`, "u")
  return numstat
    .split("\n")
    .map((line) => line.split("\t")[2] ?? "")
    .filter((file) => pattern.test(file))
    .map((file) => path.dirname(file))
}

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

const PlaywrightStatus = Schema.Literals(["passed", "failed", "timedOut", "skipped", "interrupted"])

const PlaywrightTest = Schema.Struct({
  expectedStatus: PlaywrightStatus,
  results: Schema.Array(Schema.Struct({ status: PlaywrightStatus })),
})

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

interface WindowTest {
  readonly titles: ReadonlyArray<string>
  readonly ended: typeof PlaywrightStatus.Type | "not run"
  readonly passed: boolean
}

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

async function step(
  name: string,
  command: ReadonlyArray<string>,
  signal: AbortSignal,
  env: Readonly<Record<string, string>> = {},
): Promise<boolean> {
  if (signal.aborted) return false
  const given = Object.entries(env).map(([variable, value]) => `${variable}=${value}`)
  console.log(`== ${name}: ${[...given, ...command].join(" ")}`)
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

export const cliPassed = (ran: boolean, verdict: Verdict): boolean =>
  ran && verdictPassed(verdict) && verdict.passed > 0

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
      folders.join("|"),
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

export interface RegistryLine {
  readonly file: string
  readonly line: string
}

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

const linesOf = (text: string): ReadonlyArray<string> => (text === "" ? [] : text.split(/(?<=\n)/u))

const withoutEnding = (line: string): string => line.replace(/\r?\n$/u, "")

export function withLine(text: string, line: string): string {
  const lines = linesOf(text)
  if (lines.some((each) => withoutEnding(each) === line)) return text
  const ending = text.includes("\r\n") ? "\r\n" : "\n"
  const last = lines.at(-1)
  return last === undefined || last.endsWith("\n")
    ? `${text}${line}${ending}`
    : `${text}${ending}${line}`
}

export function withoutLine(text: string, line: string): string {
  const lines = linesOf(text)
  const kept = lines.filter((each) => withoutEnding(each) !== line)
  if (kept.length === lines.length) return text
  const joined = kept.join("")
  return lines.at(-1) === line ? joined.replace(/\r?\n$/u, "") : joined
}

export type Placed = Pick<Toy, "patch" | "folder" | "lines">

const includeOf = ({ folder }: Placed) => `--include=${folder}*`

const gitIn = (root: string, ...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })

const hasLine = (root: string, { file, line }: RegistryLine): boolean =>
  linesOf(readFileSync(path.join(root, file), "utf8")).some((each) => withoutEnding(each) === line)

function filesUnder(root: string, folder: string): ReadonlyArray<string> {
  const at = path.join(root, bare(folder))
  const stat = lstatSync(at, { throwIfNoEntry: false })
  if (stat === undefined) return []
  if (!stat.isDirectory()) return [path.relative(root, at)]
  return readdirSync(at, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
}

const filesAddedUnder = (patch: string, folder: string): ReadonlySet<string> =>
  new Set(
    [...patch.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gmu)].flatMap(([, file = ""]) =>
      file.startsWith(folder) ? [file] : [],
    ),
  )

function ownFilesIn(root: string, toy: Placed): ReadonlyArray<string> | undefined {
  const present = filesUnder(root, toy.folder)
  if (present.length === 0) return present
  const added = filesAddedUnder(readFileSync(toy.patch, "utf8"), toy.folder)
  if (!present.every((file) => added.has(file))) return undefined
  const asAdded = gitIn(root, "apply", "--reverse", "--check", ...includesOf(present), toy.patch)
  return asAdded.exitCode === 0 ? present : undefined
}

const includesOf = (files: ReadonlyArray<string>) => files.map((file) => `--include=${file}`)

export function toyIn(root: string, toy: Placed): boolean {
  return (ownFilesIn(root, toy)?.length ?? 0) > 0 || toy.lines.some((each) => hasLine(root, each))
}

export function addToy(root: string, toy: Placed): string | undefined {
  const linked = linkedFolder(root, toy)
  if (linked !== undefined) return linked
  const applied = gitIn(root, "apply", includeOf(toy), toy.patch)
  if (applied.exitCode !== 0) {
    const patch = path.relative(root, toy.patch)
    const said = applied.stderr.toString().trim()
    const readable = gitIn(root, "apply", "--numstat", toy.patch).exitCode === 0
    return readable
      ? `${toy.folder} is the gate's own, and the tree holds files there that ${patch} does not add as they are. If a run left them, \`${removal(toy)}\` removes them.\n${said}`
      : `${patch} does not apply: ${said}`
  }
  for (const { file, line } of toy.lines)
    rewrite(path.join(root, file), (text) => withLine(text, line))
  return undefined
}

function rewrite(at: string, change: (text: string) => string): void {
  const text = readFileSync(at, "utf8")
  const changed = change(text)
  if (changed !== text) writeFileSync(at, changed)
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** On macOS, `rm -rf link/` deletes the files of the folder the symlink `link` points at. */
const removal = (toy: Placed): string => `rm -rf ${bare(toy.folder)}`

const bare = (folder: string): string => folder.replace(/\/+$/u, "")

const linkedFolder = (root: string, toy: Placed): string | undefined =>
  lstatSync(path.join(root, bare(toy.folder)), { throwIfNoEntry: false })?.isSymbolicLink() === true
    ? `${toy.folder} is a symlink, which the gate never puts there, so it takes nothing in or out through it. \`${removal(toy)}\` removes the link alone.`
    : undefined

const byHand = (toy: Placed): string =>
  [
    `To take it out by hand: \`${removal(toy)}\`, and delete each of its lines still in the registry's files:`,
    ...toy.lines.map(({ file, line }) => `  ${file}: ${line}`),
  ].join("\n")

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

export interface LeftIn {
  readonly folder: string
  readonly why: string
}

function takeOutAll(root: string, toys: ReadonlyArray<Placed>): ReadonlyArray<LeftIn> {
  return [...toys].reverse().flatMap((toy) => {
    const why = takeOutToy(root, toy)
    return why === undefined ? [] : [{ folder: toy.folder, why }]
  })
}

export interface Refused {
  readonly why: string
  readonly left: ReadonlyArray<LeftIn>
}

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

const REMAKE =
  "A toy that no longer passes may be out of date with the tree. `just gate-toy-block-put <name>` puts blocks/<name>/ in from its patch; once it passes, `just gate-toy-block-patch <name>` remakes the patch and takes the toy out."

const LEFT_IN = 3

const STOP_SIGNALS = [
  { name: "SIGINT", exit: 130 },
  { name: "SIGTERM", exit: 143 },
] as const

type StopSignal = (typeof STOP_SIGNALS)[number]

type StepKind = "toys" | "covered" | "check"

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
  // A GitHub cancel sends SIGINT, then SIGTERM, so the handlers stay until the toys are out.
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
  const steps = async (work: string): Promise<void> => {
    const bun = process.execPath
    const isCovered = await ran("covered", "covered", () =>
      step("covered", [bun, import.meta.path, "covered"], signal),
    )
    if (!isCovered) return
    const check = (
      name: string,
      command: ReadonlyArray<string>,
      env?: Readonly<Record<string, string>>,
    ) => ran(name, "check", () => step(name, command, signal, env))
    await check("typecheck", [bun, "check"])
    await check("lint", [bun, "run", "lint"])
    await check("format", [bun, "run", "fmt:check"])
    await check("knip", [bun, "run", "knip"])
    await check("unit tests", [bun, ...UNIT_TEST_ARGS], {
      [TOY_FOLDERS_VARIABLE]: folders.map((folder) => path.basename(folder)).join(","),
    })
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

const patchNamed = (name: string): string => path.join(TOYS_FOLDER, `${name}.patch`)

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
