/**
 * DirPicker in the window, end to end: each of its test runbooks
 * (blocks/dir-picker/testdata) opened in place and trusted through the
 * trust prompt, which says the block may list the folders under its root,
 * as it lists none before, then used as its runbook_test.yml uses it: the
 * path picked through the folder dropdowns, one level at a time, and
 * submitted, and the block that reads `PATH` run, with each block's status
 * and outputs as the window shows them; a typed path that the dropdowns
 * follow; and each configuration error in its block's place. The old
 * app's kitchen-sink check ("renders with labels", "has no errors") runs
 * on these runbooks.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "dir-picker", "testdata", name)

/** The blocks a blocked block waits for, each with what it waits for that block to do. */
async function expectWaitingFor(block: Locator, waiting: ReadonlyArray<string>) {
  await expect(block.locator(".block-blockers").getByRole("listitem")).toHaveText([...waiting])
}

test.describe("DirPicker in the window", () => {
  test("root-dir: the dropdowns pick the Path, Submit gives PATH to the block that reads it, and Select takes PATH back", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("root-dir")] })
    await expectCleanRunbook(page)
    const target = page.locator("#runbook-block-target")
    const show = page.locator("#runbook-block-show")
    // Listing reads this computer, so the block lists nothing until the runbook is trusted:
    // it says so, with no dropdown to show empty, and the prompt says what it will read.
    await expect(
      target.getByText("Lists folders to pick from once you trust this runbook."),
    ).toBeVisible()
    await expect(target.getByRole("combobox")).toHaveCount(0)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    await expect(prompt.getByRole("listitem").filter({ hasText: "<DirPicker> target" })).toHaveText(
      "<DirPicker> target (Pick the environment folder) may list the folders under its root folder.",
    )
    await trust(page)

    await expect(target.locator(".block-header")).toContainText("<DirPicker>")
    await expect(target.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)
    await expect(target.locator(".form-label")).toHaveText(["Path*"])
    await expect(target.getByTestId("field-path").locator(".form-description")).toHaveText(
      "The folder, relative to the runbook's folder, such as production/us-east-1.",
    )
    await expect(target.locator(".block-status")).toHaveText("Needs input: Path")
    await expectWaitingFor(show, ["target to run successfully"])
    await expect(target.getByText("Target Path", { exact: true })).toBeVisible()
    await expect(target.getByText("The folder show reads.")).toBeVisible()

    // One level at a time: each dropdown lists the folders in the one picked above it.
    const field = target.getByRole("textbox", { name: "Path" })
    const environment = target.getByRole("combobox", { name: "Environment" })
    const region = target.getByRole("combobox", { name: "Region" })
    await expect(environment.locator("option")).toHaveText([
      "Select environment...",
      "production",
      "staging",
    ])
    await expect(region).toHaveCount(0)
    // The pick shows at once, as the change event ends: the dropdown doesn't snap back while
    // the engine lists the folders in it.
    const shownAtOnce = await environment.evaluate((select: HTMLSelectElement) => {
      select.value = "production"
      select.dispatchEvent(new Event("change", { bubbles: true }))
      return select.value
    })
    expect(shownAtOnce).toBe("production")
    await expect(field).toHaveValue("production")
    await expect(region.locator("option")).toHaveText([
      "Select region...",
      "eu-west-1",
      "us-east-1",
    ])
    await region.selectOption("us-east-1")
    await expect(field).toHaveValue("production/us-east-1")
    // Two labels, two levels: us-east-1 has no folders, and none is listed below it anyway.
    await expect(target.getByRole("combobox")).toHaveCount(2)
    await expect(target.locator(".block-status")).toHaveText("Ready")
    // Until the first Submit, the reader still waits.
    await expectWaitingFor(show, ["target to run successfully"])
    await target.getByRole("button", { name: "Submit" }).click()
    await expect(target).toHaveAttribute("data-status", "Done")
    await expect(target).toHaveAttribute("data-outcome", "success")

    await show.getByRole("button", { name: "Run" }).click()
    await expect(show).toHaveAttribute("data-status", "Done")
    await expect(show).toHaveAttribute("data-outcome", "success")
    await expect(show.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText(["seen"])
    await expect(show.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "production/us-east-1/terragrunt.hcl",
    ])

    // A typed path moves the dropdowns to it.
    await field.fill("staging/us-east-1")
    await expect(environment).toHaveValue("staging")
    await expect(region).toHaveValue("us-east-1")
    await expect(region.locator("option")).toHaveText(["Select region...", "us-east-1"])

    // Select empties the path, which takes PATH back: the reader keeps its run, and once reset it waits again.
    await environment.selectOption("")
    await expect(field).toHaveValue("")
    await expect(region).toHaveCount(0)
    await expect(target.locator(".block-status")).toHaveText("Needs input: Path")
    await show.getByRole("button", { name: "Reset" }).click()
    await expectWaitingFor(show, ["target to run successfully"])
  })

  test("misconfigured: each configuration error in its block's place, and the other blocks still work", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("misconfigured")] })
    const errorsOf = (id: string) =>
      page.locator(`#runbook-block-${id}`).getByLabel("Configuration errors", { exact: true })
    await trust(page)

    await expect(errorsOf("no_root")).toContainText("set the root to pick a folder in")
    await expect(errorsOf("two_roots")).toContainText("set `rootDir` or `gitCloneId`, not both")
    await expect(errorsOf("above")).toContainText("not above the runbook's folder")
    await expect(errorsOf("not_a_repository")).toContainText(
      'names <Command id="setup">, which doesn\'t give a repository',
    )
    const setup = page.locator("#runbook-block-setup")
    await setup.getByRole("button", { name: "Run" }).click()
    await expect(setup).toHaveAttribute("data-status", "Done")
    await expect(setup).toHaveAttribute("data-outcome", "success")
  })
})
