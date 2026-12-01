/**
 * Skips no step wrote, in the repository's own runbook tests. A skip is
 * the test only on a sign-in block, whose `expect: skip` looks for a login
 * and passes only when it finds none (the human, 2026-11-30): any other
 * skip checks nothing.
 *
 * `unwrittenSkips` reads a report of `runbooks test --output json`: a test
 * with no steps runs each block once, and the runner skips a form the
 * test's inputs don't name when it needs input, and an external block,
 * with no `expect: skip` written. Only a run knows which forms need input,
 * so the gate (baseline/gate/fixtures.ts) and step 3's fixtures
 * (baseline/step3Fixtures.test.ts), which run the fixtures, judge their
 * reports with it.
 */
import type { TestCaseReport } from "@runbooks/cli/contract"
import type { TestFile } from "@runbooks/cli/testFile"

/** A step a report says was skipped, though no step of its test file says so. */
export interface UnwrittenSkip {
  readonly test: string
  readonly block: string
  readonly message: string | undefined
}

/**
 * The steps of `tests`, a report's test cases of the test file `testFile`,
 * that were skipped in a test with no steps. There the runner expects each
 * block to succeed but an external block, which it skips, and it skips a
 * form the test's inputs don't name when the form needs input. (A sign-in
 * block there that finds no login is skipped too, and fails the test, as
 * it was expected to succeed.) In a test with steps, a step is skipped
 * only as written, or as a sign-in block that finds no login.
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
        .map((step) => ({ test: test.name, block: step.block, message: step.message })),
    )
}

/** What an unwritten skip says to the author, and what to change. */
export function unwrittenSkipMessage(skip: UnwrittenSkip): string {
  return `test "${skip.test}" has no steps, and its run skipped "${skip.block}"${
    skip.message === undefined ? "" : ` (${skip.message})`
  }: give the block its values in the test's inputs, or list the test's steps.`
}
