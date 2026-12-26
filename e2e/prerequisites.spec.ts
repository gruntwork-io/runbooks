import fs from "node:fs"
import path from "node:path"
import type { Locator } from "@playwright/test"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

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
