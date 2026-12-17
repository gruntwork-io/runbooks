import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const DEMO = path.join(import.meta.dirname, "..", "testdata", "feature-demos", "output-options")

const WORDS = "Waiting for list_regions to run. The options come from its output."

test.describe("Options from a block's output that has not run", () => {
  test("a drop-down and a list say what they wait for, with a link to the block, until it runs, then list its options", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [DEMO] })
    await expectCleanRunbook(page)
    await trust(page)

    const template = page.locator("#runbook-block-region_settings")
    const location = template.getByTestId("field-Location")
    const allowed = template.getByTestId("field-AllowedLocations")
    await expect(location.getByTestId("options-waiting-Location")).toHaveText(WORDS)
    await expect(allowed.getByTestId("options-waiting-AllowedLocations")).toHaveText(WORDS)
    await expect(location.getByRole("combobox")).toHaveCount(0)
    await expect(allowed.locator("input, button[role=combobox]")).toHaveCount(0)
    await expect(template.getByTestId("field-Size").getByRole("combobox")).toBeVisible()
    const backup = page.locator("#runbook-block-backup").getByTestId("field-BackupLocation")
    await expect(backup.getByTestId("options-waiting-BackupLocation")).toHaveText(WORDS)
    await expect(backup.getByRole("combobox")).toHaveCount(0)

    const regions = page.locator("#runbook-block-list_regions")
    await location.getByRole("link", { name: "list_regions" }).click()
    await expect(regions).toBeInViewport()
    await expect(regions).toBeFocused()

    await regions.getByRole("button", { name: "Run", exact: true }).click()
    await expect(regions).toHaveAttribute("data-status", "Done")
    await expect(page.getByTestId(/^options-waiting-/)).toHaveCount(0)
    await expect(location.getByRole("combobox", { name: "Location" }).locator("option")).toHaveText(
      [
        "East US (eastus)",
        "West US 2 (westus2)",
        "North Europe (northeurope)",
        "Sweden Central (swedencentral)",
      ],
    )
    await expect(allowed.getByRole("combobox", { name: "Allowed Locations" })).toBeVisible()
    await expect(backup.getByRole("combobox")).toBeVisible()
  })
})
