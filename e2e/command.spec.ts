import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, filesNamed, test, trust } from "./fixtures.ts"
import { readFromMain } from "./main-process.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "command", "testdata", name)
const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

/** A zombie waiting to be reaped has ended, so it is not a live process. */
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
    // The env's chip for that output is a button too, and its name ("Waiting for setup to run.") holds "run".
    await expect(consume.getByText("Waiting for:")).toBeVisible()
    await expect(consume.getByRole("button", { name: "Run", exact: true })).toBeDisabled()

    await setup.getByRole("button", { name: "Run" }).click()
    await expect(setup).toHaveAttribute("data-status", "Done")
    await expect(setup).toHaveAttribute("data-outcome", "success")
    await expect(setup.getByLabel("Log output", { exact: true })).toHaveText(
      /^\[[\dTZ:-]+\] \[INFO\] +setting up\n$/,
    )
    await expect(
      setup.getByLabel("Log output", { exact: true }).locator("[data-log-line]"),
    ).toHaveAttribute("data-time", /^\d{1,2}:\d{2}:\d{2}/)
    await expect(setup.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText(["region"])
    await expect(setup.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "us-east-1",
    ])
    const made = filesNamed(userDataDir, "made-by-setup.txt")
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
    await expect(fails.getByRole("button", { name: "Run" })).toBeVisible()
  })

  test(
    "runs a script under the bash on PATH on Windows, not a bash.exe in the folder it runs in",
    { tag: "@packaged-only" },
    async ({ launch, userDataDir }) => {
      test.skip(process.platform !== "win32", "only Windows looks for a program in its folder")
      const hostname = path.join(process.env["SystemRoot"]!, "System32", "hostname.exe")
      const { app, page } = await launch({
        args: [runbook("windows-programs")],
        env: { PLANTED_PROGRAM: hostname.replaceAll("\\", "/") },
      })
      await expectCleanRunbook(page)
      await trust(page)
      for (const id of ["plant", "run"]) {
        const block = page.locator(`#runbook-block-${id}`)
        await block.getByRole("button", { name: "Run", exact: true }).click()
        await expect(block).toHaveAttribute("data-status", "Done")
        await expect(block).toHaveAttribute("data-outcome", "success")
      }
      await expect(
        page.locator("#runbook-block-run").getByLabel("Outputs", { exact: true }).locator("dd"),
      ).toHaveText(["bash"])

      const planted = filesNamed(userDataDir, "bash.exe")
      expect(planted).toHaveLength(1)
      const ran = await readFromMain(
        app,
        (_electron, cwd) => {
          const { spawnSync: run } = process.getBuiltinModule("node:child_process")
          const bash = (program: string) =>
            run(program, [], {
              cwd,
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
              encoding: "utf8",
            }).stdout
          const name = "NoDefaultCurrentDirectoryInExePath"
          const asItIs = bash("bash")
          const before = process.env[name]
          try {
            delete process.env[name]
            return { asItIs, unset: bash("bash"), copy: bash(`${cwd}\\bash.exe`) }
          } finally {
            if (before !== undefined) process.env[name] = before
          }
        },
        path.join(userDataDir, path.dirname(planted[0]!)),
      )
      expect(ran.copy.trim()).not.toBe("")
      expect(ran).toEqual({ asItIs: "", unset: ran.copy, copy: ran.copy })
    },
  )

  test("says messages' own words in the status line: successMessage and failMessage, filled from the form, which they don't wait for", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("messages")] })
    await expectCleanRunbook(page)
    const who = page.locator("#runbook-block-who")
    const greet = page.locator("#runbook-block-greet")
    const fails = page.locator("#runbook-block-fails")
    await trust(page)

    await expect(greet).toHaveAttribute("data-status", "Idle")
    await expect(fails).toHaveAttribute("data-status", "Idle")

    await who.getByRole("textbox", { name: "Name" }).fill("Ada")
    await who.getByRole("textbox", { name: "Token" }).fill("tok-FAKE-e2e-77")
    await who.getByRole("button", { name: "Submit", exact: true }).click()
    await expect(who).toHaveAttribute("data-status", "Done")

    await greet.getByRole("button", { name: "Run" }).click()
    await expect(greet).toHaveAttribute("data-status", "Done")
    await expect(greet.locator(".block-status")).toHaveText("Greeted Ada with <redacted>")
    await expect(greet.locator(".block-status strong")).toHaveText("Ada")
    await expect(page.getByText("tok-FAKE-e2e-77")).toHaveCount(0)

    await fails.getByRole("button", { name: "Run" }).click()
    await expect(fails).toHaveAttribute("data-status", "Failed")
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

    const script = greet.getByLabel("Script", { exact: true })
    await expect(script).toHaveText(
      'echo "Hello, $GREETING_NAME" && echo "token: ${#API_TOKEN} characters" && echo "greeted=$GREETING_NAME" >> "$RUNBOOK_OUTPUT"',
    )
    await expect(script).toHaveCSS("max-height", "256px")
    await expect(envOf(greet).locator("dt")).toHaveText(["GREETING_NAME", "API_TOKEN"])
    await expect(envOf(greet).locator("dd")).toHaveText(["world", "Token hidden: it is sensitive"])
    await expect(greet.getByRole("button", { name: "Run", exact: true })).toBeDisabled()
    await expect(envOf(later).locator("dd")).toHaveText(["greet.greeted waits for greet"])
    await expect(envOf(later).getByRole("link", { name: "greet" })).toHaveAttribute(
      "href",
      "#runbook-block-greet",
    )

    await who.getByRole("textbox", { name: "Name" }).fill("Ada")
    await who.getByRole("textbox", { name: "Token" }).fill(TOKEN)
    await who.getByRole("button", { name: "Submit", exact: true }).click()
    await expect(who).toHaveAttribute("data-status", "Done")
    await expect(envOf(greet).locator("dd")).toHaveText(["Ada", "Token hidden: it is sensitive"])
    expect(await holdingToken()).toEqual([])

    await who.getByRole("textbox", { name: "Name" }).fill("Bob")
    await expect(envOf(greet).locator("dd")).toHaveText(["Bob", "Token hidden: it is sensitive"])
    await greet.getByRole("button", { name: "Run", exact: true }).click()
    await expect(greet).toHaveAttribute("data-status", "Done")
    await expect(greet).toHaveAttribute("data-outcome", "success")
    const log = greet.getByLabel("Log output", { exact: true })
    await expect(log).toContainText("Hello, Bob")
    await expect(log).toContainText(`token: ${TOKEN.length} characters`)
    await expect(envOf(later).locator("dd")).toHaveText(["Bob"])

    expect(await holdingToken()).toEqual([])
  })

  test("stops a running Command with Stop: it says it was cancelled, and none of its processes outlives it", async ({
    launch,
  }, testInfo) => {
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
      expect(pids().filter(alive)).toEqual([])
      await expect(sleeps.getByRole("button", { name: "Run" })).toBeVisible()
    } finally {
      for (const pid of pids().filter(alive)) process.kill(pid, "SIGKILL")
    }
  })

  test("shows the plan a run writes to $RUNBOOK_PLAN_DIR above its log: a row for each unit that changes, the rest folded, and Show in logs shows a unit's lines", async ({
    launch,
  }) => {
    const folder = fs.realpathSync(testdata("terragrunt-plan"))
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
    const units = viewPlan.getByRole("region", { name: "Units" })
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
