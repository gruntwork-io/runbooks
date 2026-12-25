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

function runbook(heading: string, message: string): string {
  return `# ${heading}\n\n<Command id="greet" command="echo ${message}" />\n`
}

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
  heading = "Before edit",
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
async function editRunbook(page: Page, file: string): Promise<void> {
  await expect(async () => {
    fs.writeFileSync(file, runbook("After edit", "watch-after"))
    await expect(runbookHeading(page, "After edit")).toBeVisible({
      timeout: 2_000,
    })
  }).toPass({ timeout: 15_000 })
}

async function runGreet(page: Page): Promise<Locator> {
  const block = page.locator("#runbook-block-greet")
  await block.getByRole("button", { name: "Run" }).click()
  await expect(block).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
  await expect(block).toHaveAttribute("data-outcome", "success")
  return block
}

const printed = (line: string) => new RegExp(`^${line}\\n$`)

/** Writes again if the first write landed before the watch began. */
async function editScript(block: Locator, file: string, text: string): Promise<void> {
  const diff = block.getByTestId("script-change-diff")
  await expect(async () => {
    fs.writeFileSync(file, `#!/bin/bash\necho ${text}\n`)
    await expect(diff).toContainText(`+echo ${text}`, { timeout: 2_000 })
  }).toPass({ timeout: 15_000 })
}

/** The watch has been ready for longer than it takes to read the files once more. */
const WATCH_SETTLED_MS = 1_500

async function moveAwayAndBack(page: Page, folder: string): Promise<void> {
  await page.waitForTimeout(WATCH_SETTLED_MS)
  fs.renameSync(folder, `${folder}-away`)
  await page.waitForTimeout(600)
  fs.renameSync(`${folder}-away`, folder)
}

test.describe("Watch mode", () => {
  test("with --watch, a save reloads the runbook after its folder was moved away and back", async ({
    launch,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, {
      "runbook.mdx": runbook("Before edit", "watch-before"),
    })
    const file = path.join(folder, "runbook.mdx")
    const { page } = await launchOn(launch, ["--watch"], folder)
    await editRunbook(page, file)

    await moveAwayAndBack(page, folder)
    await expect(async () => {
      fs.writeFileSync(file, runbook("Saved after the move", "watch-moved"))
      await expect(runbookHeading(page, "Saved after the move")).toBeVisible({ timeout: 2_000 })
    }).toPass({ timeout: 15_000 })
    await expect(page.getByRole("region", { name: "This runbook changed on disk" })).toHaveCount(0)

    const block = await runGreet(page)
    await expect(block.getByLabel("Log output", { exact: true })).toHaveText(printed("watch-moved"))
  })

  test("with --disable-live-file-reload, saving runbook.mdx unchanged keeps the script as the session read it", async ({
    launch,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, scriptRunbook("Before edit"))
    const { page } = await launchOn(launch, ["--watch", "--disable-live-file-reload"], folder)
    const block = page.locator("#runbook-block-greet")
    const scriptFile = path.join(folder, "greet.sh")
    await editScript(block, scriptFile, "script-after")

    const file = path.join(folder, "runbook.mdx")
    fs.writeFileSync(file, fs.readFileSync(file))
    await editScript(block, scriptFile, "script-later")

    await expect(block.getByTestId("script-change-diff")).toContainText("-echo script-before")
    await runGreet(page)
    await expect(block.getByLabel("Log output", { exact: true })).toHaveText(
      printed("script-before"),
    )
  })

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
