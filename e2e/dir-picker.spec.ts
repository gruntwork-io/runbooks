import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "dir-picker", "testdata", name)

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
    await expect(
      target.getByText("Lists folders to pick from once you trust this runbook."),
    ).toBeVisible()
    await expect(target.getByRole("combobox")).toHaveCount(0)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    await expect(prompt.getByRole("listitem")).toHaveText([
      "run commands and scripts on this computer (1 step)",
      "list folders in the runbook's folder, or in a repository it uses (1 step)",
    ])
    await trust(page)

    await expect(target).toHaveAttribute("aria-label", "<DirPicker> block")
    await expect(target.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)
    await expect(target.locator(".form-label")).toHaveText(["Path*"])
    await expect(target.getByTestId("field-path").locator(".form-description")).toHaveText(
      "The folder, relative to the runbook's folder, such as production/us-east-1.",
    )
    await expect(target).toHaveAttribute("data-status", "NeedsInput")
    await expectWaitingFor(show, ["target to run successfully"])
    await expect(target.getByText("Target Path", { exact: true })).toBeVisible()
    await expect(target.getByText("The folder show reads.")).toBeVisible()

    const field = target.getByRole("textbox", { name: "Path" })
    const environment = target.getByRole("combobox", { name: "Environment" })
    const region = target.getByRole("combobox", { name: "Region" })
    await expect(environment.locator("option")).toHaveText([
      "Select environment...",
      "production",
      "staging",
    ])
    await expect(region).toHaveCount(0)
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
    await expect(target.getByRole("combobox")).toHaveCount(2)
    await expect(target).toHaveAttribute("data-status", "Idle")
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

    await field.fill("staging/us-east-1")
    await expect(environment).toHaveValue("staging")
    await expect(region).toHaveValue("us-east-1")
    await expect(region.locator("option")).toHaveText(["Select region...", "us-east-1"])

    await environment.selectOption("")
    await expect(field).toHaveValue("")
    await expect(region).toHaveCount(0)
    await expect(target).toHaveAttribute("data-status", "NeedsInput")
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
    await expect(errorsOf("two_roots")).toContainText("set `rootDir` or `repository`, not both")
    await expect(errorsOf("above")).toContainText("not above the runbook's folder")
    await expect(errorsOf("not_a_repository")).toContainText(
      'names <Command id="setup">, which doesn\'t give a repository',
    )
    const setup = page.locator("#runbook-block-setup")
    await setup.getByRole("button", { name: "Run" }).click()
    await expect(setup).toHaveAttribute("data-status", "Done")
    await expect(setup).toHaveAttribute("data-outcome", "success")
  })

  test("in instruction mode, a session never trusted says to type the path, and not that it waits for trust", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("root-dir")],
      settings: { instructionMode: true },
    })
    await expectCleanRunbook(page)
    const target = page.locator("#runbook-block-target")
    await expect(
      target.getByText(
        "Instruction mode lists folders only in a session you trusted before: type the path.",
      ),
    ).toBeVisible()
    await expect(target).toHaveAttribute("data-status", "Blocked")
    await expect(page.getByText("Nothing runs until you trust this runbook.")).toHaveCount(0)
    await expect(page.locator(".block-blockers")).toHaveCount(0)
  })
})
