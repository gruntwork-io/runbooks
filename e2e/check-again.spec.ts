/**
 * Check again in the window, for each sign-in block (e2e/runbooks/check-again),
 * in the app's dev mode (RUNBOOKS_FAKE_CREDENTIALS=1): the fake AWS, Azure
 * and Google Cloud providers, in memory, and GitAuth's in process, with gh
 * and glab reading an empty configuration folder.
 *
 * The window offers Check again exactly when the engine takes it
 * (`BlockView.credentialActions`). A block that looks in no source takes no
 * Check again signed out, so its form offers none, nor, above GitLab's
 * tabs, the host picker's Reload, which sends it too. One that looks in the
 * environment and finds nothing offers it, and the engine takes it: no
 * refusal shows.
 *
 * Runs against the build in app-out/: `just build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

/** This suite's runbook: each sign-in block looking nowhere, then in the environment. */
const RUNBOOK = path.join(import.meta.dirname, "runbooks", "check-again")

/** The fake providers, for this launch only. */
const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

/** What a block that looked and found nothing says above its form. */
const NOTHING_FOUND = /^No existing credentials found\./

/** The block with id `id`. */
const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

test.describe("Check again in the window", () => {
  test("a sign-in block that looks in no source offers no Check again, nor Reload, and one that looked and found nothing offers it, and the engine takes it", async ({
    launch,
  }, testInfo) => {
    // gh and glab, where installed, read empty configuration folders: no login of the machine's is listed.
    const cliConfig = testInfo.outputPath("cli-config")
    fs.mkdirSync(cliConfig, { recursive: true })
    const { page } = await launch({
      args: [RUNBOOK],
      env: { ...DEV_MODE, GH_CONFIG_DIR: cliConfig, GLAB_CONFIG_DIR: cliConfig },
    })
    await expectCleanRunbook(page)
    await trust(page)

    for (const cloud of ["aws", "azure", "google"]) {
      // Signed out with its tabs, having looked nowhere: no Check again, and no word of looking.
      const off = blockOf(page, `${cloud}_off`)
      await expect(off.getByRole("tablist", { name: "Sign-in methods" })).toBeVisible()
      await expect(off.getByRole("button", { name: "Check again" })).toHaveCount(0)
      await expect(off.getByText(NOTHING_FOUND)).toHaveCount(0)

      // Signed out having found nothing: Check again, which the engine takes: the form stays, with no refusal.
      const on = blockOf(page, `${cloud}_on`)
      await expect(on.getByText(NOTHING_FOUND)).toBeVisible()
      await on.getByRole("button", { name: "Check again" }).click()
      await expect(on.getByText(NOTHING_FOUND)).toBeVisible()
      await expect(on.getByRole("button", { name: "Check again" })).toBeVisible()
      await expect(on.getByRole("alert")).toHaveCount(0)
    }

    // GitLab asks for its host above its tabs. Looking nowhere, its picker has no Reload.
    const gitlabOff = blockOf(page, "gitlab_off")
    await expect(gitlabOff.getByLabel("GitLab host:")).toBeVisible()
    await expect(gitlabOff.getByRole("tablist", { name: "Sign-in methods" })).toBeVisible()
    await expect(gitlabOff.getByRole("button", { name: "Reload" })).toHaveCount(0)
    await expect(gitlabOff.getByRole("button", { name: "Check again" })).toHaveCount(0)

    // Having found nothing, its picker's Reload takes Check again's place, which the engine takes.
    const gitlabOn = blockOf(page, "gitlab_on")
    await expect(gitlabOn.getByText(NOTHING_FOUND)).toBeVisible()
    await expect(gitlabOn.getByRole("button", { name: "Check again" })).toHaveCount(0)
    await gitlabOn.getByRole("button", { name: "Reload" }).click()
    await expect(gitlabOn.getByText(NOTHING_FOUND)).toBeVisible()
    await expect(gitlabOn.getByRole("alert")).toHaveCount(0)
  })
})
