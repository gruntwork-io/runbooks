/**
 * The block coverage matrix: every block in the registry, by the
 * interactions a runbook's author relies on, each cell naming the tests
 * that cover it, or uncovered:
 *
 *   just gate-coverage   (bun baseline/gate/coverage.ts)
 *
 * prints it as markdown, with its totals.
 *
 * A cell is covered two ways:
 *
 * - By a fixture, found by reading it: each runbook a client runs
 *   (`STEP_3_FIXTURES`, which `runbooks test`, `runbooks mcp` and the
 *   window run, and the gate's `FIXTURES`, which `runbooks test` runs) is
 *   parsed with the registry, and each test case's steps say which blocks
 *   run. A reference the parser made an edge of, between two blocks that
 *   both run in one test case, covers both ends; a block a step expects
 *   `blocked` covers its wait; a block inside a page block (a chapter) that
 *   runs covers its chapter.
 * - By a test the ledger names (`LEDGER`, in ./coverageLedger.ts), by its
 *   file and title: one that drives that block, or, marked `class`, a toy of
 *   its class through the engine. Each named test must be a test in its
 *   file that runs and asserts, and a block's own must be in its folder or
 *   an e2e spec that names it (`ledgerProblems`).
 *
 * An alias's cell no test of its own covers is covered as the block it
 * names, if that block's is: the same block, with a prop or more locked.
 * A cell a block's class can't take part in is not applicable (`appliesTo`).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Predicate, Result } from "effect"
import * as registry from "@runbooks/blocks"
import type { MachineEffect } from "@runbooks/blocks-core/contract"
import {
  type AnyBlock,
  blocksOf,
  isAlias,
  type Registry,
  viewDataOf,
} from "@runbooks/blocks-core/registry"
import { appVersion } from "@runbooks/cli/appVersion"
import type { ExpectedStatus } from "@runbooks/cli/contract"
import { DEFAULT_EXPECT, kindOf, parseTestFile, type TestCase } from "@runbooks/cli/testFile"
import type { BlockNode, RunbookDocument } from "@runbooks/core/document/document"
import { loadRunbook } from "@runbooks/core/document/load"
import type { TreeNode } from "@runbooks/core/document/tree"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { FIXTURES } from "../baseline.ts"
import {
  AGENT_REFUSED,
  blockFolderOf,
  NOT_DRIVEN,
  type NotDriven,
  STEP_3_FIXTURES,
} from "../step3.ts"
import { folderOf } from "../../scripts/docs/props-table.ts"
import { LEDGER, type LedgerEntry } from "./coverageLedger.ts"
import { playwrightRuns } from "./e2eSpecs.ts"
import { caseFaultOf, caseIn, caseNamingFaultOf, codeOf, reachedBy } from "./fakes.ts"
import { patchedFixtures } from "./fixtures.ts"

const ROOT = path.resolve(import.meta.dir, "../..")

/** The interactions, in the matrix's column order. */
export const INTERACTIONS = [
  "reads",
  "formFeedsTask",
  "signInFeedsTask",
  "waits",
  "resetRerun",
  "reloadEdit",
  "trust",
  "chapters",
  "cli",
  "mcp",
  "window",
] as const
export type Interaction = (typeof INTERACTIONS)[number]

/** Each interaction as the matrix's header and legend say it. */
export const INTERACTION_TEXT: {
  readonly [I in Interaction]: { readonly head: string; readonly means: string }
} = {
  reads: {
    head: "Reads",
    means:
      "Its outputs or values are read by another block, or it reads another's: a template, `env`, `inputsId`, `envFrom` of a task, a repository.",
  },
  formFeedsTask: {
    head: "Form → task",
    means: "A form's values reach a task that runs with them: the form's row and the task's.",
  },
  signInFeedsTask: {
    head: "Sign-in → task",
    means:
      "A credential block's sign-in reaches a task's run (`envFrom`, or a git credential): the credential's row and the task's.",
  },
  waits: {
    head: "Waits",
    means: "It waits for another block before it runs, and says what it waits for.",
  },
  resetRerun: {
    head: "Reset, re-run",
    means:
      "Reset (a form's Undo Submit, a sign-out), or run again, and what its readers see between.",
  },
  reloadEdit: {
    head: "Reload, edit",
    means:
      "The runbook reloaded, edited, or opened again in a saved session, while the block holds a value, a run or a sign-in.",
  },
  trust: {
    head: "Trust",
    means: "It does nothing before the runbook is trusted, and does what it should once it is.",
  },
  chapters: { head: "Chapters", means: "It works inside a chapter, or is the chapter." },
  cli: { head: "CLI", means: "`runbooks test` runs it in a fixture." },
  mcp: { head: "MCP", means: "An agent drives it through `runbooks mcp` in a fixture." },
  window: { head: "Window", means: "The window drives it in a fixture, or an e2e spec does." },
}

const effectsOf = (block: AnyBlock): ReadonlyArray<MachineEffect> => block.effects

/** The capability each of a block's references asks of the block it names. */
const referenceCapabilities = (block: AnyBlock): ReadonlyArray<unknown> =>
  Object.values(block.references).map((reference: unknown) =>
    Predicate.hasProperty(reference, "capability") ? reference.capability : reference,
  )

/** Whether `block` can take part in `interaction`, as its class and what it declares allow. */
function takesPart(block: AnyBlock, interaction: Interaction): boolean {
  const cls = block.class
  switch (interaction) {
    case "reads":
    case "chapters":
    case "cli":
    case "mcp":
    case "window":
      return true
    case "formFeedsTask":
      return cls === "form" || cls === "task"
    case "signInFeedsTask":
      return (
        cls === "credential" ||
        (cls === "task" &&
          (effectsOf(block).includes("process") ||
            referenceCapabilities(block).some(
              (capability) => capability === "env" || capability === "git-credential",
            )))
      )
    case "waits":
      return cls === "task" || cls === "credential"
    case "resetRerun":
    case "reloadEdit":
      return cls !== "display"
    case "trust":
      return cls === "task" || cls === "credential" || viewDataOf(block) !== undefined
  }
}

/** Whether the block `tag` names, any of its variants, can take part in `interaction`. */
export const appliesTo = (reg: Registry, tag: string, interaction: Interaction): boolean =>
  blocksOf(reg, tag).some((block) => takesPart(block, interaction))

/** What covers a cell: a fixture's test case, or a test the ledger names. */
export type Evidence =
  | {
      readonly kind: "fixture"
      /** The fixture's folder, from the root. */
      readonly folder: string
      readonly testCase: string
    }
  | {
      readonly kind: "test"
      readonly file: string
      readonly title: string
      readonly level: "block" | "class"
    }

/** Which clients run a fixture's test cases. */
export interface Clients {
  readonly cli: boolean
  readonly mcp: (testCase: string) => boolean
  readonly window: boolean
}

/** A fixture's clients, and the root its folder is read under. */
interface Surfaces extends Clients {
  readonly root: string
}

/**
 * Each fixture a client runs, by its folder, with the clients that run
 * it: step 3's from the tree, and the gate's others from `gateRoot`, where
 * the gate's patches are applied, as `runbooks test` runs them there.
 */
function fixtureSurfaces(gateRoot: string): ReadonlyMap<string, Surfaces> {
  const surfaces = new Map<string, Surfaces>()
  for (const file of STEP_3_FIXTURES) {
    const folder = path.dirname(file)
    const block = blockFolderOf(folder)
    const notDriven = block === undefined ? undefined : NOT_DRIVEN[block]
    const refused = AGENT_REFUSED[folder] ?? {}
    surfaces.set(folder, {
      root: ROOT,
      cli: true,
      mcp: (testCase) => !Object.hasOwn(refused, testCase),
      window:
        notDriven === undefined ||
        notDriven.opens.includes(path.basename(folder)) ||
        Object.hasOwn(notDriven.openedBy ?? {}, path.basename(folder)),
    })
  }
  for (const file of FIXTURES) {
    const folder = path.dirname(file)
    if (!surfaces.has(folder))
      surfaces.set(folder, { root: gateRoot, cli: true, mcp: () => false, window: false })
  }
  return surfaces
}

/**
 * How a step ends, as its test case expects: `ran` for one that runs, as a
 * pass, warning or failure; `ready` for a block no test runs (one that
 * pushes) that would run; `none` for one skipped, hidden or misconfigured.
 */
type Ending = "ran" | "blocked" | "ready" | "none"

const endingOf = (expect: ExpectedStatus): Ending => {
  switch (expect) {
    case "success":
    case "warn":
    case "fail":
      return "ran"
    case "blocked":
      return "blocked"
    case "ready":
      return "ready"
    case "skip":
    case "hidden":
    case "config_error":
      return "none"
    default: {
      const unhandled: never = expect
      throw new Error(`no ending for ${String(unhandled)}`)
    }
  }
}

/** The node a step names: the first block with its id, as written or not, as the runner finds it. */
const nodeOf = (document: RunbookDocument, id: string): BlockNode | undefined =>
  document.blocks.find((node) => node.id === id || node.idAsWritten === id)

/**
 * How each block ends in `testCase`, by its index. A test with no steps
 * runs each block with an id once; a form only when its inputs name it,
 * as one they don't name may be left needing input. A display block is
 * drawn unless a step skips it.
 */
function endingsOf(document: RunbookDocument, testCase: TestCase): ReadonlyMap<number, Ending> {
  const endings = new Map<number, Ending>()
  const steps = testCase.steps ?? []
  const named = new Set(Object.keys(testCase.inputs ?? {}).map((key) => key.split(".")[0]))
  if (steps.length > 0) {
    for (const step of steps) {
      const node = nodeOf(document, step.block)
      if (node !== undefined && !endings.has(node.index))
        endings.set(node.index, endingOf(step.expect ?? DEFAULT_EXPECT))
    }
  } else {
    for (const node of document.blocks) {
      if (node.idAsWritten === undefined || node._tag !== "Configured") continue
      if (kindOf(node.block) === "external") continue
      if (node.class === "form" && !named.has(node.idAsWritten)) continue
      endings.set(node.index, "ran")
    }
  }
  // A form the inputs fill, though no step names it: `runbooks test` gives its readers the values as typed.
  for (const node of document.blocks)
    if (
      node.class === "form" &&
      node.idAsWritten !== undefined &&
      named.has(node.idAsWritten) &&
      !endings.has(node.index)
    )
      endings.set(node.index, "ran")
  for (const node of document.blocks)
    if (node.class === "display" && node._tag === "Configured" && !endings.has(node.index))
      endings.set(node.index, "ran")
  return endings
}

/** Each block's index inside a page block (a chapter), with the page block's. */
function inPages(document: RunbookDocument): ReadonlyMap<number, number> {
  const inside = new Map<number, number>()
  const walk = (node: TreeNode, page: number | undefined) => {
    let here = page
    if (node.type === "block" && typeof node["index"] === "number") {
      const index = node["index"]
      const block = document.blocks[index]
      if (page !== undefined) inside.set(index, page)
      if (block !== undefined && block.class === "display" && block.block.page !== undefined)
        here = index
    }
    for (const child of node.children ?? []) walk(child, here)
  }
  walk(document.tree, undefined)
  return inside
}

/** Which interaction an edge between `from` and `to` is: none for `dependsOn`, which only waits. */
function edgeInteractions(
  from: BlockNode,
  to: BlockNode,
  capability: string | undefined,
): ReadonlyArray<Interaction> {
  if (capability === "run") return []
  if (to.class === "credential") return from.class === "task" ? ["signInFeedsTask"] : ["reads"]
  if (to.class === "form" && from.class === "task") return ["reads", "formFeedsTask"]
  return ["reads"]
}

/** Every cell's evidence a fixture gives, by tag, then interaction. */
export type Found = Map<string, Map<Interaction, Evidence[]>>

const note = (found: Found, tag: string, interaction: Interaction, evidence: Evidence) => {
  const row = found.get(tag) ?? new Map<Interaction, Evidence[]>()
  found.set(tag, row)
  const cell = row.get(interaction) ?? []
  row.set(interaction, cell)
  if (!cell.some((e) => JSON.stringify(e) === JSON.stringify(evidence))) cell.push(evidence)
}

/** A fixture the matrix could not read, and why. */
export interface Unread {
  readonly folder: string
  readonly why: string
}

/**
 * Notes in `found` what `tests`, the test cases of the fixture in
 * `folder`, cover of `document`, its runbook, as `clients` run them.
 */
export function noteFixture(
  found: Found,
  folder: string,
  document: RunbookDocument,
  tests: ReadonlyArray<TestCase>,
  clients: Clients,
): void {
  const pages = inPages(document)
  for (const testCase of tests) {
    const evidence: Evidence = { kind: "fixture", folder, testCase: testCase.name }
    const endings = endingsOf(document, testCase)
    const ran = (index: number) => endings.get(index) === "ran"
    for (const [index, ending] of endings) {
      const node = document.blocks[index]
      if (node === undefined || (ending !== "ran" && ending !== "ready")) continue
      if (clients.cli) note(found, node.tag, "cli", evidence)
      if (clients.mcp(testCase.name)) note(found, node.tag, "mcp", evidence)
      if (clients.window) note(found, node.tag, "window", evidence)
      const page = pages.get(index)
      if (page !== undefined) {
        note(found, node.tag, "chapters", evidence)
        const chapter = document.blocks[page]
        if (chapter !== undefined) note(found, chapter.tag, "chapters", evidence)
      }
    }
    for (const edge of document.edges) {
      const from = document.blocks[edge.from]
      const to = document.blocks[edge.to]
      if (from === undefined || to === undefined) continue
      if (endings.get(edge.from) === "blocked") note(found, from.tag, "waits", evidence)
      if (!ran(edge.from) || !ran(edge.to)) continue
      const capability = edge.source._tag === "Prop" ? edge.source.capability : undefined
      for (const interaction of edgeInteractions(from, to, capability)) {
        note(found, from.tag, interaction, evidence)
        note(found, to.tag, interaction, evidence)
      }
    }
    // A show condition makes no edge, and reads the block it names.
    for (const node of document.blocks) {
      if (node.showWhen === undefined || !endings.has(node.index)) continue
      const shownBy = nodeOf(document, node.showWhen.block)
      if (shownBy === undefined || !ran(shownBy.index)) continue
      note(found, node.tag, "reads", evidence)
      note(found, shownBy.tag, "reads", evidence)
    }
    // A task's own form, written inside it: its values are the task's.
    for (const node of document.blocks) {
      if (node.nestedIn === undefined || !ran(node.nestedIn)) continue
      const task = document.blocks[node.nestedIn]
      if (task === undefined) continue
      note(found, node.tag, "formFeedsTask", evidence)
      note(found, task.tag, "formFeedsTask", evidence)
    }
  }
}

const fixtureEvidence = Effect.fnUntraced(function* (reg: Registry, gateRoot: string) {
  const found: Found = new Map()
  const unread: Unread[] = []
  for (const [folder, surfaces] of fixtureSurfaces(gateRoot)) {
    const file = path.join(surfaces.root, folder, "runbook.mdx")
    const parsed = yield* Effect.result(loadRunbook(file, reg, { appVersion: appVersion() }))
    if (Result.isFailure(parsed) || parsed.success._tag !== "Parsed") {
      unread.push({ folder, why: "its runbook doesn't open" })
      continue
    }
    const document = parsed.success.document
    const testFile = yield* Effect.result(
      parseTestFile(
        `${folder}/runbook_test.yml`,
        readFileSync(path.join(surfaces.root, folder, "runbook_test.yml"), "utf8"),
      ),
    )
    if (Result.isFailure(testFile)) {
      unread.push({ folder, why: testFile.failure.message })
      continue
    }
    noteFixture(found, folder, document, testFile.success.tests, surfaces)
  }
  return { found, unread: unread as ReadonlyArray<Unread> }
})

/** The test files the ledger names, as its check reads them. */
export interface TestFiles {
  /** A file's text, by its path from the root, or undefined where there is no such file. */
  readonly text: (file: string) => string | undefined
  /** Whether Playwright runs the spec at that path (`playwrightRuns`). */
  readonly runs: (file: string) => boolean
}

/** The repository's own test files. */
export async function repoTestFiles(): Promise<TestFiles> {
  return {
    text: (file) => {
      const at = path.join(ROOT, file)
      return existsSync(at) ? readFileSync(at, "utf8") : undefined
    },
    runs: await playwrightRuns(),
  }
}

/** The block a tag names, or the one its alias names: the tag its folder is named for. */
const baseTagOf = (reg: Registry, tag: string): string => {
  const entry = reg[tag]
  return entry !== undefined && isAlias(entry) ? entry.of : tag
}

/**
 * Whether `code`, a test's text with its comments blanked, names a block:
 * its tag as a word, as `<Inputs` or a title does, or its folder in a path,
 * as `blocks/inputs` or `"blocks", "inputs"` to `path.join`.
 */
const namesBlock = (code: string, tag: string, folder: string): boolean =>
  new RegExp(`\\b${tag}\\b|\\bblocks(?:/|["'\`]\\s*,\\s*["'\`])${folder}\\b`, "u").test(code)

/**
 * What is wrong with `ledger`, one line each: a file that isn't there, a
 * test that is no test that runs and asserts (`caseFaultOf`: a describe,
 * a skipped or todo test, one left unrun by a focused `only`, a title in
 * a comment or string, a body that
 * asserts nothing), an e2e file Playwright doesn't run, a tag the registry
 * doesn't have, and a test that isn't its block's. A block's test is in
 * its folder, or is an e2e test that names the block, as a spec drives
 * several: in what it reaches (`reachedBy`), its own text, its describes'
 * titles and the constants and helpers of its file it uses. Another test
 * of its spec naming the block doesn't make it the block's.
 */
export function ledgerProblems(
  reg: Registry,
  files: TestFiles,
  ledger: ReadonlyArray<LedgerEntry> = LEDGER,
): ReadonlyArray<string> {
  return ledger.flatMap((entry) => {
    const source = files.text(entry.file)
    if (source === undefined)
      return [`${entry.file} is not there, which the ledger names for "${entry.title}"`]
    const test = `${entry.file}'s "${entry.title}"`
    const fault = caseFaultOf(source, entry.title, entry.file)
    const code = codeOf(source, entry.file)
    const span = caseIn(code, entry.title)
    // A title that is no test is faulted above, and is not also called another block's.
    const named = span === undefined ? code.text : reachedBy(code, span)
    const inE2e = entry.file.startsWith("e2e/")
    return [
      ...(fault === undefined ? [] : [`${test} ${fault}`]),
      ...(inE2e && !files.runs(entry.file)
        ? [`${test} is in e2e/, but ${entry.file} is not a spec Playwright runs`]
        : []),
      ...("tags" in entry ? entry.tags : []).flatMap((tag) => {
        if (!Object.hasOwn(reg, tag)) return [`${test}: ${tag} is no block in the registry`]
        const folder = folderOf(baseTagOf(reg, tag))
        return entry.file.startsWith(`blocks/${folder}/`) ||
          (inE2e && namesBlock(named, tag, folder))
          ? []
          : [
              `${test} is not ${tag}'s: it is not in blocks/${folder}/, nor an e2e spec that names ${tag} or its folder`,
            ]
      }),
    ]
  })
}

/**
 * What is wrong with the specs `notDriven` (NOT_DRIVEN) says open each
 * fixture of a block the window's step 3 spec does not drive, one line
 * each: a spec that isn't there, one in e2e/ that Playwright doesn't run,
 * and a fixture that no test of its spec that runs and asserts names
 * (`caseNamingFaultOf`, by the rules `ledgerProblems` holds a ledger's test
 * to: a name in a comment or outside a test, a skipped test or one left
 * unrun by a focused `only`, a body that
 * asserts nothing). A fixture of an entry's `opens` is the entry's `spec`'s,
 * and one of its `openedBy` is the spec it gives.
 */
export function notDrivenOpenProblems(
  files: TestFiles,
  notDriven: Readonly<Record<string, NotDriven>> = NOT_DRIVEN,
): ReadonlyArray<string> {
  return Object.entries(notDriven).flatMap(([folder, { spec, opens, openedBy = {} }]) => {
    const fixture = (name: string) => `blocks/${folder}/testdata/${name}`
    const bySpec = new Map<string, Array<string>>()
    for (const [file, name] of [
      ...opens.map((each) => [spec, each] as const),
      ...Object.entries(openedBy).map(([each, other]) => [other, each] as const),
    ])
      bySpec.set(file, [...(bySpec.get(file) ?? []), name])
    return [...bySpec].flatMap(([specFile, fixtures]) => {
      const file = `e2e/${specFile}`
      const named = `which NOT_DRIVEN's ${folder} entry names to open ${fixtures.map(fixture).join(", ")}`
      const source = files.text(file)
      if (source === undefined) return [`${file} is not there, ${named}`]
      if (!files.runs(file)) return [`${file} is not a spec Playwright runs, ${named}`]
      return fixtures.flatMap((each) => {
        const fault = caseNamingFaultOf(source, each, file)
        return fault === undefined ? [] : [`${file} does not open ${fixture(each)}: ${fault}`]
      })
    })
  })
}

/** A cell of the matrix. */
export type Cell =
  | { readonly kind: "na" }
  | { readonly kind: "covered"; readonly by: ReadonlyArray<Evidence> }
  /** Only a toy of its class covers it, through the engine. */
  | { readonly kind: "class"; readonly by: ReadonlyArray<Evidence> }
  /** An alias's, covered only as the block it names: the same block, a prop or more locked. */
  | { readonly kind: "alias"; readonly of: string }
  | { readonly kind: "uncovered" }

export type Matrix = ReadonlyMap<string, ReadonlyMap<Interaction, Cell>>

/** The tests the ledger names for `tag`'s `interaction`: its own, then its classes'. */
function ledgerEvidence(
  reg: Registry,
  ledger: ReadonlyArray<LedgerEntry>,
  tag: string,
  interaction: Interaction,
) {
  const classes = new Set(blocksOf(reg, tag).map((block) => block.class))
  const own: Evidence[] = []
  const ofClass: Evidence[] = []
  for (const entry of ledger) {
    if (!entry.covers.includes(interaction)) continue
    const evidence = { kind: "test" as const, file: entry.file, title: entry.title }
    if ("tags" in entry && entry.tags.includes(tag)) own.push({ ...evidence, level: "block" })
    if ("classes" in entry && entry.classes.some((cls) => classes.has(cls)))
      ofClass.push({ ...evidence, level: "class" })
  }
  return { own, ofClass }
}

/** The matrix, from the fixtures' evidence and the ledger's. */
export function buildMatrix(
  reg: Registry,
  found: Found,
  ledger: ReadonlyArray<LedgerEntry> = LEDGER,
): Matrix {
  const matrix = new Map<string, Map<Interaction, Cell>>()
  const aliasOf = (tag: string): string | undefined => {
    const entry = reg[tag]
    return entry !== undefined && isAlias(entry) ? entry.of : undefined
  }
  // Each alias after the block it names, whose cells it may take.
  const tags = Object.keys(reg).sort(
    (a, b) =>
      Number(aliasOf(a) !== undefined) - Number(aliasOf(b) !== undefined) || a.localeCompare(b),
  )
  for (const tag of tags) {
    const row = new Map<Interaction, Cell>()
    for (const interaction of INTERACTIONS) {
      if (!appliesTo(reg, tag, interaction)) {
        row.set(interaction, { kind: "na" })
        continue
      }
      const fixtures = found.get(tag)?.get(interaction) ?? []
      const { own, ofClass } = ledgerEvidence(reg, ledger, tag, interaction)
      const by = [...fixtures, ...own]
      const of = aliasOf(tag)
      row.set(
        interaction,
        by.length > 0
          ? { kind: "covered", by }
          : of !== undefined && matrix.get(of)?.get(interaction)?.kind === "covered"
            ? { kind: "alias", of }
            : ofClass.length > 0
              ? { kind: "class", by: ofClass }
              : { kind: "uncovered" },
      )
    }
    matrix.set(tag, row)
  }
  return new Map([...matrix].sort(([a], [b]) => a.localeCompare(b)))
}

/** How many cells of `matrix` are of each kind. */
export function totals(matrix: Matrix): { readonly [K in Cell["kind"]]: number } {
  const counts = { na: 0, covered: 0, class: 0, alias: 0, uncovered: 0 }
  for (const row of matrix.values()) for (const cell of row.values()) counts[cell.kind]++
  return counts
}

/** The interactions that aren't a client running a fixture. */
const NOT_CLIENTS: ReadonlyArray<Interaction> = INTERACTIONS.filter(
  (interaction) => interaction !== "cli" && interaction !== "mcp" && interaction !== "window",
)

/**
 * Each block whose row covers no interaction but a client running it: no
 * test of it reading or being read, feeding or being fed, waiting, reset,
 * reloaded, trusted or in a chapter.
 */
export const emptyRows = (matrix: Matrix): ReadonlyArray<string> =>
  [...matrix].flatMap(([tag, row]) =>
    NOT_CLIENTS.some((interaction) => row.get(interaction)?.kind === "covered") ? [] : [tag],
  )

/** Where the tests that cover a cell no fixture does are named. */
export const LEDGER_FILE = "baseline/gate/coverageLedger.ts"

/** A block whose row covers no interaction but a client running it, and what to add. */
export const emptyRowMessage = (tag: string): string =>
  `${tag}: no fixture or test of it covers an interaction but a client running it. Add a fixture where it reads or is read, waits, or runs in a chapter, or name its test of a reset, reload or trust in ${LEDGER_FILE}.`

/** Each cell no fixture or test covers, with its block's tag and its interaction. */
export const uncoveredCells = (
  matrix: Matrix,
): ReadonlyArray<{ readonly tag: string; readonly interaction: Interaction }> =>
  [...matrix].flatMap(([tag, row]) =>
    INTERACTIONS.filter((interaction) => row.get(interaction)?.kind === "uncovered").map(
      (interaction) => ({ tag, interaction }),
    ),
  )

/** A cell nothing covers, and what to add. */
export const uncoveredMessage = ({
  tag,
  interaction,
}: ReturnType<typeof uncoveredCells>[number]): string =>
  `${tag}, ${interaction}: no fixture or test covers it (${INTERACTION_TEXT[interaction].head}). Add a fixture that does, or name a test of it in ${LEDGER_FILE} with ${interaction} in its covers.`

/**
 * What is wrong with the matrix and what it reads, one line each, each
 * saying what to change: a fixture it couldn't read, a ledger entry that
 * doesn't hold, a spec that doesn't open a fixture NOT_DRIVEN says it does
 * (`notDrivenOpenProblems`), a block whose row covers no interaction but a client
 * running it, and a cell nothing covers.
 */
export function coverageProblems(
  reg: Registry,
  found: Found,
  unread: ReadonlyArray<Unread>,
  files: TestFiles,
  ledger: ReadonlyArray<LedgerEntry> = LEDGER,
): ReadonlyArray<string> {
  const matrix = buildMatrix(reg, found, ledger)
  return [
    ...unread.map(({ folder, why }) => `${folder}: ${why}`),
    ...ledgerProblems(reg, files, ledger).map((problem) => `${LEDGER_FILE}: ${problem}`),
    ...notDrivenOpenProblems(files),
    ...emptyRows(matrix).map(emptyRowMessage),
    ...uncoveredCells(matrix).map(uncoveredMessage),
  ]
}

const describeEvidence = (evidence: Evidence): string =>
  evidence.kind === "fixture"
    ? `fixture ${evidence.folder} "${evidence.testCase}"`
    : `${evidence.file} "${evidence.title}"${evidence.level === "class" ? " (a toy of its class)" : ""}`

const MARK: { readonly [K in Cell["kind"]]: string } = {
  na: "n/a",
  covered: "yes",
  class: "class",
  alias: "alias",
  uncovered: "**no**",
}

/** The matrix as markdown: the table, the legend, the totals, then each cell's tests. */
export function toMarkdown(matrix: Matrix): string {
  const head = `| Block | ${INTERACTIONS.map((i) => INTERACTION_TEXT[i].head).join(" | ")} |`
  const rule = `|---|${INTERACTIONS.map(() => "---").join("|")}|`
  const rows = [...matrix].map(
    ([tag, row]) =>
      `| ${tag} | ${INTERACTIONS.map((i) => MARK[row.get(i)?.kind ?? "na"]).join(" | ")} |`,
  )
  const count = totals(matrix)
  const legend = INTERACTIONS.map(
    (i) => `- **${INTERACTION_TEXT[i].head}**: ${INTERACTION_TEXT[i].means}`,
  )
  const cells = [...matrix].flatMap(([tag, row]) =>
    INTERACTIONS.flatMap((i) => {
      const cell = row.get(i)
      if (cell === undefined || cell.kind === "na") return []
      if (cell.kind === "uncovered") return [`- ${tag}, ${INTERACTION_TEXT[i].head}: uncovered`]
      if (cell.kind === "alias") return [`- ${tag}, ${INTERACTION_TEXT[i].head}: as ${cell.of}`]
      return [
        `- ${tag}, ${INTERACTION_TEXT[i].head}: ${cell.by.slice(0, 3).map(describeEvidence).join("; ")}${cell.by.length > 3 ? ` (and ${cell.by.length - 3} more)` : ""}`,
      ]
    }),
  )
  return [
    "# Block coverage",
    "",
    head,
    rule,
    ...rows,
    "",
    `${count.covered} covered, ${count.alias} only as the block an alias names, ${count.class} by a toy of the class only, ${count.uncovered} uncovered, ${count.na} not applicable.`,
    "",
    ...legend,
    "",
    "## Each cell's tests",
    "",
    ...cells,
    "",
  ].join("\n")
}

/** What every fixture covers, and each it couldn't read, the gate's read as it patches them. */
export async function readFixtures(
  reg: Registry,
): Promise<{ readonly found: Found; readonly unread: ReadonlyArray<Unread> }> {
  const work = mkdtempSync(path.join(tmpdir(), "block-coverage-"))
  try {
    const patched = patchedFixtures(work)
    if ("problem" in patched) throw new Error(patched.problem)
    return await Effect.runPromise(
      fixtureEvidence(reg, work).pipe(Effect.provide(NodeFileSystemLive)),
    )
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { found, unread } = await readFixtures(registry)
  const problems = coverageProblems(registry, found, unread, await repoTestFiles())
  for (const problem of problems) console.error(problem)
  process.stdout.write(toMarkdown(buildMatrix(registry, found)))
  if (problems.length > 0) process.exitCode = 1
}
