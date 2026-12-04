/**
 * A block's frame as the window draws it from the engine: its step mark,
 * its status as the engine has it, and what it waits for, each block it
 * waits for a link that scrolls to it. In instruction mode, set in the
 * settings file or turned on from the Header's Menu, a task's command to
 * copy in place of its view.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 * Only the test that turns instruction mode on from the Menu trusts its
 * runbook, so its Command offers Run until then; every other session is
 * untrusted (trust.spec.ts trusts one).
 */
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

/** The instruction mode the settings file in `userDataDir` holds: none before the engine writes it. */
const savedInstructionMode = (userDataDir: string): unknown => {
  const file = path.join(userDataDir, "settings.json")
  return fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, "utf8")).settings?.instructionMode
    : undefined
}

test.describe("a block's frame", () => {
  test("shows a Command's id badge, and that it waits for trust, with Run off", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("walk")] })
    await expectCleanRunbook(page)
    const block = page.getByRole("region", { name: "<Command> block" })
    await expect(block.getByRole("button", { name: "Copy block ID" })).toHaveText("ID")
    await expect(block.getByText("Waiting for you to trust this runbook.")).toBeVisible()
    await expect(block.getByRole("button", { name: "Run" })).toBeDisabled()
  })

  test("says which block a Command waits for, and its link scrolls to that block", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("waiting")] })
    await expectCleanRunbook(page)
    const deploy = page.locator("#runbook-block-deploy")
    const build = page.locator("#runbook-block-build")
    const link = deploy.getByRole("link", { name: "build" })
    await expect(deploy.getByText("Waiting for:")).toBeVisible()
    await expect(link).toHaveAttribute("href", "#runbook-block-build")
    await expect(build).not.toBeInViewport()
    await link.click()
    await expect(build).toBeInViewport()
  })

  test("shows a Command's command to copy in instruction mode, says the mode is on, and offers no Run", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("walk")], settings: { instructionMode: true } })
    await expect(
      page.getByText(
        "Instruction mode: nothing here runs automatically. Each step shows the exact command to copy and run yourself.",
      ),
    ).toBeVisible()
    const block = page.getByRole("region", { name: "<Command> block" })
    await expect(block.getByText("Run this command:")).toBeVisible()
    await expect(block.locator(".block-command code")).toHaveText("touch ran-on-open")
    await expect(block.locator(".block-command")).toHaveCSS("user-select", "all")
    await expect(block.getByText("Waiting for you to trust this runbook.")).toHaveCount(0)
    await expect(block.getByRole("button", { name: "Run" })).toHaveCount(0)
  })

  test("turns instruction mode on from the Menu: no banner while it is off, then the banner and a Command's command to copy in place of its Run", async ({
    launch,
    userDataDir,
  }) => {
    // No settings file: the mode is off.
    const { page } = await launch({ args: [runbook("walk")] })
    await expectCleanRunbook(page)
    await trust(page)
    const banner = page.getByText(
      "Instruction mode: nothing here runs automatically. Each step shows the exact command to copy and run yourself.",
    )
    const block = page.getByRole("region", { name: "<Command> block" })
    const run = block.getByRole("button", { name: "Run", exact: true })
    await expect(run).toBeVisible()
    await expect(banner).toHaveCount(0)
    await expect(block.getByText("Run this command:")).toHaveCount(0)

    await page.getByRole("button", { name: "Menu" }).click()
    const toggle = page.getByRole("menuitemcheckbox", { name: "Instruction mode" })
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect(banner).toBeVisible()
    await expect(block.getByText("Run this command:")).toBeVisible()
    await expect(block.locator(".block-command code")).toHaveText("touch ran-on-open")
    await expect(run).toHaveCount(0)
    // The engine keeps the mode in the settings file.
    await expect.poll(() => savedInstructionMode(userDataDir)).toBe(true)
  })
})
