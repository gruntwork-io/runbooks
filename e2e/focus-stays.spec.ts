import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const HELD_MILLIS = 3_000
const REPEAT_MILLIS = 50

test("an Enter held for three seconds on a quick step's button starts one run, and the button keeps the focus", async ({
  launch,
}, testInfo) => {
  const folder = testInfo.outputPath("held")
  const log = testInfo.outputPath("held.log")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, "runbook.mdx"),
    `# Held\n\n<Command id="quick" title="A quick step" command='echo ran >> "${log}"' />\n`,
  )
  const { page } = await launch({ args: [folder], cwd: path.dirname(folder) })
  await expectCleanRunbook(page)
  await trust(page)
  const step = page.locator("#runbook-block-quick")
  const run = step.getByRole("button", seenAs("Run"))
  await run.focus()
  // Playwright sends each press after the first as a repeat, as a keyboard does.
  for (let held = 0; held < HELD_MILLIS; held += REPEAT_MILLIS) {
    await page.keyboard.down("Enter")
    await page.waitForTimeout(REPEAT_MILLIS)
  }
  await page.keyboard.up("Enter")
  await expect(step).toHaveAttribute("data-status", "Done")
  await expect(run).toBeFocused()
  expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"])
})

const TITLE = "Tools this runbook needs"
const TOOLS = `# Tools

<Prerequisites id="tools" title="${TITLE}">

\`\`\`yaml
tools:
  - name: runbooks-e2e-stand-in
    version: ">= 2"
    install: Read [the guide](https://example.com/stand-in).
  - runbooks-e2e-other
\`\`\`

</Prerequisites>
`

test("the focus stays with a tool's link and copy button as a check ends, and goes to the row of buttons from what goes", async ({
  launch,
}, testInfo) => {
  // Only for a tool in a folder named shims does a step offer to copy a path.
  const bin = testInfo.outputPath("shims")
  fs.mkdirSync(bin, { recursive: true })
  const write = (name: string, script: string) =>
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  write("runbooks-e2e-other", "true")
  const folder = testInfo.outputPath("tools")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), TOOLS)
  const home = testInfo.outputPath("home")
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, ".bash_profile"), "")
  const { page } = await launch({
    args: [folder],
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
  const tool = block.locator('[data-testid="tool-runbooks-e2e-stand-in"]')
  const link = tool.getByRole("link", { name: "the guide" })
  const copy = tool.getByRole("button", { name: "Copy Session Folder Path" })
  const fine = block.getByRole("button", { name: /^Nothing to do/ })

  let checks = 0
  /** Starts a check that waits, does what is given, and lets the check end. */
  const during = async (version: string, focus: () => Promise<void>, ends: string) => {
    const go = testInfo.outputPath(`go-${++checks}`)
    write(
      "runbooks-e2e-stand-in",
      `while [ ! -e '${go}' ]; do sleep 0.05; done\necho "runbooks-e2e-stand-in ${version}"`,
    )
    await block.getByRole("button", { name: /^Check (the tools|again)(: |$)/ }).click()
    await expect(block).toHaveAttribute("data-status", "Running")
    await focus()
    fs.writeFileSync(go, "")
    await expect(block).toHaveAttribute("data-status", ends)
    await expect(block).not.toHaveAttribute("data-look", "running")
  }

  await block.getByRole("button", { name: "Show install hints" }).click()
  await during("1.0.0", () => link.focus(), "Failed")
  await expect(block.getByRole("heading", { name: "Fix these" })).toBeVisible()
  await expect(link).toBeFocused()

  await during("1.1.0", () => copy.focus(), "Failed")
  await expect(tool).toContainText("you have 1.1.0")
  await expect(copy).toBeFocused()

  await during("2.1.0", () => fine.focus(), "Done")
  await expect(fine).toHaveCount(0)
  await expect(block.getByRole("group", { name: TITLE, exact: true })).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(block.getByRole("button", seenAs("Check again"))).toBeFocused()
})

const FORM = `# Form

<Inputs id="who" title="Who you are">

\`\`\`yaml
variables:
  - name: Name
    type: string
    validations:
      - required
  - name: Team
    type: string
    validations:
      - required
\`\`\`

</Inputs>
`

test("a required field left empty, by Tab or by a click on nothing, says so and doesn't get the focus back", async ({
  launch,
}, testInfo) => {
  const folder = testInfo.outputPath("form")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), FORM)
  const { page } = await launch({ args: [folder], cwd: path.dirname(folder) })
  await expectCleanRunbook(page)
  await trust(page)
  const step = page.locator("#runbook-block-who")
  const name = step.getByRole("textbox", { name: "Name" })
  const team = step.getByRole("textbox", { name: "Team" })
  const required = (field: string) => step.getByText(`${field} is required`, { exact: true })

  await name.focus()
  await page.keyboard.press("Tab")
  await expect(required("Name")).toBeVisible()
  await expect(name).not.toBeFocused()

  await team.focus()
  await page.getByRole("heading", { name: "Form" }).click()
  await expect(required("Team")).toBeVisible()
  await expect(team).not.toBeFocused()
})
