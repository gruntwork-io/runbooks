/**
 * A form field whose options are another block's output, end to end: until
 * that block has run, a drop-down or a list says "Waiting for <block> to
 * run. The options come from its output." in place of its control, as 0.35
 * and earlier did, with a link to the block, which takes the person to its
 * frame. Once the block has run the control lists the options. It runs on
 * the feature demo testdata/feature-demos/output-options: a Template whose
 * Location is a drop-down and AllowedLocations a list of the regions a
 * script outputs, and an Inputs block with a drop-down of the same.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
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
    // Both say it in place of a control: no drop-down to pick from, and no box to type regions in.
    await expect(location.getByTestId("options-waiting-Location")).toHaveText(WORDS)
    await expect(allowed.getByTestId("options-waiting-AllowedLocations")).toHaveText(WORDS)
    await expect(location.getByRole("combobox")).toHaveCount(0)
    await expect(allowed.locator("input, button[role=combobox]")).toHaveCount(0)
    // A field whose options are written in the runbook has its drop-down, and so does an Inputs block's, waiting.
    await expect(template.getByTestId("field-Size").getByRole("combobox")).toBeVisible()
    const backup = page.locator("#runbook-block-backup").getByTestId("field-BackupLocation")
    await expect(backup.getByTestId("options-waiting-BackupLocation")).toHaveText(WORDS)
    await expect(backup.getByRole("combobox")).toHaveCount(0)

    // The link goes to the block, and focuses its frame.
    const regions = page.locator("#runbook-block-list_regions")
    await location.getByRole("link", { name: "list_regions" }).click()
    await expect(regions).toBeInViewport()
    await expect(regions).toBeFocused()

    // Once the block has run, each says nothing of it and lists what the script output.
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
