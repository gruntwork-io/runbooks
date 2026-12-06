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
 * As the old web/e2e/prerequisites.spec.ts, one block fails, is checked
 * again and warns, against a stand-in tool on PATH whose version the test
 * changes between the checks, and its view keeps its height and each
 * tool's place at every change between. The view is what the block draws:
 * the frame below it draws the log and the outputs, which grow.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "prerequisites", "testdata", name)

const CHECK = { name: "Check the tools", exact: true } as const
const AGAIN = { name: "Check again", exact: true } as const

/** A tool at version 2 or later, and an optional tool nothing installs, so a check that finds the first warns. */
const STEADY = `# Steady tools

<Prerequisites id="tools" title="Tools this runbook needs">

\`\`\`yaml
tools:
  - name: runbooks-e2e-stand-in
    version: ">= 2"
    install: Install version 2 or later.
  - name: runbooks-e2e-optional-tool
    optional: true
    install: Nothing installs it, so the check warns.
\`\`\`

</Prerequisites>
`

/** What the view looks like at one moment: its height, each tool's offset from its top, and its message. */
interface Layout {
  readonly height: number
  readonly tools: Readonly<Record<string, number>>
}

/**
 * Records, from now on, each layout `view` takes that differs from the one
 * before, on every change inside it and every change of its size, and each
 * message its status line shows. Returns a reader of both.
 */
async function recordLayouts(
  view: Locator,
): Promise<() => Promise<{ layouts: Layout[]; messages: string[] }>> {
  await view.evaluate((element) => {
    const seen: { layouts: Layout[]; messages: string[] } = { layouts: [], messages: [] }
    Object.assign(globalThis, { prerequisitesSeen: seen })
    const record = () => {
      const box = element.getBoundingClientRect()
      const layout: Layout = {
        height: box.height,
        tools: Object.fromEntries(
          Array.from(element.querySelectorAll<HTMLElement>('[data-testid^="tool-"]'), (tool) => [
            tool.dataset["testid"] ?? "",
            tool.getBoundingClientRect().top - box.top,
          ]),
        ),
      }
      if (JSON.stringify(layout) !== JSON.stringify(seen.layouts.at(-1))) seen.layouts.push(layout)
      const message = element.querySelector('[aria-live="polite"]')?.textContent ?? ""
      if (message !== seen.messages.at(-1)) seen.messages.push(message)
    }
    record()
    new MutationObserver(record).observe(element, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    })
    new ResizeObserver(record).observe(element)
  })
  return () =>
    view.evaluate(() => {
      const seen = Reflect.get(globalThis, "prerequisitesSeen") as {
        layouts: Layout[]
        messages: string[]
      }
      return { layouts: [...seen.layouts], messages: [...seen.messages] }
    })
}

test.describe("Prerequisites in the window", () => {
  test("shows what each check runs before it is trusted: the trust prompt names it, and its view lists its tools and their version commands", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("end-to-end")] })
    await expectCleanRunbook(page)
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    await expect(prompt.getByRole("listitem")).toHaveText([
      "<Prerequisites> before The demo tool, before it is installed may run commands and scripts on this computer.",
      "<Command> install may run commands and scripts on this computer.",
      "<Prerequisites> tools Tools this runbook needs may run commands and scripts on this computer.",
      "<Command> uses may run commands and scripts on this computer.",
      "<Prerequisites> broken The demo tool, with an argument it refuses may run commands and scripts on this computer.",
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

    await expect(before).toHaveAttribute("data-status", "Idle")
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
    // The tool list shows what the check found, so the log stays closed until opened, as today's.
    const beforeLog = before.getByRole("button", { name: "View Logs", exact: true })
    await expect(beforeLog).toHaveAttribute("aria-expanded", "false")
    await beforeLog.click()
    await expect(before.getByLabel("Log output", { exact: true })).toHaveText(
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
    await tools.getByRole("button", { name: "View Logs", exact: true }).click()
    await expect(tools.getByLabel("Log output", { exact: true })).toHaveText(
      /^\[[\dTZ:-]+\] \[INFO\] +bash [\d.]+ \(needs >= 3\): found at \/.*\n\[[\dTZ:-]+\] \[INFO\] +runbooks-demo-tool 1\.2\.3 \(needs >= 1\.2\): found at \/.*\/bin\/runbooks-demo-tool\n\[[\dTZ:-]+\] \[INFO\] +runbooks-no-such-tool: not found on PATH\. sh is installed instead\.\n\[[\dTZ:-]+\] \[INFO\] +sh: found at \/.*\n\[[\dTZ:-]+\] \[WARN\] +runbooks-optional-tool: not found on PATH\. This tool is optional\.\nThe required tools are installed\. Optional tools to install or update: runbooks-optional-tool\.\n$/,
    )
    const outputs = tools.getByLabel("Outputs", { exact: true })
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
    await broken.getByRole("button", { name: "View Logs", exact: true }).click()
    await expect(broken.getByLabel("Log output", { exact: true })).toContainText(
      '"runbooks-demo-tool --refused" exited with code 3. It printed:',
    )
    await expect(broken.getByLabel("Log output", { exact: true })).toContainText(
      "runbooks-demo-tool: unknown flag --refused",
    )
  })

  test("keeps its view's height and each tool's place as one block fails, is checked again and warns", async ({
    launch,
  }, testInfo) => {
    // The stand-in, on PATH from launch, answers 1.0.0 until the test changes it.
    const bin = testInfo.outputPath("bin")
    fs.mkdirSync(bin, { recursive: true })
    const standIn = path.join(bin, "runbooks-e2e-stand-in")
    const answer = (version: string) =>
      fs.writeFileSync(standIn, `#!/bin/sh\necho "runbooks-e2e-stand-in ${version}"\n`, {
        mode: 0o755,
      })
    answer("1.0.0")
    const runbookDir = testInfo.outputPath("steady")
    fs.mkdirSync(runbookDir, { recursive: true })
    fs.writeFileSync(path.join(runbookDir, "runbook.mdx"), STEADY)
    // Each check reads PATH again from the login shell first, which adds
    // to PATH and keeps the stand-in's folder: a home of the test's own,
    // whose profile is empty, so the read has nothing of the runner's.
    const home = testInfo.outputPath("home")
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(path.join(home, ".bash_profile"), "")
    const { page } = await launch({
      args: [runbookDir],
      env: {
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
        HOME: home,
        SHELL: "/bin/bash",
        TERM: "xterm-256color",
        TERM_PROGRAM: "runbooks-e2e",
      },
    })
    await expectCleanRunbook(page)
    await trust(page)
    const block = page.locator("#runbook-block-tools")
    const view = block.locator('div:has(> ul[aria-label="Tools"])')
    const standInTool = view.locator('[data-testid="tool-runbooks-e2e-stand-in"]')
    const optionalTool = view.locator('[data-testid="tool-runbooks-e2e-optional-tool"]')
    const standInHint = view.locator('[data-testid="install-runbooks-e2e-stand-in"]')
    const seen = await recordLayouts(view)

    await block.getByRole("button", CHECK).click()
    await expect(block).toHaveAttribute("data-status", "Failed")
    await expect(standInTool).toHaveAttribute("data-status", "wrongVersion")
    await expect(standInTool).toContainText("1.0.0 at ")
    await expect(standInHint).toBeVisible()
    await expect(optionalTool).toHaveAttribute("data-status", "missing")

    answer("2.1.0")
    await block.getByRole("button", AGAIN).click()
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(block).toHaveAttribute("data-outcome", "warning")
    await expect(standInTool).toHaveAttribute("data-status", "found")
    await expect(standInTool).toContainText("2.1.0 at ")
    await expect(standInHint).toBeHidden()
    await expect(optionalTool).toHaveAttribute("data-status", "missing")

    // The view was watched through both checks, and kept one layout throughout.
    const { layouts, messages } = await seen()
    expect(messages).toEqual(
      expect.arrayContaining([
        "Install or update the tools marked below, then check again.",
        "The required tools are installed. Some optional ones are missing or out of date.",
      ]),
    )
    expect(layouts).toEqual([layouts[0]])
  })
})
