/**
 * Outputs from an earlier run, end to end: a runbook's script reads an
 * AzureAuth sign-in and writes outputs, the app closes and opens the
 * runbook again, and the resumed session says those outputs are from an
 * earlier run (`BlockView.fromEarlierRun`): on the block, on its outputs,
 * and under the form field that reads them, until the script runs again.
 * The sign-in is the fake Azure provider's (RUNBOOKS_FAKE_CREDENTIALS=1,
 * blocks/azure-auth/fake.ts), found in the environment, so no click signs
 * in. Every launch has its own mock Keychain's key, the same one
 * (fixtures.ts); Linux CI takes the hardcoded key only when asked.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const RUNBOOK = fs.realpathSync(
  path.join(import.meta.dirname, "..", "blocks", "azure-auth", "testdata", "earlier-run"),
)

/** The fake Azure provider, a client secret in the environment it finds, and the key Linux CI lacks. */
const ENVIRONMENT = {
  RUNBOOKS_FAKE_CREDENTIALS: "1",
  CI_ARM_CLIENT_SECRET: "fake-azure-secret-0001",
  RUNBOOKS_TEST_INSECURE_SESSION_KEY: "1",
}

const WORDS = "From an earlier run: run again to refresh"

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

test.describe("Outputs from an earlier run", () => {
  test("a resumed script that read an Azure sign-in says its outputs are from an earlier run, on the block, its outputs and the field that reads them, until it runs again", async ({
    launch,
  }) => {
    const first = await launch({ args: [RUNBOOK], env: ENVIRONMENT })
    await expectCleanRunbook(first.page)
    await trust(first.page)
    const read = blockOf(first.page, "read_landing_zone")
    await expect(blockOf(first.page, "azure").getByText("Signed in.")).toBeVisible()
    await read.getByRole("button", { name: "Run", exact: true }).click()
    await expect(read).toHaveAttribute("data-status", "Done")
    await blockOf(first.page, "plain").getByRole("button", { name: "Run", exact: true }).click()
    await expect(blockOf(first.page, "plain")).toHaveAttribute("data-status", "Done")
    // Outputs of a run in this session are not from an earlier one, and the field reads them as they are.
    await expect(first.page.getByText(WORDS)).toHaveCount(0)
    await expect(
      first.page.getByTestId("field-Subscription").locator(".form-earlier-run"),
    ).toHaveCount(0)
    await first.app.close()

    const { page } = await launch({ args: [RUNBOOK], env: ENVIRONMENT })
    const resumed = blockOf(page, "read_landing_zone")
    await expect(resumed).toHaveAttribute("data-status", "Done")
    // The block, under its status, and its outputs' bar: two badges.
    await expect(resumed.getByText(WORDS)).toHaveCount(2)
    await expect(resumed.getByRole("button", { name: /^View Outputs \(2\)/ })).toContainText(WORDS)
    // A script that read nothing outside the session is not badged.
    await expect(blockOf(page, "plain")).toHaveAttribute("data-status", "Done")
    await expect(blockOf(page, "plain").getByText(WORDS)).toHaveCount(0)
    // The field whose default reads the outputs says so, and links the block.
    const field = page.getByTestId("field-Subscription")
    await expect(field.locator(".form-earlier-run")).toHaveText(
      "From an earlier run of read_landing_zone. Run it again to refresh.",
    )
    await expect(field.getByRole("link", { name: "read_landing_zone" })).toBeVisible()
    await expect(page.getByTestId("field-Region").locator(".form-earlier-run")).toHaveCount(0)
    // Nothing waits for the badge: the block runs, and its new outputs have none.
    await expect(blockOf(page, "azure").getByText("Signed in.")).toBeVisible()
    await resumed.getByRole("button", { name: "Run", exact: true }).click()
    await expect(resumed.getByText(WORDS)).toHaveCount(0)
    await expect(resumed).toHaveAttribute("data-status", "Done")
    await expect(field.locator(".form-earlier-run")).toHaveCount(0)
  })
})
