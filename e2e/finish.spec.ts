/**
 * Finish in the window, end to end: Finish's test runbooks
 * (blocks/finish/testdata) opened in place and trusted through the trust
 * prompt, then run in the window as their runbook_test.yml runs them,
 * block by block, with the Finish button: each block's status, log and
 * outputs as the window shows them, and "Running the final check" while
 * one runs. Then the session: a warning leaves it to resume, and a clean
 * pass finishes it, so the runbook's next open is a new one.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "finish", "testdata", name)

/** Lets Linux's hardcoded key encrypt, where there is no secret service (saved-sessions.spec.ts). */
const INSECURE_KEY = { RUNBOOKS_TEST_INSECURE_SESSION_KEY: "1" }

/** The trust prompt, which a new session shows and a resumed trusted one does not. */
const prompt = (page: Page) => page.getByRole("region", { name: "Trust this runbook" })

test.describe("Finish in the window", () => {
  test("runs end-to-end's finishes with Finish: none with no check, a pass that gives its output, a warning and a fail", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    const setup = page.locator("#runbook-block-setup")
    const done = page.locator("#runbook-block-done")
    const checked = page.locator("#runbook-block-checked")
    const warned = page.locator("#runbook-block-warned")
    const failed = page.locator("#runbook-block-failed")
    await trust(page)

    await expect(done.locator(".block-status")).toHaveText("Ready")
    await expect(done.getByRole("button", { name: "Run", exact: true })).toHaveCount(0)
    // checked reads setup's variables.
    await expect(checked.getByText("Waiting for:")).toBeVisible()

    // No final check: nothing runs, so its run's log is empty.
    await done.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(done.locator(".block-status")).toHaveText("Done")
    await expect(done.getByLabel("Log")).toHaveText("")

    await setup.getByRole("button", { name: "Run", exact: true }).click()
    await expect(setup.locator(".block-status")).toHaveText("Done")

    await checked.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(checked.locator(".block-status")).toHaveText("Done")
    await expect(checked.getByLabel("Log")).toHaveText(/^\[[\dTZ:-]+\] \[INFO\] +the setup ran\n$/)
    await expect(checked.getByLabel("Outputs").locator("dt")).toHaveText(["state"])
    await expect(checked.getByLabel("Outputs").locator("dd")).toHaveText(["ready"])

    await warned.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(warned.locator(".block-status")).toHaveText("Done, with warnings")
    // The log_warn line, then why a warning still gives its outputs.
    await expect(warned.getByLabel("Log")).toHaveText(
      /^\[[\dTZ:-]+\] \[WARN\] +one service is still starting\nThe script exited with code 2, a warning: its outputs are kept, and the blocks after it can run\.\n$/,
    )

    await failed.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(failed.locator(".block-status")).toHaveText(
      "Failed: The script exited with code 1.",
    )
    // A failed final check can run again.
    await expect(failed.getByRole("button", { name: "Finish", exact: true })).toBeVisible()
  })

  test("says Running the final check while one runs, and offers Cancel in place of Finish", async ({
    launch,
  }, testInfo) => {
    // The final check waits for this file (blocks/finish/testdata/waits).
    const go = testInfo.outputPath("go")
    fs.mkdirSync(path.dirname(go), { recursive: true })
    const { page } = await launch({ args: [testdata("waits")], env: { FINISH_GO_FILE: go } })
    const waits = page.locator("#runbook-block-waits")
    await trust(page)

    await waits.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(waits.locator(".block-status")).toHaveText("Running the final check")
    await expect(waits.getByRole("button", { name: "Finish", exact: true })).toHaveCount(0)
    await expect(waits.getByRole("button", { name: "Cancel" })).toBeVisible()

    fs.writeFileSync(go, "")
    await expect(waits.locator(".block-status")).toHaveText("Done")
  })

  test("a warning leaves the session to resume when the runbook opens again; a clean pass finishes it, so the next open is a new session", async ({
    launch,
  }) => {
    const first = await launch({ args: [testdata("end-to-end")], env: INSECURE_KEY })
    await trust(first.page)
    const warned = first.page.locator("#runbook-block-warned")
    await warned.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(warned.locator(".block-status")).toHaveText("Done, with warnings")
    await first.app.close()

    // Resumed: trusted as it was left, the warning still there.
    const second = await launch({ args: [testdata("end-to-end")], env: INSECURE_KEY })
    await expect(second.page.locator("#runbook-block-warned .block-status")).toHaveText(
      "Done, with warnings",
    )
    await expect(prompt(second.page)).toHaveCount(0)
    const done = second.page.locator("#runbook-block-done")
    await done.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(done.locator(".block-status")).toHaveText("Done")
    await second.app.close()

    // Finished, so not resumed: a new session, which asks for trust again and has run nothing.
    const third = await launch({ args: [testdata("end-to-end")], env: INSECURE_KEY })
    await expect(prompt(third.page)).toBeVisible()
    await trust(third.page)
    await expect(third.page.locator("#runbook-block-done .block-status")).toHaveText("Ready")
    await expect(third.page.locator("#runbook-block-warned .block-status")).toHaveText("Ready")
  })
})
