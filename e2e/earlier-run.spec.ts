import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust, INSECURE_SESSION_KEY } from "./fixtures.ts"

const RUNBOOK = fs.realpathSync(
  path.join(import.meta.dirname, "..", "blocks", "azure-auth", "testdata", "earlier-run"),
)

const ENVIRONMENT = {
  RUNBOOKS_FAKE_CREDENTIALS: "1",
  CI_ARM_CLIENT_ID: "00000000-0000-0000-0000-0000000a9901",
  CI_ARM_TENANT_ID: "00000000-0000-0000-0000-0000000c0501",
  CI_ARM_CLIENT_SECRET: "fake-azure-secret-0001",
  ...INSECURE_SESSION_KEY,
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
    await expect(first.page.getByText(WORDS)).toHaveCount(0)
    await expect(
      first.page.getByTestId("field-Subscription").locator(".form-earlier-run"),
    ).toHaveCount(0)
    await first.app.close()

    const { page } = await launch({ args: [RUNBOOK], env: ENVIRONMENT })
    const resumed = blockOf(page, "read_landing_zone")
    await expect(resumed).toHaveAttribute("data-status", "Done")
    await expect(resumed.getByText(WORDS)).toHaveCount(2)
    await expect(resumed.getByRole("button", { name: /^View Outputs \(2\)/ })).toContainText(WORDS)
    await expect(blockOf(page, "plain")).toHaveAttribute("data-status", "Done")
    await expect(blockOf(page, "plain").getByText(WORDS)).toHaveCount(0)
    const field = page.getByTestId("field-Subscription")
    await expect(field.locator(".form-earlier-run")).toHaveText(
      "From an earlier run of read_landing_zone. Run it again to refresh.",
    )
    await expect(field.getByRole("link", { name: "read_landing_zone" })).toBeVisible()
    await expect(page.getByTestId("field-Region").locator(".form-earlier-run")).toHaveCount(0)
    await expect(blockOf(page, "azure").getByText("Signed in.")).toBeVisible()
    await resumed.getByRole("button", { name: "Run", exact: true }).click()
    await expect(resumed.getByText(WORDS)).toHaveCount(0)
    await expect(resumed).toHaveAttribute("data-status", "Done")
    await expect(field.locator(".form-earlier-run")).toHaveCount(0)
  })
})
