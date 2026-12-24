import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

const savedInstructionMode = (userDataDir: string): unknown => {
  const file = path.join(userDataDir, "settings.json")
  return fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, "utf8")).settings?.instructionMode
    : undefined
}

test.describe("a block's frame", () => {
  test("shows a Command's id badge, and that it waits for trust, with Run off", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("walk")] })
    await expectCleanRunbook(page)
    const block = page.getByRole("region", { name: "<Command> block" })
    await expect(block.getByRole("button", { name: "Copy block ID" })).toHaveText("ID")
    await expect(block.getByText("Nothing runs until you trust this runbook.")).toBeVisible()
    await expect(block.getByRole("button", { name: "Run" })).toBeDisabled()
  })

  test("marks each invisible character in a block's title and the runbook's text, a chip by its code point", async ({
    launch,
  }, testInfo) => {
    const runbookDir = testInfo.outputPath("invisible")
    fs.mkdirSync(runbookDir, { recursive: true })
    fs.writeFileSync(
      path.join(runbookDir, "runbook.mdx"),
      [
        "# Deploy",
        "",
        "Run it\u202E now, then\u200B check.",
        "",
        '<Command id="deploy" title="Deploy\u202Eexe" command="echo deployed" />',
        "",
      ].join("\n"),
    )
    const { page } = await launch({ args: [runbookDir] })
    await expectCleanRunbook(page)
    const title = page.locator("#runbook-block-deploy .block-title")
    const text = page.locator("article.runbook p", { hasText: "Run it" })
    await expect(title).toHaveText("DeployU+202Eexe")
    await expect(text).toHaveText("Run itU+202E now, thenU+200B check.")
    for (const mark of [
      title.locator("mark.next-run-invisible"),
      text.locator("mark.next-run-invisible").first(),
      text.locator("mark.next-run-invisible").last(),
    ]) {
      await expect(mark).toBeVisible()
      await expect(mark).toHaveCSS("font-size", "10px")
    }
    await expect(text.locator("mark.next-run-invisible")).toHaveText(["U+202E", "U+200B"])
  })

  test("says which block a Command waits for, and its link scrolls to that block", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("waiting")] })
    await expectCleanRunbook(page)
    const deploy = page.locator("#runbook-block-deploy")
    const build = page.locator("#runbook-block-build")
    const link = deploy.getByRole("link", { name: "build" })
    await expect(deploy.getByText("Waiting for:")).toBeVisible()
    await expect(link).toHaveAttribute("href", "#runbook-block-build")
    await expect(build).not.toBeInViewport()
    await link.click()
    await expect(build).toBeInViewport()
  })

  test("shows a Command's command to copy in instruction mode, says the mode is on, and offers no Run", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("walk")], settings: { instructionMode: true } })
    const banner = page.getByText(
      "Instruction mode is on, so Runbooks runs nothing. Each step shows the command for you to copy and run.",
    )
    await expect(banner).toBeVisible()
    const block = page.getByRole("region", { name: "<Command> block" })
    await expect(block.getByText("Run this command:")).toBeVisible()
    await expect(block.locator(".block-command code")).toHaveText("touch ran-on-open")
    await expect(block.locator(".block-command")).toHaveCSS("user-select", "all")
    await expect(block.getByText("Nothing runs until you trust this runbook.")).toHaveCount(0)
    await expect(block.getByRole("button", { name: "Run" })).toHaveCount(0)

    await page.getByRole("button", { name: "Turn off Instruction mode" }).focus()
    await page.keyboard.down("Enter")
    await expect(banner).toHaveCount(0)
    await expect(page.locator(".runbook > .trust")).toBeFocused()
    await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    await expect(block.getByText("Nothing runs until you trust this runbook.")).toBeVisible()
  })

  test("shows a Command's env in instruction mode as exports to copy before its command, quoted, with a value a terminal can't take left out and the reason under them", async ({
    launch,
  }, testInfo) => {
    const runbookDir = testInfo.outputPath("env")
    fs.mkdirSync(runbookDir, { recursive: true })
    fs.writeFileSync(
      path.join(runbookDir, "runbook.mdx"),
      [
        "# Deploy",
        "",
        `<Command id="deploy" env={{ REGION: "us-east-1", NOTE: "it's", HIDDEN: "x\\u200By" }} command='echo "$REGION"' />`,
        "",
      ].join("\n"),
    )
    const { page } = await launch({ args: [runbookDir], settings: { instructionMode: true } })
    const block = page.locator("#runbook-block-deploy")
    await expect(block.getByText("Run this command:")).toBeVisible()
    const code = block.locator(".block-command")
    await expect
      .poll(() => code.evaluateAll((steps) => steps.map((step) => step.textContent)))
      .toEqual([
        "export REGION='us-east-1'\nexport NOTE='it'\\''s'\nexport HIDDEN='<HIDDEN>'",
        'echo "$REGION"',
      ])
    for (const step of await code.all()) await expect(step).toHaveCSS("user-select", "all")
    await expect(
      block.getByText(
        "The export of HIDDEN leaves out its value, as it can't be pasted: it holds U+200B, a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show.",
      ),
    ).toBeVisible()
    await expect(block.getByRole("button", { name: "Run" })).toHaveCount(0)
  })

  test("turns instruction mode on from the Menu: no banner while it is off, then the banner and a Command's command to copy in place of its Run", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch({ args: [runbook("walk")] })
    await expectCleanRunbook(page)
    await trust(page)
    const banner = page.getByText(
      "Instruction mode is on, so Runbooks runs nothing. Each step shows the command for you to copy and run.",
    )
    const block = page.getByRole("region", { name: "<Command> block" })
    const run = block.getByRole("button", { name: "Run", exact: true })
    await expect(run).toBeVisible()
    await expect(banner).toHaveCount(0)
    await expect(block.getByText("Run this command:")).toHaveCount(0)

    await page.getByRole("button", { name: "Menu" }).click()
    const toggle = page.getByRole("menuitemcheckbox", { name: "Instruction mode" })
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect(banner).toBeVisible()
    await expect(block.getByText("Run this command:")).toBeVisible()
    await expect(block.locator(".block-command code")).toHaveText("touch ran-on-open")
    await expect(run).toHaveCount(0)
    await expect.poll(() => savedInstructionMode(userDataDir)).toBe(true)
  })

  test("marks a step done in instruction mode from its corner: the block turns green and counts as done, until the mark comes off", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [runbook("walk")], settings: { instructionMode: true } })
    const block = page.getByRole("region", { name: "<Command> block" })
    const progress = page.getByRole("progressbar", { name: "Runbook progress" })
    const unmarked = async () => {
      await expect(block).not.toHaveAttribute("data-completed")
      await expect(progress).toHaveAttribute("aria-valuetext", "0 of 1 step done")
    }
    await unmarked()
    await expect(block.getByRole("button", { name: "Mark as done", pressed: false })).toHaveText(
      "Mark as done",
    )

    await block.getByRole("button", { name: "Mark as done", pressed: false }).click()
    await expect(block).toHaveAttribute("data-completed", "true")
    await expect(progress).toHaveAttribute("aria-valuetext", "1 of 1 step done")
    await expect(block).toHaveAttribute("data-status", "Blocked")
    const marked = block.getByRole("button", { name: "Mark as done", pressed: true })
    await expect(marked).toHaveText("Done")
    await expect(block).toHaveCSS(
      "background-color",
      await page.evaluate(() => {
        const done = document.createElement("section")
        done.className = "block-frame"
        done.dataset["status"] = "Done"
        document.body.append(done)
        const color = getComputedStyle(done).backgroundColor
        done.remove()
        return color
      }),
    )

    await marked.click()
    await unmarked()
  })

  test("in instruction mode, says no step waits for trust while a form's values reach the commands to copy, and says it again once the mode is off", async ({
    launch,
  }, testInfo) => {
    const runbookDir = testInfo.outputPath("launch")
    fs.mkdirSync(runbookDir, { recursive: true })
    const command = (id: string) =>
      `<Command id="${id}" inputsId="service" env={{ SERVICE: "{{ .inputs.ServiceName }}" }} command={\`echo "$SERVICE"\`} />`
    fs.writeFileSync(
      path.join(runbookDir, "runbook.mdx"),
      [
        "# Launch",
        "",
        '<Chapter title="Plan">',
        "",
        '<Inputs id="service" title="Service details">',
        "```yaml",
        "variables:",
        "  - name: ServiceName",
        "    type: string",
        "    default: parcel-eta",
        "```",
        "</Inputs>",
        "",
        "</Chapter>",
        "",
        '<Chapter title="Build">',
        "",
        command("build"),
        "",
        "</Chapter>",
        "",
      ].join("\n"),
    )
    const { page } = await launch({ args: [runbookDir] })
    await expectCleanRunbook(page)
    const form = page.locator("#runbook-block-service")
    const build = page.locator("#runbook-block-build")
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    const line = page.getByText("Nothing runs until you trust this runbook.")
    const bar = page.getByRole("navigation", { name: "Chapters", exact: true })
    const instructionMode = async () => {
      await page.getByRole("button", { name: "Menu" }).click()
      await page.getByRole("menuitemcheckbox", { name: "Instruction mode" }).click()
    }
    await expect(form.getByText("Nothing runs until you trust this runbook.")).toBeVisible()

    await instructionMode()
    await expect(prompt).toHaveCount(0)
    await expect(form).toHaveAttribute("data-status", "Blocked")
    await expect(line).toHaveCount(0)
    await expect(page.locator(".block-blockers")).toHaveCount(0)

    await form.getByRole("textbox", { name: "Service Name" }).fill("arrival-api")
    await bar.getByRole("button", { name: "Next chapter: Build" }).click()
    await expect(build.locator(".block-command code").first()).toHaveText(
      "export SERVICE='arrival-api'",
    )
    await expect(page.locator(".block-blockers")).toHaveCount(0)

    await instructionMode()
    await expect(build.getByText("Nothing runs until you trust this runbook.")).toBeVisible()
    await expect(form.locator(".block-blockers")).toHaveText(
      "Nothing runs until you trust this runbook. Go to the trust notice",
    )
    await expect(prompt).toBeVisible()
    expect(
      await prompt.evaluate((asked) =>
        Boolean(
          asked.compareDocumentPosition(document.getElementById("runbook-block-service")!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ),
    ).toBe(true)
  })
})
