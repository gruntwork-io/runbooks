/**
 * The fixtures' checks that a window is clean, end to end, each failing on
 * what it is for. `expectCleanRunbook` fails on a runbook's warnings, a
 * part the window can't show, and a block's Configuration errors, each
 * with the name of the list it found something in. The teardown's check of
 * the errors the window logs (`consoleErrors`) fails on one the test
 * doesn't name, and on one it names that the window never logged: it runs
 * after the test's body, so its failing is the test's expected failure
 * (`test.fail()`).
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

/** The text of each error the tests below have the window log. */
const LOGGED = "an error the test logs on purpose"
const THROWN = "an exception the test throws on purpose"

test.describe("consoleErrors, naming what the window logs", () => {
  test.use({ consoleErrors: [new RegExp(LOGGED), new RegExp(`^Error: ${THROWN}$`)] })

  test("passes a console error and an uncaught exception the test names", async ({ launch }) => {
    const { page } = await launch()
    const logged = page.waitForEvent("console", (message) => message.type() === "error")
    await page.evaluate((text) => console.error(text), LOGGED)
    await logged
    const thrown = page.waitForEvent("pageerror")
    await page.evaluate((text) => {
      setTimeout(() => {
        throw new Error(text)
      })
    }, THROWN)
    await thrown
  })
})

test.describe("consoleErrors, naming nothing", () => {
  test.use({ consoleErrors: [] })

  test("fails on a console error the test doesn't name", async ({ launch }) => {
    test.fail()
    const { page } = await launch()
    const logged = page.waitForEvent("console", (message) => message.type() === "error")
    await page.evaluate((text) => console.error(text), LOGGED)
    await logged
  })
})

test.describe("consoleErrors, naming an error the window never logs", () => {
  test.use({ consoleErrors: [new RegExp(LOGGED)] })

  test("fails on an error the test names that the window never logged", async ({ launch }) => {
    test.fail()
    await launch()
  })
})
