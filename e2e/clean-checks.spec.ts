import path from "node:path"
import { expect, expectCleanRunbook, test } from "./fixtures.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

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

const LOGGED = "an error the test logs on purpose"
const THROWN = "an exception the test throws on purpose"

test.describe("consoleErrors, naming what the window logs", () => {
  test.use({ consoleErrors: { named: [new RegExp(LOGGED), new RegExp(`^Error: ${THROWN}$`)] } })

  test("passes a console error and an uncaught exception the test names", async ({ launch }) => {
    const { page, errors } = await launch()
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
    expect(errors().map((e) => e.kind)).toEqual(["console", "uncaught"])
  })
})

test.describe("consoleErrors, unset", () => {
  test("fails on a console error, which the test doesn't name", async ({ launch }) => {
    const { page, errors } = await launch()
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    const logged = page.waitForEvent("console", (message) => message.type() === "error")
    await page.evaluate((text) => console.error(text), LOGGED)
    await logged
    expect(errors().map((e) => e.text)).toEqual([LOGGED])
    test.fail()
  })
})

test.describe("consoleErrors, naming an error the window never logs", () => {
  test.use({ consoleErrors: { named: [new RegExp(LOGGED)] } })

  test("fails on an error the test names that the window never logged", async ({ launch }) => {
    const { page, errors } = await launch()
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    expect(errors()).toEqual([])
    test.fail()
  })
})
