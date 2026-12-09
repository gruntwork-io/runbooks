/**
 * Finish in the window, end to end: Finish's test runbooks
 * (blocks/finish/testdata) opened in place and trusted through the trust
 * prompt, then run in the window as their runbook_test.yml runs them,
 * block by block, with the Finish button: each block's status, log and
 * outputs as the window shows them, and "Running the final check..." while
 * one runs. Then Finish's view: its next steps and success message only
 * once it passes, and the confetti as it does. Then the session: a warning
 * leaves it to resume, and a clean pass finishes it, so the runbook's next
 * open is a new one. In instruction mode, a Finish the person marks done
 * finishes it the same way, with the confetti, and a step's mark is kept
 * until then.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "finish", "testdata", name)

/** Lets Linux's hardcoded key encrypt, where there is no secret service (saved-sessions.spec.ts). */
const INSECURE_KEY = { RUNBOOKS_TEST_INSECURE_SESSION_KEY: "1" }

/** The trust prompt, which a new session shows and a resumed trusted one does not. */
const prompt = (page: Page) => page.getByRole("region", { name: "Trust this runbook" })

/** The confetti's canvas, which the library puts in the page's body while it falls (packages/ui/src/celebrate.ts). */
const confetti = (page: Page) => page.locator("body > canvas")

/**
 * Waits two of the page's frames: what the view does as it draws, the
 * confetti's canvas among it, is done by then, so a canvas not there is
 * one that did not come. A check after it counts once: one that waited
 * would pass once the confetti fell on its own, in about 3 seconds.
 */
const drawn = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }),
  )

test.describe("Finish in the window", () => {
  test("runs end-to-end's finishes with Finish: none with no check, a pass that gives its output, a warning and a fail", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    await expectCleanRunbook(page)
    const setup = page.locator("#runbook-block-setup")
    const done = page.locator("#runbook-block-done")
    const checked = page.locator("#runbook-block-checked")
    const warned = page.locator("#runbook-block-warned")
    const failed = page.locator("#runbook-block-failed")
    await trust(page)

    await expect(done).toHaveAttribute("data-status", "Idle")
    await expect(done.getByRole("button", { name: "Run", exact: true })).toHaveCount(0)
    // checked reads setup's variables.
    await expect(checked.getByText("Waiting for:")).toBeVisible()

    // No final check: nothing runs, so its run's log is empty.
    await done.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(done).toHaveAttribute("data-status", "Done")
    await expect(done).toHaveAttribute("data-outcome", "success")
    await expect(done.getByLabel("Log output", { exact: true })).toHaveText("")

    await setup.getByRole("button", { name: "Run", exact: true }).click()
    await expect(setup).toHaveAttribute("data-status", "Done")
    await expect(setup).toHaveAttribute("data-outcome", "success")

    await checked.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(checked).toHaveAttribute("data-status", "Done")
    await expect(checked).toHaveAttribute("data-outcome", "success")
    await expect(checked.getByLabel("Log output", { exact: true })).toHaveText(
      /^\[[\dTZ:-]+\] \[INFO\] +the setup ran\n$/,
    )
    await expect(checked.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText(["state"])
    await expect(checked.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText(["ready"])

    await warned.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(warned).toHaveAttribute("data-outcome", "warning")
    // Its warnMessage, in place of "Done, with warnings".
    await expect(warned.locator(".block-status")).toHaveText("Finished, with something to look at")
    // The log_warn line alone: the log holds only what the script printed.
    await expect(warned.getByLabel("Log output", { exact: true })).toHaveText(
      /^\[[\dTZ:-]+\] \[WARN\] +one service is still starting\n$/,
    )

    await failed.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(failed.locator(".block-status")).toHaveText(
      "Failed: The script exited with code 1.",
    )
    // A failed final check can run again.
    await expect(failed.getByRole("button", { name: "Finish", exact: true })).toBeVisible()
  })

  test("says Running the final check... while one runs, and offers Stop, with Finish off", async ({
    launch,
  }, testInfo) => {
    // The final check waits for this file (blocks/finish/testdata/waits).
    const go = testInfo.outputPath("go")
    fs.mkdirSync(path.dirname(go), { recursive: true })
    const { page } = await launch({ args: [testdata("waits")], env: { FINISH_GO_FILE: go } })
    await expectCleanRunbook(page)
    const waits = page.locator("#runbook-block-waits")
    await trust(page)

    await waits.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(waits.locator(".block-status")).toHaveText("Running the final check...")
    await expect(waits.getByRole("button", { name: "Finish", exact: true })).toBeDisabled()
    await expect(waits.getByRole("button", { name: "Stop" })).toBeEnabled()

    fs.writeFileSync(go, "")
    await expect(waits).toHaveAttribute("data-status", "Done")
    await expect(waits).toHaveAttribute("data-outcome", "success")
  })

  test("a warning leaves the session to resume when the runbook opens again; a clean pass finishes it, so the next open is a new session", async ({
    launch,
  }) => {
    const first = await launch({ args: [testdata("end-to-end")], env: INSECURE_KEY })
    await trust(first.page)
    const warned = first.page.locator("#runbook-block-warned")
    await warned.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(warned.locator(".block-status")).toHaveText("Finished, with something to look at")
    await first.app.close()

    // Resumed: trusted as it was left, the warning still there.
    const second = await launch({ args: [testdata("end-to-end")], env: INSECURE_KEY })
    await expect(second.page.locator("#runbook-block-warned .block-status")).toHaveText(
      "Finished, with something to look at",
    )
    await expect(prompt(second.page)).toHaveCount(0)
    const done = second.page.locator("#runbook-block-done")
    await done.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(done).toHaveAttribute("data-status", "Done")
    await expect(done).toHaveAttribute("data-outcome", "success")
    await second.app.close()

    // Finished, so not resumed: a new session, which asks for trust again and has run nothing.
    const third = await launch({ args: [testdata("end-to-end")], env: INSECURE_KEY })
    await expect(prompt(third.page)).toBeVisible()
    await trust(third.page)
    await expect(third.page.locator("#runbook-block-done")).toHaveAttribute("data-status", "Idle")
    await expect(third.page.locator("#runbook-block-warned")).toHaveAttribute("data-status", "Idle")
  })

  test("in instruction mode, keeps a step's mark when the runbook opens again; a Finish marked done finishes the session, with confetti, so the next open is a new one, with no marks", async ({
    launch,
  }) => {
    const instructed = {
      args: [testdata("end-to-end")],
      env: INSECURE_KEY,
      settings: { instructionMode: true },
    }
    const first = await launch(instructed)
    const setup = first.page.locator("#runbook-block-setup")
    await setup.getByRole("button", { name: "Mark as done", pressed: false }).click()
    await expect(setup).toHaveAttribute("data-completed", "true")
    await first.app.close()

    // Resumed, the mark kept: nothing ran, and nothing was trusted.
    const second = await launch(instructed)
    await expect(second.page.locator("#runbook-block-setup")).toHaveAttribute(
      "data-completed",
      "true",
    )
    const done = second.page.locator("#runbook-block-done")
    // Untrusted, it waits for trust, which a mark doesn't need.
    await expect(done).toHaveAttribute("data-status", "Blocked")
    await done.getByRole("button", { name: "Mark as done", pressed: false }).click()
    await expect(done).toHaveAttribute("data-completed", "true")
    await expect(confetti(second.page)).toHaveCount(1)
    await second.app.close()

    // Finished, so not resumed: a new session, its blocks drawn with no mark.
    const third = await launch(instructed)
    const setupAgain = third.page.locator("#runbook-block-setup")
    await expect(setupAgain).toHaveAttribute("data-status", "Blocked")
    await expect(setupAgain).not.toHaveAttribute("data-completed")
    await expect(
      setupAgain.getByRole("button", { name: "Mark as done", pressed: false }),
    ).toBeVisible()
  })

  test("draws a Finish's next steps and success message only once it passes, with confetti that Escape clears; a warning draws neither and fires none", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    const done = page.locator("#runbook-block-done")
    const warned = page.locator("#runbook-block-warned")
    await trust(page)

    await expect(done).toHaveAttribute("data-status", "Idle")
    await expect(done.getByText("Next: tell your team.")).toHaveCount(0)
    await expect(done.getByText("You finished this runbook!")).toHaveCount(0)

    await done.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(done.getByText("You finished this runbook!")).toBeVisible()
    await expect(done.getByText("Next: tell your team.")).toBeVisible()
    await expect(confetti(page)).toHaveCount(1)
    // Cleared at once, well before it would fall on its own.
    await page.keyboard.press("Escape")
    await expect(confetti(page)).toHaveCount(0, { timeout: 1000 })

    await warned.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(warned.locator(".block-status")).toHaveText("Finished, with something to look at")
    await drawn(page)
    await expect(warned.getByText("Next: look at what it warned about.")).toHaveCount(0)
    await expect(warned.getByText("You finished this runbook!")).toHaveCount(0)
    expect(await confetti(page).count()).toBe(0)
  })

  test("fires no confetti while the system asks for less motion, nor for a Finish it draws again already passed", async ({
    launch,
  }, testInfo) => {
    const folder = testInfo.outputPath("folds")
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      [
        "# Folds",
        "",
        '<Finish title="Finish" id="calm" successMessage="Finished, calmly">',
        "",
        "Next: breathe.",
        "",
        "</Finish>",
        "",
        '<Finish title="Finish" id="folds" autoCollapse>',
        "",
        "Next: open it again.",
        "",
        "</Finish>",
        "",
      ].join("\n"),
    )
    const { page } = await launch({ args: [folder] })
    const calm = page.locator("#runbook-block-calm")
    const folds = page.locator("#runbook-block-folds")
    await trust(page)

    await page.emulateMedia({ reducedMotion: "reduce" })
    await calm.getByRole("button", { name: "Finish", exact: true }).click()
    await expect(calm.getByText("Finished, calmly")).toBeVisible()
    await expect(calm.getByText("Next: breathe.")).toBeVisible()
    await drawn(page)
    expect(await confetti(page).count()).toBe(0)
    await page.emulateMedia({ reducedMotion: "no-preference" })

    // Folded as it finishes, it is drawn again, passed, when opened.
    await folds.getByRole("button", { name: "Finish", exact: true }).click()
    await folds.getByRole("button", { name: "Open" }).click()
    await expect(folds.getByText("You finished this runbook!")).toBeVisible()
    await expect(folds.getByText("Next: open it again.")).toBeVisible()
    await drawn(page)
    expect(await confetti(page).count()).toBe(0)
  })
})
