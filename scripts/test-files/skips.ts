/**
 * The repository's own runbook tests skip a block only where the skip is
 * the test (the human, 2026-11-30): on a sign-in block, whose `expect:
 * skip` looks for a login and passes only when it finds none. Any other
 * block's `expect: skip` doesn't run it, and checks nothing.
 *
 * - `writtenSkips` reads a test file and its runbook: each step that
 *   expects `skip` of a block whose class, in the registry, isn't
 *   "credential" is a problem. One a test never runs, such as a pull
 *   request block, is expected `ready` or `blocked` instead. skips.test.ts
 *   runs it over every test file under testdata/ and blocks/<block>/testdata/.
 * - `unwrittenSkips` reads a report of `runbooks test --output json`: a
 *   test with no steps runs each block once, and the runner skips a form
 *   the test's inputs don't name when it needs input, and an external
 *   block, with no `expect: skip` written. Only a run knows which forms
 *   need input, so the gate (baseline/gate/fixtures.ts) and step 3's
 *   fixtures (baseline/step3Fixtures.test.ts), which run the fixtures,
 *   judge their reports with it.
 */
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect, Predicate, Result } from "effect"
import { type Registry, resolveNode } from "@runbooks/blocks-core/registry"
import type { TestCaseReport } from "@runbooks/cli/contract"
import { kindOf, parseTestFile, type TestFile } from "@runbooks/cli/testFile"
import { configErrors } from "@runbooks/core/document/document"
import { parseRunbook } from "@runbooks/core/document/parse"

/** Where the repository's own runbook tests are, from its root. */
const TEST_FILE_FOLDERS: ReadonlyArray<string> = ["testdata", "blocks"]

/** Where testing.mdx says how a test runs a block against stand-in tools and fakes. */
const STAND_INS_DOCS = "https://runbooks.gruntwork.io/authoring/testing/#test-case-environment"

/** A step that skips a block it shouldn't, or a test file the check can't read. */
export type SkipProblem =
  | {
      readonly kind: "notSignIn"
      readonly file: string
      readonly test: string
      /** The step's index in the test, from 1. */
      readonly step: number
      readonly block: string
      /** The block's tag, or undefined when the runbook has no such block. */
      readonly tag: string | undefined
    }
  | {
      /** A block a test never runs (`kindOf`'s "external"), such as a pull request block. */
      readonly kind: "neverRuns"
      readonly file: string
      readonly test: string
      readonly step: number
      readonly block: string
      readonly tag: string
    }
  | {
      /** A test file the check can't read, or whose runbook doesn't open or can't be read. */
      readonly kind: "unreadable"
      readonly file: string
      /** What is wrong, starting where: the test file, or its line. */
      readonly message: string
    }

/** What a problem says to the author, and what to change. */
export function skipMessage(problem: SkipProblem): string {
  switch (problem.kind) {
    case "notSignIn": {
      const step = `${problem.file}: test "${problem.test}", step ${problem.step}`
      if (problem.tag === undefined)
        return `${step}: expect: skip of "${problem.block}", which the runbook doesn't have, checks nothing. Name a block the runbook has.`
      return `${step}: expect: skip of <${problem.tag}> "${problem.block}", which isn't a sign-in block, doesn't run it and checks nothing. Run it with what it expects, giving it stand-ins for the tools it calls and fakes for what it reaches (${STAND_INS_DOCS}), leave it out of the steps, or, where it waits for a sign-in block that finds no login, expect blocked.`
    }
    case "neverRuns":
      return `${problem.file}: test "${problem.test}", step ${problem.step}: expect: skip of <${problem.tag}> "${problem.block}", which a test never runs, checks nothing. Expect ready, which checks that it would run, or, where it waits, blocked.`
    case "unreadable":
      return problem.message
  }
}

/**
 * The skips of `testFile`, the file at `file` (as messages show it), that
 * aren't of a sign-in block of `runbook`, the runbook next to it.
 */
export function writtenSkips(
  registry: Registry,
  appVersion: string,
  file: string,
  testFile: string,
  runbook: { readonly path: string; readonly text: string },
): ReadonlyArray<SkipProblem> {
  const parsed = parseRunbook(runbook.text, registry, { file: runbook.path, appVersion })
  if (parsed._tag === "Invalid")
    return [
      {
        kind: "unreadable",
        file,
        message: `${file}: its runbook doesn't open, so the check can't tell which blocks sign in: ${configErrors(
          parsed,
        )
          .map((error) => error.message)
          .join("; ")}`,
      },
    ]
  const decoded = Effect.runSync(Effect.result(parseTestFile(file, testFile)))
  // Its message starts with the file, at the line.
  if (Result.isFailure(decoded))
    return [{ kind: "unreadable", file, message: decoded.failure.message }]
  const { blocks } = parsed.document
  return decoded.success.tests.flatMap((test) =>
    (test.steps ?? []).flatMap((step, index): ReadonlyArray<SkipProblem> => {
      if (step.expect !== "skip") return []
      // The block the runner runs for the step: the first with the id, as written or not.
      const node = blocks.find((b) => b.id === step.block || b.idAsWritten === step.block)
      if (node?.class === "credential") return []
      const block = node === undefined ? undefined : resolveNode(registry, node)?.block
      if (node !== undefined && block !== undefined && kindOf(block) === "external")
        return [
          {
            kind: "neverRuns",
            file,
            test: test.name,
            step: index + 1,
            block: step.block,
            tag: node.tag,
          },
        ]
      return [
        {
          kind: "notSignIn",
          file,
          test: test.name,
          step: index + 1,
          block: step.block,
          tag: node?.tag,
        },
      ]
    }),
  )
}

/** Each `runbook_test.yml` under `folder` of `root`, from the root, sorted. */
function testFilesUnder(root: string, folder: string): ReadonlyArray<string> {
  return readdirSync(path.join(root, folder), { recursive: true, encoding: "utf8" })
    .filter((file) => path.basename(file) === "runbook_test.yml")
    .map((file) => path.join(folder, file))
    .filter((file) => folder !== "blocks" || file.split(path.sep)[2] === "testdata")
    .sort()
}

/**
 * The skips of every test file under testdata/ and blocks/<block>/testdata/
 * of the repository at `root` that aren't of a sign-in block.
 */
export function repositorySkips(
  registry: Registry,
  appVersion: string,
  root: string,
): ReadonlyArray<SkipProblem> {
  return TEST_FILE_FOLDERS.flatMap((folder) => testFilesUnder(root, folder)).flatMap((file) => {
    const runbook = path.join(root, path.dirname(file), "runbook.mdx")
    let text: string
    try {
      text = readFileSync(runbook, "utf8")
    } catch (error) {
      const message =
        Predicate.hasProperty(error, "code") && error.code === "ENOENT"
          ? `${file}: it has no runbook.mdx next to it.`
          : `${file}: its runbook.mdx can't be read: ${error instanceof Error ? error.message : String(error)}`
      return [{ kind: "unreadable", file, message } as const]
    }
    return writtenSkips(registry, appVersion, file, readFileSync(path.join(root, file), "utf8"), {
      path: runbook,
      text,
    })
  })
}

/**
 * A step a report says was skipped, though no step of its test file says
 * so: a block a test never runs, which the runner expected to skip, or a
 * form the run left as it is, with the runner's message saying why.
 */
export type UnwrittenSkip =
  | { readonly kind: "neverRuns"; readonly test: string; readonly block: string }
  | {
      readonly kind: "leftAsItIs"
      readonly test: string
      readonly block: string
      readonly message: string | undefined
    }

/**
 * The steps of `tests`, a report's test cases of the test file `testFile`,
 * that were skipped in a test with no steps, `steps: []` too. There the
 * runner expects each block to succeed but an external block, which it
 * expects to skip, and it skips a form the test's inputs don't name when
 * the form needs input. (A sign-in
 * block there that finds no login is skipped too, and fails the test, as
 * it was expected to succeed.) In a test with steps, a step is skipped
 * only as written, which `writtenSkips` checks, or as a sign-in block that
 * finds no login.
 */
export function unwrittenSkips(
  testFile: TestFile,
  tests: ReadonlyArray<TestCaseReport>,
): ReadonlyArray<UnwrittenSkip> {
  const noSteps = new Set(
    testFile.tests.filter((test) => (test.steps ?? []).length === 0).map((test) => test.name),
  )
  return tests
    .filter((test) => noSteps.has(test.name))
    .flatMap((test) =>
      test.steps
        .filter((step) => step.actual === "skip")
        .map((step): UnwrittenSkip =>
          step.expected === "skip"
            ? { kind: "neverRuns", test: test.name, block: step.block }
            : { kind: "leftAsItIs", test: test.name, block: step.block, message: step.message },
        ),
    )
}

/** What an unwritten skip says to the author, and what to change. */
export function unwrittenSkipMessage(skip: UnwrittenSkip): string {
  const skipped = `test "${skip.test}" has no steps, and its run skipped "${skip.block}"`
  switch (skip.kind) {
    case "neverRuns":
      return `${skipped}, which a test never runs: list the test's steps, with one that expects it ready, which checks that it would run, or, where it waits, blocked.`
    case "leftAsItIs":
      return `${skipped}${
        skip.message === undefined ? "" : ` (${skip.message})`
      }: give the block its values in the test's inputs, or list the test's steps.`
  }
}
