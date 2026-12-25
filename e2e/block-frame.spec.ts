import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test } from "./fixtures.ts"

const runbook = (name: string) => path.join(import.meta.dirname, "runbooks", name)

test.describe("a block's frame", () => {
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
})
