/**
 * The trust prompt as the window shows it over the engine: what trusting
 * the runbook lets each block do, and trust taking effect through the
 * session's events, each block's frame then offering what it takes.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 * The engine's hash is always the one the window shows, so the changed
 * runbook case is the fake main's (packages/app-renderer/src/trust.test.ts).
 */
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test } from "./fixtures.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

test.describe("the trust prompt", () => {
  test("lists a Command's effects, and once trusted the Command is Ready and offers Run, having run nothing", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [runbook("walk")] })
    await expectCleanRunbook(page)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    const block = page.getByRole("region", { name: "<Command> block" })
    await expect(prompt.getByRole("listitem")).toHaveText([
      "<Command> setup (Literal title) may run commands and scripts on this computer.",
    ])
    await expect(block.getByText("Waiting for you to trust this runbook.")).toBeVisible()

    await prompt.getByRole("button", { name: "I trust this runbook" }).click()
    await expect(prompt).toHaveCount(0)
    await expect(block.locator(".block-status")).toHaveText("Ready")
    await expect(block.getByRole("button", { name: "Run" })).toBeVisible()
    await expect(block.getByText("Waiting for you to trust this runbook.")).toHaveCount(0)

    // Trusting runs no block: the script would leave this file in the session's working folder.
    const ran = fs
      .readdirSync(userDataDir, { recursive: true, encoding: "utf8" })
      .filter((file) => path.basename(file) === "ran-on-open")
    expect(ran).toEqual([])
  })

  // The engine renders a template's file only once trusted: a runbook whose
  // only block previews one still asks, or its file would never show.
  test("is shown for a runbook whose only block previews a file, and once trusted the file renders, written nowhere", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [runbook("previews")] })
    await expectCleanRunbook(page)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    const block = page.locator(".template-inline")
    await expect(prompt).toContainText(
      "No block in it declares that it does anything to this computer or over the network. Once you do:",
    )
    await expect(prompt.getByRole("listitem")).toHaveText([
      "<TemplateInline> may render the file its template shows.",
    ])
    await expect(block).toHaveText("Trust this runbook to see this file rendered.")

    await prompt.getByRole("button", { name: "I trust this runbook" }).click()
    await expect(prompt).toHaveCount(0)
    await expect(block.getByLabel("File text", { exact: true })).toContainText("SERVICE_NAME=api")
    const written = fs
      .readdirSync(userDataDir, { recursive: true, encoding: "utf8" })
      .filter((file) => path.basename(file) === "service.env")
    expect(written).toEqual([])
  })

  test("is not shown in instruction mode, where nothing runs", async ({ launch }) => {
    const { page } = await launch({ args: [runbook("walk")], settings: { instructionMode: true } })
    // The instruction comes with the block's first read, and the session's trust with it.
    await expect(page.getByText("Run this command:")).toBeVisible()
    await expect(page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(0)
  })

  test("stays on top of a fixed element the runbook styles to cover the window", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("trust-overlay")] })
    await expectCleanRunbook(page)
    await expect(page.getByText("An overlay that would cover the trust prompt.")).toBeVisible()
    const button = page
      .getByRole("region", { name: "Trust this runbook" })
      .getByRole("button", { name: "I trust this runbook" })
    await expect(button).toBeVisible()
    const hit = await button.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect()
      const under = document.elementFromPoint(x + width / 2, y + height / 2)
      return element === under ? "the button" : (under?.textContent ?? "nothing")
    })
    expect(hit).toBe("the button")
  })
})
