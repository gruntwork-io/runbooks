import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, test } from "./fixtures.ts"

const notice = (page: Page, file: string) =>
  page.getByRole("dialog", { name: `Can't open ${path.basename(file)}` })

test.describe("a runbook that would take seconds to read", () => {
  test("is refused at the 499th row of a table of 5 columns", async ({ launch }, testInfo) => {
    const file = testInfo.outputPath("slow-table.mdx")
    const head = "| h1 | h2 | h3 | h4 | h5 |\n|---|---|---|---|---|\n"
    fs.writeFileSync(file, `# Inventory\n\n${head}${"| a | b | c | d | e |\n".repeat(600)}`)
    const { page, output } = await launch({ args: [file] })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    await expect(notice(page, file)).toContainText(
      `${path.basename(file)}, line 503Split the runbook:`,
    )
    await expect
      .poll(output)
      .toContain(
        `${file}:503:1: Split the runbook: it may hold at most 3,000 link, emphasis and table characters.`,
      )
  })
})
