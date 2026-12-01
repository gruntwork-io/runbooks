/**
 * Prerequisites in the window, end to end: its test runbook
 * (blocks/prerequisites/testdata/end-to-end) opened in place. Before it is
 * trusted, the trust prompt names each check, and each check's view lists
 * its tools and the command it runs to read each version. Then, trusted, it
 * runs in the window as its runbook_test.yml runs it, block by block, with
 * the "Check the tools" button: each block's status, the view's message,
 * each tool's mark and result line, a failed check's too, an install hint
 * only for a tool with a problem, the log and the outputs, the tool list
 * where it was, and "Check again" once a check has ended.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "prerequisites", "testdata", name)

const CHECK = { name: "Check the tools", exact: true } as const
const AGAIN = { name: "Check again", exact: true } as const

test.describe("Prerequisites in the window", () => {
  // No test here logs an error on purpose.
  test.use({ consoleErrors: [] })

  test("shows what each check runs before it is trusted: the trust prompt names it, and its view lists its tools and their version commands", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    await expectCleanRunbook(page)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    await expect(prompt.getByRole("listitem")).toHaveText([
      "<Prerequisites> before (The demo tool, before it is installed) may run commands and scripts on this computer.",
      "<Command> install may run commands and scripts on this computer.",
      "<Prerequisites> tools (Tools this runbook needs) may run commands and scripts on this computer.",
      "<Command> uses may run commands and scripts on this computer.",
      "<Prerequisites> broken (The demo tool, with an argument it refuses) may run commands and scripts on this computer.",
    ])

    const tools = page.locator("#runbook-block-tools")
    const list = tools.getByRole("list", { name: "Tools" })
    await expect(list.locator('[data-testid^="tool-"]')).toHaveCount(5)
    await expect(list.locator('[data-testid="tool-bash"]')).toContainText(
      "Reads its version with bash --version",
    )
    await expect(list.locator('[data-testid="tool-runbooks-optional-tool"]')).toContainText(
      "optional",
    )
    await expect(list.locator('[data-testid="any-of-runbooks-no-such-tool-sh"]')).toContainText(
      "Any one of these",
    )
    await expect(
      page.locator("#runbook-block-broken").locator('[data-testid="tool-runbooks-demo-tool"]'),
    ).toContainText("Reads its version with runbooks-demo-tool --refused")
    // Nothing is checked yet: no tool is marked, and an install hint waits for a problem.
    await expect(list.locator('[data-status="unchecked"]')).toHaveCount(6)
    await expect(list.locator('[data-testid="install-runbooks-optional-tool"]')).toBeHidden()
  })

  test("runs end-to-end's checks with Check the tools: a tool not yet installed, then found once installed, a warning that gives its outputs, and a tool that doesn't run", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    const before = page.locator("#runbook-block-before")
    const install = page.locator("#runbook-block-install")
    const tools = page.locator("#runbook-block-tools")
    const uses = page.locator("#runbook-block-uses")
    const broken = page.locator("#runbook-block-broken")
    await trust(page)

    await expect(before.locator(".block-status")).toHaveText("Ready")
    // tools takes its PATH from install, and uses reads tools' outputs.
    await expect(tools.getByText("Waiting for:")).toBeVisible()
    await expect(uses.getByText("Waiting for:")).toBeVisible()

    // Where the view's tools are, from the top of its message's line: the frame's status line above it is not the view's.
    const layout = async () => {
      const line = await before.locator('[aria-live="polite"]').boundingBox()
      const list = await before.getByRole("list", { name: "Tools" }).boundingBox()
      return line === null || list === null ? null : { ...list, y: list.y - line.y }
    }
    const listBefore = await layout()
    expect(listBefore).not.toBeNull()
    await before.getByRole("button", CHECK).click()
    await expect(before.locator(".block-status")).toHaveText(
      "Failed: Tools to install or update: runbooks-demo-tool.",
    )
    await expect(
      before.getByText("Install or update the tools marked below, then check again."),
    ).toBeVisible()
    // The failed check marks the tool it didn't find, says so, and shows its install hint, as markdown.
    const demo = before.locator('[data-testid="tool-runbooks-demo-tool"]')
    await expect(demo).toHaveAttribute("data-status", "missing")
    await expect(demo).toContainText("Not found on PATH.")
    const hint = before.locator('[data-testid="install-runbooks-demo-tool"]')
    await expect(hint).toBeVisible()
    await expect(hint.locator("code")).toHaveText("install")
    await expect(before.getByLabel("Log")).toHaveText(
      /^\[[\dTZ:-]+\] \[ERROR\] runbooks-demo-tool: not found on PATH\.\n\[[\dTZ:-]+\] \[ERROR\] Tools to install or update: runbooks-demo-tool\.\n$/,
    )
    // The message's line was there before the run, so the tools stay where they were.
    expect(await layout()).toEqual(listBefore)
    // A failed check can run again, and its button says so.
    await expect(before.getByRole("button", AGAIN)).toBeVisible()
    await expect(before.getByRole("button", CHECK)).toHaveCount(0)

    await install.getByRole("button", { name: "Run", exact: true }).click()
    await expect(install).toHaveAttribute("data-status", "Done")
    await expect(install).toHaveAttribute("data-outcome", "success")

    await tools.getByRole("button", CHECK).click()
    await expect(tools).toHaveAttribute("data-status", "Done")
    await expect(tools).toHaveAttribute("data-outcome", "warning")
    await expect(
      tools.getByText("The optional tool isn't installed. The runbook works without it."),
    ).toBeVisible()
    // Each tool's line, then the warning, once.
    await expect(tools.getByLabel("Log")).toHaveText(
      /^\[[\dTZ:-]+\] \[INFO\] +bash [\d.]+ \(needs >= 3\): found at \/.*\n\[[\dTZ:-]+\] \[INFO\] +runbooks-demo-tool 1\.2\.3 \(needs >= 1\.2\): found at \/.*\/bin\/runbooks-demo-tool\n\[[\dTZ:-]+\] \[INFO\] +runbooks-no-such-tool: not found on PATH\. sh is installed instead\.\n\[[\dTZ:-]+\] \[INFO\] +sh: found at \/.*\n\[[\dTZ:-]+\] \[WARN\] +runbooks-optional-tool: not found on PATH\. This tool is optional\.\nThe required tools are installed\. Optional tools to install or update: runbooks-optional-tool\.\n$/,
    )
    const outputs = tools.getByLabel("Outputs")
    await expect(outputs.locator("dt")).toHaveText([
      "bash_path",
      "bash_version",
      "bash_error",
      "runbooks_demo_tool_path",
      "runbooks_demo_tool_version",
      "runbooks_demo_tool_error",
      "runbooks_no_such_tool_path",
      "sh_path",
      "runbooks_optional_tool_path",
    ])
    await expect(outputs.locator("dd").nth(4)).toHaveText("1.2.3")
    // Each tool marked: the anyOf list met by sh, so the tool it didn't find isn't needed.
    const status = (tool: string) => tools.locator(`[data-testid="${tool}"]`)
    await expect(status("tool-runbooks-demo-tool")).toContainText(
      /1\.2\.3 at \/.*\/bin\/runbooks-demo-tool/,
    )
    await expect(status("any-of-runbooks-no-such-tool-sh")).toHaveAttribute("data-status", "met")
    await expect(status("tool-runbooks-no-such-tool")).toHaveAttribute("data-status", "missing")
    await expect(status("tool-sh")).toHaveAttribute("data-status", "found")
    await expect(status("tool-runbooks-optional-tool")).toContainText("Not found on PATH.")
    await expect(tools.locator('[data-testid="install-runbooks-optional-tool"]')).toBeVisible()
    await expect(tools.getByRole("button", AGAIN)).toBeVisible()

    await uses.getByRole("button", { name: "Run", exact: true }).click()
    await expect(uses).toHaveAttribute("data-status", "Done")
    await expect(uses).toHaveAttribute("data-outcome", "success")

    await broken.getByRole("button", CHECK).click()
    await expect(broken.locator(".block-status")).toHaveText(
      "Failed: Tools to install or update: runbooks-demo-tool.",
    )
    // The tool that doesn't run, and what it printed, in the view as in the log.
    await expect(broken.locator('[data-testid="tool-runbooks-demo-tool"]')).toHaveAttribute(
      "data-status",
      "broken",
    )
    await expect(broken.locator('[data-testid="tool-error-runbooks-demo-tool"]')).toContainText(
      '"runbooks-demo-tool --refused" exited with code 3. It printed:',
    )
    await expect(broken.getByLabel("Log")).toContainText(
      '"runbooks-demo-tool --refused" exited with code 3. It printed:',
    )
    await expect(broken.getByLabel("Log")).toContainText(
      "runbooks-demo-tool: unknown flag --refused",
    )
  })
})
