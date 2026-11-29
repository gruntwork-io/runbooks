/**
 * DirPicker in the window, end to end: each of its test runbooks
 * (blocks/dir-picker/testdata) opened in place and trusted through the
 * trust prompt, then used as its runbook_test.yml uses it: the path typed
 * into the block's one field and submitted, and the block that reads
 * `PATH` run, with each block's status and outputs as the window shows
 * them; and each configuration error in its block's place. The old app's
 * kitchen-sink check ("renders with labels", "has no errors") runs on
 * these runbooks.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "dir-picker", "testdata", name)

/** The blocks a blocked block waits for, each with what it waits for that block to do. */
async function expectWaitingFor(block: Locator, waiting: ReadonlyArray<string>) {
  await expect(block.locator(".block-blockers").getByRole("listitem")).toHaveText([...waiting])
}

test.describe("DirPicker in the window", () => {
  test("root-dir: one Path field, Submit gives PATH to the block that reads it, and an empty path takes PATH back", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("root-dir")] })
    const target = page.locator("#runbook-block-target")
    const show = page.locator("#runbook-block-show")
    await trust(page)

    await expect(target.locator(".block-header")).toContainText("<DirPicker>")
    await expect(target.getByLabel("Configuration errors")).toHaveCount(0)
    await expect(target.locator(".form-label")).toHaveText(["Path*"])
    await expect(target.getByTestId("field-path").locator(".form-description")).toHaveText(
      "The folder, relative to the runbook's folder, such as production/us-east-1.",
    )
    await expect(target.locator(".block-status")).toHaveText("Needs input: Path")
    await expectWaitingFor(show, ["target to run successfully"])

    const field = target.getByRole("textbox", { name: "Path" })
    await field.fill("production/us-east-1")
    await expect(target.locator(".block-status")).toHaveText("Ready")
    // Until the first Submit, the reader still waits.
    await expectWaitingFor(show, ["target to run successfully"])
    await target.getByRole("button", { name: "Submit" }).click()
    await expect(target.locator(".block-status")).toHaveText("Done")

    await show.getByRole("button", { name: "Run" }).click()
    await expect(show.locator(".block-status")).toHaveText("Done")
    await expect(show.getByLabel("Outputs").locator("dt")).toHaveText(["seen"])
    await expect(show.getByLabel("Outputs").locator("dd")).toHaveText([
      "production/us-east-1/terragrunt.hcl",
    ])

    // An empty path takes PATH back: the reader keeps its run, and once reset it waits again.
    await field.fill("")
    await expect(target.locator(".block-status")).toHaveText("Needs input: Path")
    await show.getByRole("button", { name: "Reset" }).click()
    await expectWaitingFor(show, ["target to run successfully"])
  })

  test("misconfigured: each configuration error in its block's place, and the other blocks still work", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("misconfigured")] })
    const errorsOf = (id: string) =>
      page.locator(`#runbook-block-${id}`).getByLabel("Configuration errors")
    await trust(page)

    await expect(errorsOf("no_root")).toContainText("set the root to pick a folder in")
    await expect(errorsOf("two_roots")).toContainText("set `rootDir` or `gitCloneId`, not both")
    await expect(errorsOf("above")).toContainText("not above the runbook's folder")
    await expect(errorsOf("not_a_repository")).toContainText(
      'names <Command id="setup">, which doesn\'t give a repository',
    )
    const setup = page.locator("#runbook-block-setup")
    await setup.getByRole("button", { name: "Run" }).click()
    await expect(setup.locator(".block-status")).toHaveText("Done")
  })
})
