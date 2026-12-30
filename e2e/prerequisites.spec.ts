import fs from "node:fs"
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const CHECK = { name: "Check the tools", exact: true } as const
const AGAIN = { name: "Check again", exact: true } as const

const STEADY = `# Steady tools

## Tools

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

const fitsItsWidth = (element: Locator) =>
  expect
    .poll(() => element.evaluate((box) => box.scrollWidth - box.clientWidth))
    .toBeLessThanOrEqual(0)

test.describe("Prerequisites in the window", () => {
  test("sorts its tools into groups as one block fails, keeps them grey while it checks again, and warns", async ({
    launch,
  }, testInfo) => {
    const bin = testInfo.outputPath("bin", "long".repeat(30), "path".repeat(30))
    fs.mkdirSync(bin, { recursive: true })
    const standIn = path.join(bin, "runbooks-e2e-stand-in")
    const answer = (version: string, before = "") =>
      fs.writeFileSync(standIn, `#!/bin/sh\n${before}echo "runbooks-e2e-stand-in ${version}"\n`, {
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
    const view = block.locator('[data-testid="checked-tools"]')
    const standInTool = view.locator('[data-testid="tool-runbooks-e2e-stand-in"]')
    const optionalTool = view.locator('[data-testid="tool-runbooks-e2e-optional-tool"]')
    const standInHint = view.locator('[data-testid="install-runbooks-e2e-stand-in"]')
    const group = (name: string) => view.getByRole("heading", { name, level: 3 })
    const status = block.locator(".block-status")
    const colorOfMark = (tool: Locator) =>
      tool.locator("svg").evaluate((mark) => getComputedStyle(mark).color)
    const wrongVersion = "Wrong version: you have 1.0.0, and this runbook needs >= 2."

    await block.getByRole("button", CHECK).click()
    await expect(block).toHaveAttribute("data-status", "Failed")
    await expect(status).toHaveText(
      "Fix these, then check again: runbooks-e2e-stand-in (wrong version). You can do without: runbooks-e2e-optional-tool.",
    )
    await expect(group("Fix these")).toBeVisible()
    await expect(group("You can do without")).toBeVisible()
    await expect(group("Nothing to do")).toBeHidden()
    await expect(standInTool).toHaveAttribute("data-status", "wrongVersion")
    await expect(standInTool).toContainText(wrongVersion)
    await expect(standInTool).toContainText(standIn)
    await expect(standInHint).toBeVisible()
    await expect(optionalTool).toHaveAttribute("data-status", "missing")
    await expect(status).toHaveCSS("color", await colorOfMark(standInTool))
    await fitsItsWidth(block)
    const ink = await standInTool
      .getByText(wrongVersion)
      .evaluate((words) => getComputedStyle(words).color)

    const go = testInfo.outputPath("go")
    answer("2.1.0", `while [ ! -e '${go}' ]; do sleep 0.05; done\n`)
    await block.getByRole("button", AGAIN).click()
    await expect(view).toHaveAttribute("aria-busy", "true")
    await expect(group("Fix these")).toBeVisible()
    await expect(standInTool).toHaveAttribute("data-status", "wrongVersion")
    await expect(standInTool.getByText(wrongVersion)).not.toHaveCSS("color", ink)

    fs.writeFileSync(go, "")
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(block).toHaveAttribute("data-outcome", "warning")
    await expect(status).toHaveText(
      "You can go on. Optional tools that didn't pass: runbooks-e2e-optional-tool (not found).",
    )
    await expect(view).not.toHaveAttribute("aria-busy")
    await expect(group("Fix these")).toBeHidden()
    await expect(group("Nothing to do")).toBeVisible()
    await expect(standInTool).toHaveAttribute("data-status", "found")
    await expect(standInTool).toContainText("2.1.0")
    await expect(standInTool).toContainText(standIn)
    await expect(standInHint).toBeHidden()
    await expect(optionalTool).toHaveAttribute("data-status", "missing")
    await fitsItsWidth(block)
  })
})
