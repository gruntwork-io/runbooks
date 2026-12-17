import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect, Option, Predicate, Result } from "effect"
import type { Registry } from "@runbooks/blocks-core/registry"
import type { TestCaseReport } from "@runbooks/cli/contract"
import { decodeBlockId, kindOf, parseTestFile, type TestFile } from "@runbooks/cli/testFile"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { parseRunbook } from "@runbooks/core/document/parse"

const TEST_FILE_FOLDERS: ReadonlyArray<string> = ["testdata", "blocks"]

const STAND_INS_DOCS = "https://runbooks.gruntwork.io/authoring/testing/#test-case-environment"

export type SkipProblem =
  | {
      readonly kind: "notSignIn"
      readonly file: string
      readonly test: string
      readonly step: number
      readonly block: string
      readonly tag: string | undefined
    }
  | {
      readonly kind: "neverRuns"
      readonly file: string
      readonly test: string
      readonly step: number
      readonly block: string
      readonly tag: string
    }
  | {
      readonly kind: "unreadable"
      readonly file: string
      readonly message: string
    }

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
  if (Result.isFailure(decoded))
    return [{ kind: "unreadable", file, message: decoded.failure.message }]
  const { blocks } = parsed.document
  return decoded.success.tests.flatMap((test) =>
    (test.steps ?? []).flatMap((step, index): ReadonlyArray<SkipProblem> => {
      if (step.expect !== "skip") return []
      const id = decodeBlockId(step.block)
      const node = Option.isNone(id) ? undefined : blocks.find((b) => b.id === id.value)
      if (node?.class === "credential") return []
      if (node !== undefined && kindOf(node.block) === "external")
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

function testFilesUnder(root: string, folder: string): ReadonlyArray<string> {
  return readdirSync(path.join(root, folder), { recursive: true, encoding: "utf8" })
    .filter((file) => path.basename(file) === "runbook_test.yml")
    .map((file) => path.join(folder, file))
    .filter((file) => folder !== "blocks" || file.split(path.sep)[2] === "testdata")
    .sort()
}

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

export type UnwrittenSkip =
  | { readonly kind: "neverRuns"; readonly test: string; readonly block: string }
  | {
      readonly kind: "leftAsItIs"
      readonly test: string
      readonly block: string
      readonly message: string | undefined
    }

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
