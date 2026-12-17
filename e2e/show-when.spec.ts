import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "show-when", "testdata", name))

const frameOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

const run = async (page: Page, id: string, button = "Run", ends = "Done") => {
  const block = frameOf(page, id)
  await block.getByRole("button", { name: button, exact: true }).click()
  await expect(block.locator(".block-status")).toHaveText(ends)
}

const pick = async (page: Page, provider: string) => {
  const form = frameOf(page, "provider")
  await form.getByRole("combobox", { name: "Provider" }).selectOption(provider)
  await form.getByRole("button", { name: "Submit", exact: true }).click()
  await expect(form).toHaveAttribute("data-status", "Done")
  await expect(
    frameOf(page, "pick_provider").getByRole("region", { name: "Environment variables" }),
  ).toContainText(provider)
  await run(page, "pick_provider")
}

test.describe("ShowWhen in the window", () => {
  test("providers: each provider's steps show by the command's output, follow it as it changes, and keep what they hold while hidden", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("providers")] })
    await expectCleanRunbook(page)
    await trust(page)
    const github = page.getByText("On GitHub", { exact: false })
    const gitlab = page.getByText("On GitLab", { exact: false })
    const other = page.getByText("You picked a provider other than GitHub.")
    const picked = page.getByText("You picked a provider. This shows only")

    await expect(github).toBeVisible()
    await expect(gitlab).toBeVisible()
    await expect(other).toBeHidden()
    await expect(picked).toBeHidden()
    await expect(frameOf(page, "gitlab_extra")).toBeHidden()
    await run(page, "gitlab_step")

    await pick(page, "github")
    await expect(github).toBeVisible()
    await expect(frameOf(page, "github_step")).toBeVisible()
    await expect(gitlab).toBeHidden()
    await expect(frameOf(page, "gitlab_step")).toBeHidden()
    await expect(other).toBeHidden()
    await expect(picked).toBeVisible()
    await expect(frameOf(page, "gitlab_extra")).toBeHidden()

    await pick(page, "gitlab")
    await expect(gitlab).toBeVisible()
    await expect(github).toBeHidden()
    await expect(frameOf(page, "github_step")).toBeHidden()
    await expect(other).toBeVisible()
    await expect(frameOf(page, "gitlab_extra")).toBeVisible()
    await expect(frameOf(page, "gitlab_step")).toHaveAttribute("data-status", "Done")
    await expect(frameOf(page, "gitlab_step")).toHaveAttribute("data-outcome", "success")
    await run(page, "gitlab_extra")
  })

  test("after-a-failure: a block shows by another block's latest result, and only while it holds", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("after-a-failure")] })
    await expectCleanRunbook(page)
    await trust(page)

    await expect(frameOf(page, "fix_plan")).toBeHidden()
    await expect(frameOf(page, "apply")).toBeHidden()

    await run(page, "check_plan", "Check", "The plan failed. Fix it below.")
    await expect(frameOf(page, "fix_plan")).toBeVisible()
    await expect(frameOf(page, "apply")).toBeHidden()
    await run(page, "fix_plan")

    await run(page, "check_plan", "Check", "The plan passed.")
    await expect(frameOf(page, "fix_plan")).toBeHidden()
    await expect(frameOf(page, "fix_plan")).toHaveAttribute("data-status", "Done")
    await expect(frameOf(page, "fix_plan")).toHaveAttribute("data-outcome", "success")
    await expect(frameOf(page, "apply")).toBeVisible()
    await run(page, "apply")
  })

  test("instruction mode: nothing hides, and each condition is a line over what it shows", async ({
    launch,
  }) => {
    const providers = await launch({
      args: [testdata("providers")],
      settings: { instructionMode: true },
    })
    const conditions = providers.page.locator(".block-condition")
    await expect(conditions).toHaveText([
      'Only when pick_provider.GIT_PROVIDER is "github":',
      'Only when pick_provider.GIT_PROVIDER is "gitlab":',
      'Only when pick_provider.GIT_PROVIDER is not "github":',
      'Only when pick_provider.GIT_PROVIDER is "github" or "gitlab":',
      'Only when pick_provider.GIT_PROVIDER is "gitlab":',
    ])
    await expect(providers.page.getByText("You picked a provider other than GitHub.")).toBeVisible()
    await expect(frameOf(providers.page, "gitlab_extra")).toBeVisible()
    await providers.app.close()

    const { page } = await launch({
      args: [testdata("after-a-failure")],
      settings: { instructionMode: true },
    })
    await expect(frameOf(page, "fix_plan").locator(":scope > .block-condition")).toHaveText(
      "Only when check_plan fails:",
    )
    await expect(frameOf(page, "apply").locator(":scope > .block-condition")).toHaveText(
      "Only when check_plan succeeds or ends with a warning:",
    )
    await expect(frameOf(page, "fix_plan")).toBeVisible()
  })

  test("misconfigured: each error with its line, and what is written inside it shown and run", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("misconfigured")] })
    await trust(page)
    await expect(
      frameOf(page, "no_comparison").getByLabel("Configuration errors", { exact: true }),
    ).toHaveText(
      "Line 13: the `equals` prop of <ShowWhen>: set one of `equals`, `notEquals` or `in`, the value the output is compared with",
    )
    await expect(
      frameOf(page, "no_key").getByLabel("Configuration errors", { exact: true }),
    ).toHaveText(
      'Line 43: <Command id="pick"> doesn\'t declare `REGION`, which other blocks read. It declares: `PROVIDER`. To declare it, write `outputs={["PROVIDER", "REGION"]}` on <Command id="pick">.',
    )
    await expect(
      frameOf(page, "names_itself").getByLabel("Configuration errors", { exact: true }),
    ).toContainText("A block can't show by its own result.")
    await run(page, "inside_broken")
    await expect(frameOf(page, "inside_fine")).toBeHidden()
    await run(page, "pick")
    await expect(frameOf(page, "inside_fine")).toBeVisible()
  })
})
