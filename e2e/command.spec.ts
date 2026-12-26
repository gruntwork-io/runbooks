import fs from "node:fs"
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, filesNamed, test, trust } from "./fixtures.ts"
import { readFromMain } from "./main-process.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "command", "testdata", name)
const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

test.describe("Command in the window", () => {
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
