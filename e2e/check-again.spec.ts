import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const RUNBOOK = path.join(import.meta.dirname, "runbooks", "check-again")

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

const NOTHING_FOUND = /^No existing credentials found\./

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

test.describe("Check again in the window", () => {
  test("a sign-in block that looks in no source offers no Check again, nor Reload, and one that looked and found nothing offers it, and the engine takes it", async ({
    launch,
  }, testInfo) => {
    const cliConfig = testInfo.outputPath("cli-config")
    fs.mkdirSync(cliConfig, { recursive: true })
    const { page } = await launch({
      args: [RUNBOOK],
      env: { ...DEV_MODE, GH_CONFIG_DIR: cliConfig, GLAB_CONFIG_DIR: cliConfig },
    })
    await expectCleanRunbook(page)
    await trust(page)

    for (const cloud of ["aws", "azure", "google"]) {
      const off = blockOf(page, `${cloud}_off`)
      await expect(off.getByRole("tablist", { name: "Sign-in methods" })).toBeVisible()
      await expect(off.getByRole("button", { name: "Check again" })).toHaveCount(0)
      await expect(off.getByText(NOTHING_FOUND)).toHaveCount(0)

      const on = blockOf(page, `${cloud}_on`)
      await expect(on.getByText(NOTHING_FOUND)).toBeVisible()
      await on.getByRole("button", { name: "Check again" }).click()
      await expect(on.getByText(NOTHING_FOUND)).toBeVisible()
      await expect(on.getByRole("button", { name: "Check again" })).toBeVisible()
      await expect(on.getByRole("alert")).toHaveCount(0)
    }

    const gitlabOff = blockOf(page, "gitlab_off")
    await expect(gitlabOff.getByLabel("GitLab host:")).toBeVisible()
    await expect(gitlabOff.getByRole("tablist", { name: "Sign-in methods" })).toBeVisible()
    await expect(gitlabOff.getByRole("button", { name: "Reload" })).toHaveCount(0)
    await expect(gitlabOff.getByRole("button", { name: "Check again" })).toHaveCount(0)

    const gitlabOn = blockOf(page, "gitlab_on")
    await expect(gitlabOn.getByText(NOTHING_FOUND)).toBeVisible()
    await expect(gitlabOn.getByRole("button", { name: "Check again" })).toHaveCount(0)
    await gitlabOn.getByRole("button", { name: "Reload" }).click()
    await expect(gitlabOn.getByText(NOTHING_FOUND)).toBeVisible()
    await expect(gitlabOn.getByRole("alert")).toHaveCount(0)
  })
})
