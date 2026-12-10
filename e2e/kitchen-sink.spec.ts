import type { Locator, Page, TestInfo } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  FIRST_DRAW,
  patchedTestdata,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"

const kitchenSink = (testInfo: TestInfo) =>
  patchedTestdata(testInfo.outputPath("copy"), "kitchen-sink", ["kitchen-sink.patch"])

const blockId = (written: string): string => written.replaceAll("-", "_")

const block = (page: Page, id: string) => page.locator(`#runbook-block-${blockId(id)}`)

const lines = (view: Locator) =>
  view.getByLabel("File text", { exact: true }).locator("code > span > span:last-child")

const BLOCK_IDS = [
  "all-types",
  "simple-inline-cmd",
  "setup-outputs",
  "cmd-with-inputs",
  "consume-outputs",
  "cmd-inline-inputs",
  "inline-cmd-vars",
  "list-complex-data",
  "users-list",
  "teams-list",
  "check-pass",
  "check-warn",
  "check-with-inputs",
  "check-tool-inputs",
  "sample-config",
  "simple-inline-tpl",
  "output-preview",
  "gen-file-tpl",
  "combined-tpl",
  "set-env",
  "verify-env",
  "change-dir",
  "verify-workdir",
  "capture-files",
  "logging-demo",
  "defaults-merge",
  "overrides-merge",
  "merged-inputs-cmd",
  "aws-auth-test",
  "gh-auth-test",
  "google-auth-test",
  "aws-cmd",
  "gh-cmd",
  "gcp-cmd",
  "clone-test",
  "pr-test",
  "dir-picker-test",
  "expr-test",
  "expr-check",
]

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

const AUTH_ID_WARNINGS = [
  /^Line \d+: `awsAuthId` still works, and `envFrom` replaces it: envFrom=\{\["aws-auth-test"\]\} passes the same variables\.$/,
  /^Line \d+: `gitAuthId` still works, and `envFrom` replaces it: envFrom=\{\["gh-auth-test"\]\} passes the same variables\.$/,
  /^Line \d+: `googleAuthId` still works, and `envFrom` replaces it: envFrom=\{\["google-auth-test"\]\} passes the same variables\.$/,
]

const UNNAMED_GIT_CREDENTIAL_WARNING =
  /^Line \d+: <GitClone id="clone-test"> names no git credential, and the runbook has one, <GitHubAuth id="gh-auth-test">\. .* Add gitAuthId="gh-auth-test" to name it; the block then waits for it to sign in\.$/

const WARNINGS = [...AUTH_ID_WARNINGS, UNNAMED_GIT_CREDENTIAL_WARNING]

test.describe("kitchen-sink in the window", () => {
  test("opens clean but for its three *AuthId warnings and its clone's gitAuthId one, with its emphasis, strikethrough and table, and all 39 block ids at once", async ({
    launch,
  }, testInfo) => {
    const { page } = await launch({ args: [kitchenSink(testInfo)] })
    await expectCleanRunbook(page, { warnings: WARNINGS, ...FIRST_DRAW })
    await expect(runbookHeading(page, "Kitchen Sink Test Runbook")).toBeVisible()

    const formatting = page.locator(".runbook-body p").filter({ hasText: "Bold text" })
    await expect(formatting.locator("em")).toHaveText(["italic text", "bold italic"])
    await expect(formatting.locator("del")).toHaveText(["strikethrough"])
    const table = page.locator(".runbook-body table").filter({ hasText: "Full GFM support" })
    await expect(table.getByRole("columnheader")).toHaveText(["Feature", "Status", "Notes"])
    await expect(table.getByRole("cell")).toHaveText([
      "Markdown",
      "Working",
      "Full GFM support",
      "Blocks",
      "Working",
      "All types",
      "Templates",
      "Working",
      "Boilerplate engine",
    ])

    await expect
      .poll(
        () =>
          page
            .locator("section[id^='runbook-block-']")
            .evaluateAll((frames) => frames.map((frame) => frame.id)),
        FIRST_DRAW,
      )
      .toEqual(BLOCK_IDS.map((id) => `runbook-block-${blockId(id)}`))
  })

  test("trusted: expr-test's and expr-check's titles follow all-types' Submit, an inline and a script Command run, check-with-inputs checks its form's value, and users-list and teams-list render list-complex-data's JSON", async ({
    launch,
  }, testInfo) => {
    const { page } = await launch({ args: [kitchenSink(testInfo)], env: DEV_MODE })
    await trust(page)
    const allTypes = block(page, "all-types")
    const exprTest = block(page, "expr-test")
    const exprCheck = block(page, "expr-check")

    await expect(allTypes).toHaveAttribute("data-status", "NeedsInput")
    await expect(exprTest.locator(".block-title")).toHaveText("Deploy to dev")
    await expect(exprCheck.locator(".block-title")).toHaveText("Validate dev environment")
    await allTypes.getByRole("textbox", { name: "Required String" }).fill("filled")
    await allTypes.getByRole("combobox", { name: "Enum Field" }).selectOption("prod")
    await expect(allTypes).toHaveAttribute("data-status", "Idle")
    await allTypes.getByRole("button", { name: "Submit", exact: true }).click()
    await expect(allTypes).toHaveAttribute("data-status", "Done")
    await expect(exprTest.locator(".block-title")).toHaveText("Deploy to prod")
    await expect(exprCheck.locator(".block-title")).toHaveText("Validate prod environment")
    await expect(block(page, "cmd-with-inputs").locator(".block-title")).toHaveText(
      "Command Using Inputs: prod",
    )

    const inline = block(page, "simple-inline-cmd")
    await inline.getByRole("button", { name: "Run", exact: true }).click()
    await expect(inline).toHaveAttribute("data-status", "Done")
    await expect(inline).toHaveAttribute("data-outcome", "success")
    await expect(inline.locator(".block-status")).toHaveText("Inline command succeeded!")
    await expect(inline.getByLabel("Log output", { exact: true })).toContainText(
      "Hello from an inline command!",
    )

    const setup = block(page, "setup-outputs")
    await setup.getByRole("button", { name: "Run", exact: true }).click()
    await expect(setup).toHaveAttribute("data-status", "Done")
    await expect(setup).toHaveAttribute("data-outcome", "success")
    await expect(setup.getByLabel("Outputs", { exact: true }).locator("dd")).toHaveText([
      "123456789012",
      "us-west-2",
      "kitchen-sink",
    ])
    await expect(exprTest.locator(".block-description")).toContainText(
      "deploying to account 123456789012 in us-west-2",
    )
    await expect(exprCheck.locator(".block-description")).toHaveText(
      "Checking account 123456789012",
    )

    const check = block(page, "check-with-inputs")
    await expect(
      block(page, "check-tool-inputs").getByRole("textbox", { name: "Tool Version" }),
    ).toHaveValue("1.0.0")
    await check.getByRole("button", { name: "Check", exact: true }).click()
    await expect(check).toHaveAttribute("data-status", "Done")
    await expect(check).toHaveAttribute("data-outcome", "success")
    await expect(check.locator(".block-status")).toHaveText("Version 1.0.0 looks good!")
    await expect(check.getByLabel("Log output", { exact: true })).toContainText(
      "Checking tool version: 1.0.0",
    )

    const users = block(page, "users-list")
    const teams = block(page, "teams-list")
    await expect(users.getByText("Waiting for template to render...")).toBeVisible()
    const data = block(page, "list-complex-data")
    await data.getByRole("button", { name: "Run", exact: true }).click()
    await expect(data).toHaveAttribute("data-status", "Done")
    await expect(data).toHaveAttribute("data-outcome", "success")
    await expect(users.locator(".truncate")).toHaveText("users.txt")
    await expect(lines(users)).toHaveText([
      "=== Organization Users ===",
      "- alice",
      "- bob",
      "- charlie",
      "",
    ])
    await expect(teams.locator(".truncate")).toHaveText("teams.yaml")
    await expect(lines(teams)).toHaveText([
      "teams:",
      "  engineering:",
      "    lead: alice",
      "    members:",
      "      - bob",
      "      - charlie",
      "  product:",
      "    lead: diana",
      "    members:",
      "      - eve",
      "",
    ])
  })

  test("trusted: verify-env gets the variables set-env writes through envFrom, and verify-workdir starts in the working folder after change-dir's cd", async ({
    launch,
  }, testInfo) => {
    const { page } = await launch({ args: [kitchenSink(testInfo)], env: DEV_MODE })
    await trust(page)
    const succeeds = async (id: string, button: "Run" | "Check") => {
      const frame = block(page, id)
      await frame.getByRole("button", { name: button, exact: true }).click()
      await expect(frame).toHaveAttribute("data-status", "Done")
      await expect(frame).toHaveAttribute("data-outcome", "success")
      return frame
    }

    await succeeds("set-env", "Run")
    const verifyEnv = await succeeds("verify-env", "Check")
    await expect(verifyEnv.locator(".block-status")).toHaveText("Environment variables passed!")
    await expect(verifyEnv.getByLabel("Log output", { exact: true })).toContainText(
      "OK: KS_ENV_VAR=kitchen-sink-value",
    )
    await expect(verifyEnv.getByLabel("Log output", { exact: true })).toContainText(
      "OK: KS_COUNTER=42",
    )

    // macOS's /tmp is a link to /private/tmp.
    const changeDir = await succeeds("change-dir", "Run")
    await expect(changeDir.getByLabel("Log output", { exact: true })).toContainText(
      /Changed to: (\/private)?\/tmp/,
    )
    const verifyWorkdir = await succeeds("verify-workdir", "Check")
    await expect(verifyWorkdir.locator(".block-status")).toHaveText(
      "Started in the working directory.",
    )
    await expect(verifyWorkdir.getByLabel("Log output", { exact: true })).toContainText(
      "OK: Working directory is /",
    )
  })
})
