import fs from "node:fs"
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  path.join(import.meta.dirname, "..", "blocks", "prerequisites", "testdata", name)

const CHECK = { name: "Check the tools", exact: true } as const
const AGAIN = { name: "Check again", exact: true } as const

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

interface Layout {
  readonly height: number
  readonly viewHeight: number
  readonly tools: Readonly<Record<string, number>>
}

async function recordLayouts(
  block: Locator,
): Promise<() => Promise<{ layouts: Layout[]; messages: string[] }>> {
  await block.evaluate((element) => {
    const seen: { layouts: Layout[]; messages: string[] } = { layouts: [], messages: [] }
    Object.assign(globalThis, { prerequisitesSeen: seen })
    const record = () => {
      const box = element.getBoundingClientRect()
      const view = element.querySelector('ul[aria-label="Tools"]')?.parentElement
      const layout: Layout = {
        height: box.height,
        viewHeight: view?.getBoundingClientRect().height ?? 0,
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
    block.evaluate(() => {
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
      "<Prerequisites> <Command> may run commands and scripts on this computer.",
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
    await expect(tools.getByText("Waiting for:")).toBeVisible()
    await expect(uses.getByText("Waiting for:")).toBeVisible()

    const layout = async () => {
      const line = await before.locator('[aria-live="polite"]').boundingBox()
      const list = await before.getByRole("list", { name: "Tools" }).boundingBox()
      return line === null || list === null ? null : { ...list, y: list.y - line.y }
    }
    const listBefore = await layout()
    expect(listBefore).not.toBeNull()
    await before.getByRole("button", CHECK).click()
    await expect(before.locator(".block-status")).toHaveText(
      "Install or update the tools marked below, then check again.",
    )
    const demo = before.locator('[data-testid="tool-runbooks-demo-tool"]')
    await expect(demo).toHaveAttribute("data-status", "missing")
    await expect(demo).toContainText("Not found on PATH.")
    const hint = before.locator('[data-testid="install-runbooks-demo-tool"]')
    await expect(hint).toBeVisible()
    await expect(hint.locator("code")).toHaveText("install")
    const beforeLog = before.getByRole("button", { name: "View Logs", exact: true })
    await expect(beforeLog).toHaveAttribute("aria-expanded", "false")
    await beforeLog.click()
    await expect(before.getByLabel("Log output", { exact: true })).toHaveText(
      /^\[[\dTZ:-]+\] \[ERROR\] runbooks-demo-tool: not found on PATH\.\n\[[\dTZ:-]+\] \[ERROR\] Tools to install or update: runbooks-demo-tool\.\n$/,
    )
    expect(await layout()).toEqual(listBefore)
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
      "Install or update the tools marked below, then check again.",
    )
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

  test("keeps its block's height and each tool's place as one block fails, is checked again and warns", async ({
    launch,
  }, testInfo) => {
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
    // A home of the test's own, whose profile is empty, so the login shell's PATH read has nothing of the runner's.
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
    const seen = await recordLayouts(block)
    const status = block.locator(".block-status")
    const colorOfMark = (tool: Locator) =>
      tool.locator("svg").evaluate((mark) => getComputedStyle(mark).color)

    await block.getByRole("button", CHECK).click()
    await expect(block).toHaveAttribute("data-status", "Failed")
    await expect(standInTool).toHaveAttribute("data-status", "wrongVersion")
    await expect(standInTool).toContainText("1.0.0 at ")
    await expect(standInHint).toBeVisible()
    await expect(optionalTool).toHaveAttribute("data-status", "missing")
    await expect(status).toHaveCSS("color", await colorOfMark(standInTool))

    answer("2.1.0")
    await block.getByRole("button", AGAIN).click()
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(block).toHaveAttribute("data-outcome", "warning")
    await expect(standInTool).toHaveAttribute("data-status", "found")
    await expect(standInTool).toContainText("2.1.0 at ")
    await expect(standInHint).toBeHidden()
    await expect(optionalTool).toHaveAttribute("data-status", "missing")
    await expect(status).toHaveCSS("color", await colorOfMark(optionalTool))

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
