import fs from "node:fs"
import type { Page } from "@playwright/test"
import { expect, test } from "./fixtures.ts"

/** The window's notice that `file` did not open. */
const notice = (page: Page, file: string) =>
  page.getByRole("alert", { name: `Runbooks could not open ${file}` })

test.describe("a runbook that would take seconds to read", () => {
  test("is refused where reading stopped, for a chain of template literals 84 KB long", async ({
    launch,
  }, testInfo) => {
    const file = testInfo.outputPath("slow-expression.mdx")
    fs.writeFileSync(
      file,
      `# Slow\n\n<Run id="a" env={{ A: ${"`${x}`+".repeat(12_000)}\`x\` }} />\n`,
    )
    const { page, mainOutput } = await launch({ args: [file] })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    await expect(notice(page, file)).toContainText(`${file}:3:17: Move the values of the`)
    await expect
      .poll(mainOutput)
      .toContain(
        `Runbooks could not open ${file}:\n  ${file}:3:17: Move the values of the \`{...}\` expressions up to here into a file a block names.`,
      )
  })

  test("is refused at the 5,001st of 6,000 list items", async ({ launch }, testInfo) => {
    const file = testInfo.outputPath("slow-list.mdx")
    fs.writeFileSync(file, `# Slow\n\n${"- x\n".repeat(6_000)}`)
    const { page, output } = await launch({ args: [file] })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    await expect(notice(page, file)).toContainText(`${file}:5003:1: Split the runbook:`)
    await expect
      .poll(output)
      .toContain(`${file}:5003:1: Split the runbook: it may hold at most 5,000 list items.`)
  })

  test("is refused at the 499th row of a table of 5 columns", async ({ launch }, testInfo) => {
    const file = testInfo.outputPath("slow-table.mdx")
    const head = "| h1 | h2 | h3 | h4 | h5 |\n|---|---|---|---|---|\n"
    fs.writeFileSync(file, `# Inventory\n\n${head}${"| a | b | c | d | e |\n".repeat(600)}`)
    const { page, output } = await launch({ args: [file] })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    await expect(notice(page, file)).toContainText(`${file}:503:1: Split the runbook:`)
    await expect
      .poll(output)
      .toContain(
        `${file}:503:1: Split the runbook: it may hold at most 3,000 link, emphasis and table characters.`,
      )
  })
})
