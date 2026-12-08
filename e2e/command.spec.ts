/**
 * Command in the window, end to end: each of Command's test runbooks
 * (blocks/command/testdata) opened in place and trusted through the trust
 * prompt, then run in the window as its runbook_test.yml runs it, block by
 * block: each block's status, log and outputs as the window shows them, and
 * what its script left on disk, and the messages runbook's words in the
 * status line in place of the window's. The stop runbook's test is
 * packages/cli/src/main.test.ts's: it stops the run, here with Stop.
 *
 * terragrunt-plan's runs against its stand-in terragrunt (its test-stubs),
 * which writes the plans OpenTofu wrote for its change where the script
 * points it: View Plan shows them above the log, and Show in logs filters
 * the log to a unit's lines.
 *
 * The suite's command-preview runbook (e2e/runbooks) checks what a Command
 * shows of its next run before Run: its script, its env as a run would get
 * it, following the form it reads; Run runs what it shows; and a sensitive
 * value never shows.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "command", "testdata", name)
/** A runbook of the e2e suite's own (e2e/runbooks). */
const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

/** Whether `pid` is a live process: a zombie waiting to be reaped has ended. */
function alive(pid: number): boolean {
  const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout
  return stat.trim() !== "" && !stat.trim().startsWith("Z")
}

test.describe("Command in the window", () => {
  test("runs end-to-end's blocks in order: each one's status, its log and outputs, and the file setup makes", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    await expectCleanRunbook(page)
    const setup = page.locator("#runbook-block-setup")
    const consume = page.locator("#runbook-block-consume")
    const fails = page.locator("#runbook-block-fails")
    await trust(page)

    await expect(setup).toHaveAttribute("data-status", "Idle")
    // consume reads setup's output and variables. Its env's chip for that output is a button too, and
    // its name ("Waiting for setup to run.") holds "run".
    await expect(consume.getByText("Waiting for:")).toBeVisible()
    await expect(consume.getByRole("button", { name: "Run", exact: true })).toBeDisabled()

    await setup.getByRole("button", { name: "Run" }).click()
    await expect(setup).toHaveAttribute("data-status", "Done")
    await expect(setup).toHaveAttribute("data-outcome", "success")
    // A log_info line: its timestamp, its level, and what it says.
    await expect(setup.getByLabel("Log output", { exact: true })).toHaveText(
      /^\[[\dTZ:-]+\] \[INFO\] +setting up\n$/,
    )
    // Started with the time the engine took it, as today's: the stylesheet's, so no text of the log's.
    await expect(
      setup.getByLabel("Log output", { exact: true }).locator("[data-log-line]"),
    ).toHaveAttribute("data-time", /^\d{1,2}:\d{2}:\d{2}/)
    await expect(setup.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText(["region"])
    await expect(setup.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "us-east-1",
    ])
    const made = fs
      .readdirSync(userDataDir, { recursive: true, encoding: "utf8" })
      .filter((file) => path.basename(file) === "made-by-setup.txt")
    expect(made).toEqual([expect.stringMatching(/^v1\/sessions\/dirs\/[\w-]+\/generated\//)])
    expect(fs.readFileSync(path.join(userDataDir, made[0]!), "utf8")).toBe("made\n")

    await expect(consume).toHaveAttribute("data-status", "Idle")
    await consume.getByRole("button", { name: "Run", exact: true }).click()
    await expect(consume).toHaveAttribute("data-status", "Done")
    await expect(consume).toHaveAttribute("data-outcome", "success")
    await expect(consume.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText(["seen"])
    await expect(consume.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "eu-west-2/us-east-1",
    ])

    await fails.getByRole("button", { name: "Run" }).click()
    await expect(fails.locator(".block-status")).toHaveText(
      "Failed: The script exited with code 3.",
    )
    await expect(fails.getByLabel("Outputs", { exact: true })).toHaveCount(0)
    // A failed block can run again.
    await expect(fails.getByRole("button", { name: "Run" })).toBeVisible()
  })

  test("says messages' own words in the status line: successMessage and failMessage, filled from the form, which they don't wait for", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("messages")] })
    await expectCleanRunbook(page)
    const who = page.locator("#runbook-block-who")
    const greet = page.locator("#runbook-block-greet")
    const fails = page.locator("#runbook-block-fails")
    await trust(page)

    // The messages read Name and Token, which have no value yet: neither block waits.
    await expect(greet).toHaveAttribute("data-status", "Idle")
    await expect(fails).toHaveAttribute("data-status", "Idle")

    await who.getByRole("textbox", { name: "Name" }).fill("Ada")
    await who.getByRole("textbox", { name: "Token" }).fill("tok-FAKE-e2e-77")
    await who.getByRole("button", { name: "Submit", exact: true }).click()
    // The Submit renews greet's next run: a Run of the one drawn before it is refused.
    await expect(who).toHaveAttribute("data-status", "Done")

    await greet.getByRole("button", { name: "Run" }).click()
    await expect(greet).toHaveAttribute("data-status", "Done")
    // In place of "Done": its markdown drawn, and the sensitive token redacted.
    await expect(greet.locator(".block-status")).toHaveText("Greeted Ada with <redacted>")
    await expect(greet.locator(".block-status strong")).toHaveText("Ada")
    await expect(page.getByText("tok-FAKE-e2e-77")).toHaveCount(0)

    await fails.getByRole("button", { name: "Run" }).click()
    await expect(fails).toHaveAttribute("data-status", "Failed")
    // In place of "Failed: The script exited with code 1."
    await expect(fails.locator(".block-status")).toHaveText("Could not greet Ada: read the log")
  })

  test("shows its next run before Run: its script, and its env as a run would get it, following the form; Run runs what it shows; a sensitive value never shows, but a run gets it", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("command-preview")] })
    await expectCleanRunbook(page)
    const who = page.locator("#runbook-block-who")
    const greet = page.locator("#runbook-block-greet")
    const later = page.locator("#runbook-block-later")
    const envOf = (block: Locator) => block.getByRole("region", { name: "Environment variables" })
    const TOKEN = "tok-FAKE-e2e-preview-31"
    // greet's and later's markup, text and attributes, which never hold the token.
    const holdingToken = async () => {
      const held: string[] = []
      for (const [id, frame] of [
        ["greet", greet],
        ["later", later],
      ] as const)
        if ((await frame.evaluate((element) => element.outerHTML)).includes(TOKEN)) held.push(id)
      return held
    }
    await trust(page)

    // Before Run, and before the form is submitted: the script as written, its env with the
    // form's starting value, and the sensitive Token by its name only. Token is empty, so greet
    // waits for it and offers no Run.
    const script = greet.getByLabel("Script", { exact: true })
    await expect(script).toHaveText(
      'echo "Hello, $GREETING_NAME" && echo "token: ${#API_TOKEN} characters" && echo "greeted=$GREETING_NAME" >> "$RUNBOOK_OUTPUT"',
    )
    // Capped at 16rem, so a long script scrolls inside its box and leaves Run in reach.
    await expect(script).toHaveCSS("max-height", "256px")
    await expect(envOf(greet).locator("dt")).toHaveText(["GREETING_NAME", "API_TOKEN"])
    await expect(envOf(greet).locator("dd")).toHaveText(["world", "Token hidden: it is sensitive"])
    await expect(greet.getByRole("button", { name: "Run", exact: true })).toBeDisabled()
    // later's env waits for greet's output, and links to greet.
    await expect(envOf(later).locator("dd")).toHaveText(["greet.greeted waits for greet"])
    await expect(envOf(later).getByRole("link", { name: "greet" })).toHaveAttribute(
      "href",
      "#runbook-block-greet",
    )

    // Submitted, the form's values reach the env; Token stays hidden.
    await who.getByRole("textbox", { name: "Name" }).fill("Ada")
    await who.getByRole("textbox", { name: "Token" }).fill(TOKEN)
    await who.getByRole("button", { name: "Submit", exact: true }).click()
    await expect(who).toHaveAttribute("data-status", "Done")
    await expect(envOf(greet).locator("dd")).toHaveText(["Ada", "Token hidden: it is sensitive"])
    expect(await holdingToken()).toEqual([])

    // Typed after the Submit, a value shows at once, and Run runs what the window shows.
    await who.getByRole("textbox", { name: "Name" }).fill("Bob")
    await expect(envOf(greet).locator("dd")).toHaveText(["Bob", "Token hidden: it is sensitive"])
    await greet.getByRole("button", { name: "Run", exact: true }).click()
    await expect(greet).toHaveAttribute("data-status", "Done")
    await expect(greet).toHaveAttribute("data-outcome", "success")
    // The run got the hidden token: the script prints its length, never the token.
    const log = greet.getByLabel("Log output", { exact: true })
    await expect(log).toContainText("Hello, Bob")
    await expect(log).toContainText(`token: ${TOKEN.length} characters`)
    await expect(envOf(later).locator("dd")).toHaveText(["Bob"])

    expect(await holdingToken()).toEqual([])
  })

  test("stops a running Command with Stop: it says it was cancelled, and none of its processes outlives it", async ({
    launch,
  }, testInfo) => {
    // The script writes its own pid and its two sleeps' here (scripts/sleeps.sh).
    const pidsFile = testInfo.outputPath("pids")
    const pids = () =>
      fs.existsSync(pidsFile)
        ? fs.readFileSync(pidsFile, "utf8").split("\n").filter(Boolean).map(Number)
        : []
    try {
      const { page } = await launch({
        args: [testdata("stop")],
        env: { SLEEPS_PIDS_FILE: pidsFile },
      })
      await expectCleanRunbook(page)
      const sleeps = page.locator("#runbook-block-sleeps")
      await trust(page)

      await sleeps.getByRole("button", { name: "Run" }).click()
      await expect(sleeps.locator(".block-status")).toHaveText("Running...")
      await expect.poll(() => pids().length).toBe(3)
      await expect(sleeps.getByRole("button", { name: "Run" })).toBeDisabled()

      await sleeps.getByRole("button", { name: "Stop" }).click()
      await expect(sleeps.locator(".block-status")).toHaveText("Cancelled")
      // The block answered once its processes had ended.
      expect(pids().filter(alive)).toEqual([])
      await expect(sleeps.getByRole("button", { name: "Run" })).toBeVisible()
    } finally {
      // A failed test may leave the script's processes running.
      for (const pid of pids().filter(alive)) process.kill(pid, "SIGKILL")
    }
  })

  test("shows the plan a run writes to $RUNBOOK_PLAN_DIR above its log: a row for each unit that changes, the rest folded, and Show in logs shows a unit's lines", async ({
    launch,
  }) => {
    const folder = fs.realpathSync(testdata("terragrunt-plan"))
    // As its runbook_test.yml runs it: the stand-in terragrunt first on PATH.
    const { page } = await launch({
      args: [folder],
      env: { PATH: `${path.join(folder, "test-stubs", "bin")}:/usr/bin:/bin` },
    })
    await expectCleanRunbook(page)
    const apply = page.locator("#runbook-block-apply_baseline")
    const plan = page.locator("#runbook-block-plan_change")
    await trust(page)

    await apply.getByRole("button", { name: "Run" }).click()
    await expect(apply).toHaveAttribute("data-status", "Done")
    await expect(apply.getByTestId("view-plan")).toHaveCount(0)
    await plan.getByRole("button", { name: "Run" }).click()
    await expect(plan).toHaveAttribute("data-status", "Done")

    // First at the block's foot, open, with the stack's totals.
    const viewPlan = plan.getByTestId("view-plan")
    await expect(plan.locator(".block-foot > :first-child")).toHaveAttribute(
      "data-testid",
      "view-plan",
    )
    await expect(viewPlan.getByRole("button", { name: /^View Plan/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    )
    await expect(
      viewPlan.getByRole("img", { name: /^2 to destroy, 1 to replace, 3 to change\./ }),
    ).toBeVisible()
    // dev and staging change, in the stack's order; prod changes nothing, and folds.
    const units = viewPlan.getByRole("region", { name: "Units" })
    // Each row's crumb: the unit's parent, then its own name.
    await expect(units.getByRole("button", { name: /^subscriptions\/(dev|staging): / })).toHaveText(
      [/^subscriptions \/ dev/, /^subscriptions \/ staging/],
    )
    await expect(units.getByRole("button", { name: /^subscriptions\/prod: / })).toHaveCount(0)
    await expect(units.getByText("1 unit has no changes")).toBeVisible()

    await units.getByRole("button", { name: /^subscriptions\/dev: / }).click()
    await viewPlan.getByRole("button", { name: "Show in logs" }).click()
    await expect(plan.getByRole("textbox", { name: "Find in logs" })).toHaveValue(
      "[subscriptions/dev]",
    )
    await expect(plan.getByText("Showing 1 of 3 lines")).toBeVisible()
    await expect(plan.getByLabel("Log output", { exact: true })).toContainText(
      "[subscriptions/dev] tofu: Plan: 0 to add, 1 to change, 1 to destroy.",
    )
    await expect(plan.getByLabel("Log output", { exact: true })).not.toContainText("staging")
  })
})
