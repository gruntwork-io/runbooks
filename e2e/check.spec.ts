/**
 * Check in the window, end to end: Check's test runbooks
 * (blocks/check/testdata) opened in place and trusted through the trust
 * prompt, then run in the window as their runbook_test.yml runs them,
 * block by block, with the Check button: each block's status, log and
 * outputs as the window shows them, and "Checking" while one runs.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "check", "testdata", name)

test.describe("Check in the window", () => {
  test("runs end-to-end's checks with Check: a pass, a warning that gives its output and says its warnMessage, and a fail", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    await expectCleanRunbook(page)
    const tools = page.locator("#runbook-block-tools")
    const disk = page.locator("#runbook-block-disk")
    const report = page.locator("#runbook-block-report")
    const missing = page.locator("#runbook-block-missing")
    await trust(page)

    await expect(tools.locator(".block-status")).toHaveText("Ready")
    // disk reads tools' output and variables.
    await expect(disk.getByText("Waiting for:")).toBeVisible()
    await expect(page.getByRole("button", { name: "Run", exact: true })).toHaveCount(0)

    await tools.getByRole("button", { name: "Check", exact: true }).click()
    await expect(tools).toHaveAttribute("data-status", "Done")
    await expect(tools).toHaveAttribute("data-outcome", "success")
    await expect(tools.getByLabel("Log output", { exact: true })).toHaveText(
      /^\[[\dTZ:-]+\] \[INFO\] +looking for bash\n$/,
    )
    await expect(tools.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText(["shell"])
    await expect(tools.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText(["bash"])

    await disk.getByRole("button", { name: "Check", exact: true }).click()
    await expect(disk).toHaveAttribute("data-outcome", "warning")
    // Its warnMessage, in place of "Done, with warnings".
    await expect(disk.locator(".block-status")).toHaveText("Low on disk space")
    // The log_warn line, then why a warning still gives its outputs.
    await expect(disk.getByLabel("Log output", { exact: true })).toHaveText(
      /^\[[\dTZ:-]+\] \[WARN\] +less than 5GB free\nThe script exited with code 2, a warning: its outputs are kept, and the blocks after it can run\.\n$/,
    )
    await expect(disk.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText(["4GB"])

    await report.getByRole("button", { name: "Check", exact: true }).click()
    await expect(report).toHaveAttribute("data-status", "Done")
    await expect(report).toHaveAttribute("data-outcome", "success")

    await missing.getByRole("button", { name: "Check", exact: true }).click()
    await expect(missing.locator(".block-status")).toHaveText(
      "Failed: The script exited with code 1.",
    )
    // A failed check can run again.
    await expect(missing.getByRole("button", { name: "Check", exact: true })).toBeVisible()
  })

  test("says Checking while a check runs, and offers Cancel in place of Check", async ({
    launch,
  }, testInfo) => {
    // The check waits for this file (blocks/check/testdata/waits).
    const go = testInfo.outputPath("go")
    fs.mkdirSync(path.dirname(go), { recursive: true })
    const { page } = await launch({ args: [testdata("waits")], env: { CHECK_GO_FILE: go } })
    await expectCleanRunbook(page)
    const waits = page.locator("#runbook-block-waits")
    await trust(page)

    await waits.getByRole("button", { name: "Check", exact: true }).click()
    await expect(waits.locator(".block-status")).toHaveText("Checking")
    await expect(waits.getByRole("button", { name: "Check", exact: true })).toHaveCount(0)
    await expect(waits.getByRole("button", { name: "Cancel" })).toBeVisible()

    fs.writeFileSync(go, "")
    await expect(waits).toHaveAttribute("data-status", "Done")
    await expect(waits).toHaveAttribute("data-outcome", "success")
  })
})
