import fs from "node:fs"
import path from "node:path"
import type { Locator, Page, TestInfo } from "@playwright/test"
import {
  clickMenuItem,
  dialogPicks,
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"

function scriptRunbook(heading: string): Readonly<Record<string, string>> {
  return {
    "greet.sh": "#!/bin/bash\necho script-before\n",
    "runbook.mdx": `# ${heading}\n\n<Command id="greet" path="greet.sh" />\n`,
  }
}

function runbookFolder(
  testInfo: TestInfo,
  files: Readonly<Record<string, string>>,
  folderName = "runbook",
): string {
  const folder = testInfo.outputPath(folderName)
  fs.mkdirSync(folder, { recursive: true })
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text)
  return folder
}

async function launchOn(
  launch: (options?: LaunchOptions) => Promise<Launched>,
  flags: ReadonlyArray<string>,
  folder: string,
  heading: string,
): Promise<Launched> {
  const launched = await launch({ args: [...flags, folder] })
  await expect(runbookHeading(launched.page, heading)).toBeVisible()
  await trust(launched.page)
  return launched
}

async function sessionName(page: Page): Promise<string> {
  const name = page.getByTestId("session-name")
  await expect(name).toHaveText(/^[a-z]+-[a-z]+$/)
  return name.innerText()
}

async function closeRunbook({ app, page }: Launched): Promise<void> {
  await clickMenuItem(app, ["File", "Close Runbook"])
  await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
}

async function openFromStartScreen(page: Page, name: string): Promise<void> {
  await page
    .getByRole("region", { name: "Recent sessions" })
    .getByRole("button", { name: new RegExp(`${name}$`) })
    .click()
  await expect(page.getByTestId("session-name")).toHaveText(name)
}

/** Writes again if the first write landed before the watch began. */
async function editScript(block: Locator, file: string, text: string): Promise<void> {
  const diff = block.getByTestId("script-change-diff")
  await expect(async () => {
    fs.writeFileSync(file, `#!/bin/bash\necho ${text}\n`)
    await expect(diff).toContainText(`+echo ${text}`, { timeout: 2_000 })
  }).toPass({ timeout: 15_000 })
}

test.describe("Watch mode", () => {
  test("a script edited after its session is opened from Recent sessions shows as changed, and so does one in a session switched to from it", async ({
    launch,
  }, testInfo) => {
    const other = runbookFolder(testInfo, scriptRunbook("Other runbook"), "other")
    const folder = runbookFolder(testInfo, scriptRunbook("Before edit"))
    const launched = await launchOn(launch, [], other, "Other runbook")
    const { app, page } = launched
    const otherName = await sessionName(page)
    await closeRunbook(launched)
    await dialogPicks(app, folder)
    await clickMenuItem(app, ["File", "Open Runbook…"])
    await expect(runbookHeading(page, "Before edit")).toBeVisible()
    const name = await sessionName(page)
    await closeRunbook(launched)

    await openFromStartScreen(page, name)
    const block = page.locator("#runbook-block-greet")
    await editScript(block, path.join(folder, "greet.sh"), "script-after")
    fs.writeFileSync(path.join(folder, "runbook.mdx"), scriptRunbook("Saved since")["runbook.mdx"]!)
    await expect(page.getByRole("region", { name: "Runbook changed" })).toBeVisible()

    await clickMenuItem(app, ["File", "Switch Session…"])
    await page
      .getByRole("dialog", { name: "Sessions" })
      .locator(".sessions-row-open", { hasText: otherName })
      .click()
    await expect(runbookHeading(page, "Other runbook")).toBeVisible()
    await expect(page.getByRole("region", { name: "Runbook changed" })).toHaveCount(0)
    await editScript(block, path.join(other, "greet.sh"), "other-after")
  })
})
