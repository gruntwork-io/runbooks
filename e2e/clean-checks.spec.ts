/**
 * The fixtures' check that a window draws a runbook clean, end to end:
 * `expectCleanRunbook` fails on a runbook's warnings, a part the window
 * can't show, and a block's Configuration errors, each with the name of
 * the list it found something in.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import path from "node:path"
import { expect, expectCleanRunbook, test } from "./fixtures.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

/** The message `check` failed with, or undefined when it passed. */
const failureOf = (check: Promise<void>): Promise<string | undefined> =>
  check.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )

test.describe("expectCleanRunbook", () => {
  test("fails on warnings it isn't given, and then on a block's Configuration errors", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("misconfigured")] })
    expect(await failureOf(expectCleanRunbook(page))).toMatch(/^Warnings\n/)
    expect(
      await failureOf(
        expectCleanRunbook(page, { warnings: [/`colour` prop/, /`awsAuthId` still works/] }),
      ),
    ).toMatch(/^Configuration errors\n/)
  })

  test("fails on a part the window can't show", async ({ launch }) => {
    const { page } = await launch({ args: [runbook("untrusted-markup")] })
    expect(await failureOf(expectCleanRunbook(page))).toMatch(/^the parts the window can't show\n/)
  })
})
