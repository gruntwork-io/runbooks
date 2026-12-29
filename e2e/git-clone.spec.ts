import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust, dialogPicks, dialogShown } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "git-clone", "testdata", name)

async function clonePathOf(block: Locator): Promise<string> {
  const value = block.getByLabel("Outputs", { exact: true }).locator(".block-output-value").first()
  await expect(value).toHaveText(/^session\//)
  return (await value.getAttribute("title")) ?? ""
}

test.describe("GitClone in the window", () => {
  test("picks a checkout's folder with Browse…: Local Checkout's dialog opens in the working folder, and takes a folder picked there relative to it, one elsewhere whole with its error; Adopt Checkout's takes it whole", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("end-to-end")] })
    await expectCleanRunbook(page)
    const origin = page.locator("#runbook-block-origin")
    const clone = page.locator("#runbook-block-clone")
    const checkout = page.locator("#runbook-block-checkout")
    const missing = page.locator("#runbook-block-missing")
    await trust(page)
    await origin.getByRole("button", { name: "Run", exact: true }).click()
    await expect(origin).toHaveAttribute("data-status", "Done")
    await clone.getByRole("button", { name: "Clone", exact: true }).click()
    await expect(clone).toHaveAttribute("data-status", "Done")
    await expect(clone).toHaveAttribute("data-outcome", "success")
    const cloned = await clonePathOf(clone)
    const working = path.dirname(cloned)
    const field = checkout.getByRole("textbox", { name: "Local Checkout" })
    const browse = checkout.getByRole("button", { name: "Browse for Local Checkout" })
    await expect(browse).toHaveText("Browse…")

    const elsewhere = path.join(test.info().outputPath("elsewhere"), "infra")
    await dialogPicks(app, elsewhere)
    await browse.click()
    await expect(field).toHaveValue(elsewhere)
    await expect(checkout.locator(".form-error")).toHaveText(
      /^Local Checkout is a folder in the session's working folder, relative to it/,
    )
    expect(await dialogShown(app)).toEqual([
      { title: "Choose a Folder", properties: ["openDirectory"], defaultPath: working },
    ])

    await dialogPicks(app, cloned)
    await browse.click()
    await expect(field).toHaveValue(path.basename(cloned))
    await expect(checkout.locator(".form-error")).toHaveCount(0)
    await checkout.getByRole("button", { name: "Use This Repo", exact: true }).click()
    await expect(checkout).toHaveAttribute("data-status", "Done")
    await expect(checkout).toHaveAttribute("data-outcome", "success")

    await missing.getByRole("button", { name: "Additional Settings" }).click()
    await dialogPicks(app, elsewhere)
    await missing.getByRole("button", { name: "Browse for Adopt Checkout" }).click()
    await expect(missing.getByRole("textbox", { name: "Adopt Checkout" })).toHaveValue(elsewhere)
    expect(await dialogShown(app)).toEqual([
      { title: "Choose a Folder", properties: ["openDirectory"] },
    ])
  })
})
