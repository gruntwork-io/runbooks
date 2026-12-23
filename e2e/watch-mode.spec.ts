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
  test("reloads the runbook and runs the edited command after runbook.mdx changes", async ({
    launch,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, {
      "runbook.mdx": runbook("Before edit", "watch-before"),
    })
    const { page } = await launchOn(launch, ["--watch"], folder)
    await editRunbook(page, path.join(folder, "runbook.mdx"))

    const block = await runGreet(page)
    await expect(block.getByLabel("Log output", { exact: true })).toHaveText(printed("watch-after"))
    await expect(block.getByRole("region", { name: "Script changed" })).toHaveCount(0)
  })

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

  test("with no flags, a saved script shows as changed after its runbook's folder was moved away and back", async ({
    launch,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, scriptRunbook("Before edit"))
    const file = path.join(folder, "greet.sh")
    const { page } = await launchOn(launch, [], folder)
    const block = page.locator("#runbook-block-greet")
    await editScript(block, file, "script-after")

    await moveAwayAndBack(page, folder)
    await editScript(block, file, "script-moved")
  })

  test("with --watch, a saved runbook with errors says it reloads once fixed, with no button, and then does", async ({
    launch,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, {
      "runbook.mdx": runbook("Before edit", "watch-before"),
    })
    const { page } = await launchOn(launch, ["--watch"], folder)
    const file = path.join(folder, "runbook.mdx")
    const notice = page.getByRole("region", { name: "This runbook changed on disk" })

    // Edit again if the first edit landed before the watch began.
    await expect(async () => {
      fs.writeFileSync(file, runbook("Broken", "watch-broken").replace(" />", ""))
      await expect(notice).toBeVisible({ timeout: 2_000 })
    }).toPass({ timeout: 15_000 })
    await expect(notice.locator("p")).toHaveText(
      "This runbook changed on disk, but the new version has an error. You're still seeing the earlier version. It reloads once this is fixed:",
    )
    await expect(notice.getByRole("button", { name: "Reload" })).toHaveCount(0)

    fs.writeFileSync(file, runbook("After edit", "watch-after"))
    await expect(runbookHeading(page, "After edit")).toBeVisible()
    await expect(notice).toHaveCount(0)
  })

  test("with --watch, a save says nothing, and errors and then a missing file show above the page, wherever it is scrolled", async ({
    launch,
  }, testInfo) => {
    const long = (heading: string) =>
      `${runbook(heading, "watch")}\n${Array.from({ length: 80 }, (_, at) => `Line ${at + 1}.`).join("\n\n")}\n`
    const folder = runbookFolder(testInfo, { "runbook.mdx": long("Before edit") })
    const file = path.join(folder, "runbook.mdx")
    const { page } = await launchOn(launch, ["--watch"], folder)
    await page.waitForTimeout(WATCH_SETTLED_MS)
    const line = page.getByText("Line 60.", { exact: true })
    await line.scrollIntoViewIfNeeded()
    const lineAt = async () => (await line.boundingBox())?.y ?? Number.NaN
    const before = await lineAt()
    const notices = page.locator('[data-notice="file"]')

    fs.writeFileSync(file, long("After edit"))
    await expect(page.getByRole("heading", { name: "After edit" })).toBeAttached()
    await expect(notices).toHaveCount(0)

    fs.writeFileSync(file, long("Broken").replace(" />", ""))
    const held = page.getByRole("region", { name: "This runbook changed on disk" })
    await expect(held).toBeInViewport({ ratio: 1 })
    expect(Math.abs((await lineAt()) - before)).toBeLessThanOrEqual(1)

    fs.renameSync(folder, `${folder}-away`)
    const gone = page.getByRole("region", { name: "This runbook's file is gone" })
    await expect(gone).toBeInViewport({ ratio: 1, timeout: 5_000 })
    await expect(held).toHaveCount(0)
    expect(Math.abs((await lineAt()) - before)).toBeLessThanOrEqual(1)
  })

  for (const flags of [[], ["--watch", "--disable-live-file-reload"]]) {
    test(`a script edited on disk runs as loaded until it is reloaded from its block (flags: ${flags.join(" ") || "none"})`, async ({
      launch,
    }, testInfo) => {
      const folder = runbookFolder(testInfo, scriptRunbook("Before edit"))
      const { page } = await launchOn(launch, flags, folder)
      const block = page.locator("#runbook-block-greet")
      const notice = block.getByRole("region", { name: "Script changed" })

      // Edit again if the first edit landed before the watch began.
      await expect(async () => {
        fs.writeFileSync(path.join(folder, "greet.sh"), "#!/bin/bash\necho script-after\n")
        await expect(notice).toBeVisible({ timeout: 2_000 })
      }).toPass({ timeout: 15_000 })
      const diff = block.getByTestId("script-change-diff")
      await expect(diff).toContainText("-echo script-before")
      await expect(diff).toContainText("+echo script-after")

      await runGreet(page)
      await expect(block.getByLabel("Log output", { exact: true })).toHaveText(
        printed("script-before"),
      )

      await block.getByRole("button", { name: "Reload script" }).click()
      await expect(notice).toHaveCount(0)

      await runGreet(page)
      await expect(block.getByLabel("Log output", { exact: true })).toHaveText(
        printed("script-after"),
      )
    })
  }

  test("with no flags, a runbook saved on disk isn't reloaded: the page and its runs keep the runbook opened", async ({
    launch,
  }, testInfo) => {
    const blocks = `<Command id="script" path="script.sh" />\n`
    const folder = runbookFolder(testInfo, {
      "script.sh": "#!/bin/bash\necho script-before\n",
      "runbook.mdx": `${runbook("Before edit", "watch-before")}\n${blocks}`,
    })
    const { page } = await launchOn(launch, [], folder)
    const script = page.locator("#runbook-block-script")
    const scriptFile = path.join(folder, "script.sh")
    await editScript(script, scriptFile, "script-watched")

    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      `${runbook("After edit", "watch-after")}\n${blocks}`,
    )
    await editScript(script, scriptFile, "script-after")

    await expect(runbookHeading(page, "Before edit")).toBeVisible()
    await expect(page.getByRole("heading", { name: "After edit" })).toHaveCount(0)
    const block = await runGreet(page)
    await expect(block.getByLabel("Log output", { exact: true })).toHaveText(
      printed("watch-before"),
    )
  })

  test("saving runbook.mdx unchanged after a script edit shows and runs the edited script", async ({
    launch,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, scriptRunbook("Before edit"))
    const { page } = await launchOn(launch, ["--watch"], folder)
    const block = page.locator("#runbook-block-greet")
    const source = block.getByRole("region", { name: "Source of greet.sh" })
    await source.getByRole("button", { name: "View Source Code" }).click()
    const code = source.getByLabel("Source code")
    await expect(code).toHaveText("#!/bin/bash\necho script-before\n")
    await editScript(block, path.join(folder, "greet.sh"), "script-after")
    await expect(code).toHaveText("#!/bin/bash\necho script-before\n")

    const file = path.join(folder, "runbook.mdx")
    fs.writeFileSync(file, fs.readFileSync(file))
    await expect(block.getByRole("region", { name: "Script changed" })).toHaveCount(0)
    await expect(code).toHaveText("#!/bin/bash\necho script-after\n")
    await runGreet(page)
    await expect(block.getByLabel("Log output", { exact: true })).toHaveText(
      printed("script-after"),
    )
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

  test("--disable-live-file-reload reloads the runbook's inline commands too", async ({
    launch,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, {
      "runbook.mdx": runbook("Before edit", "watch-before"),
    })
    const { page } = await launchOn(launch, ["--watch", "--disable-live-file-reload"], folder)
    await editRunbook(page, path.join(folder, "runbook.mdx"))

    const block = await runGreet(page)
    await expect(block.getByLabel("Log output", { exact: true })).toHaveText(printed("watch-after"))
    await expect(block.getByRole("region", { name: "Script changed" })).toHaveCount(0)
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

  const fromStartScreen: ReadonlyArray<
    readonly [string, (launched: Launched, name: string) => Promise<void>]
  > = [
    [
      "File > Open Recent",
      async ({ app }, name) => {
        await expect(() =>
          clickMenuItem(app, ["File", "Open Recent", `runbook (${name})`]),
        ).toPass()
      },
    ],
    [
      "File > Switch Session…",
      async ({ app, page }, name) => {
        await clickMenuItem(app, ["File", "Switch Session…"])
        await page
          .getByRole("dialog", { name: "Sessions" })
          .locator(".sessions-row-open", { hasText: name })
          .click()
      },
    ],
  ]
  for (const [way, open] of fromStartScreen) {
    test(`a script edited after its session is opened from the start screen through ${way} shows as changed`, async ({
      launch,
    }, testInfo) => {
      const folder = runbookFolder(testInfo, scriptRunbook("Before edit"))
      const launched = await launchOn(launch, [], folder)
      const { page } = launched
      const name = await sessionName(page)
      await closeRunbook(launched)

      await open(launched, name)
      await expect(runbookHeading(page, "Before edit")).toBeVisible()
      await expect(page.getByTestId("session-name")).toHaveText(name)
      await editScript(
        page.locator("#runbook-block-greet"),
        path.join(folder, "greet.sh"),
        "script-after",
      )
    })
  }

  test("with --watch, a session opened from Recent sessions reloads the runbook after runbook.mdx changes", async ({
    launch,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, {
      "runbook.mdx": runbook("Before edit", "watch-before"),
    })
    const launched = await launchOn(launch, ["--watch"], folder)
    const { page } = launched
    const name = await sessionName(page)
    await closeRunbook(launched)

    await openFromStartScreen(page, name)
    await expect(runbookHeading(page, "Before edit")).toBeVisible()
    await editRunbook(page, path.join(folder, "runbook.mdx"))
  })

  test("with --watch, a runbook a second launch opens without the flag reloads after runbook.mdx changes", async ({
    launch,
    launchAgain,
  }, testInfo) => {
    const first = runbookFolder(testInfo, scriptRunbook("Other runbook"), "other")
    const folder = runbookFolder(testInfo, {
      "runbook.mdx": runbook("Before edit", "watch-before"),
    })
    const { page } = await launchOn(launch, ["--watch"], first, "Other runbook")
    await launchAgain([folder])
    await expect(runbookHeading(page, "Before edit")).toBeVisible()
    await editRunbook(page, path.join(folder, "runbook.mdx"))
  })

  test("a script edited after Start New Session on a session opened from Recent sessions shows as changed", async ({
    launch,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, scriptRunbook("Before edit"))
    const launched = await launchOn(launch, [], folder)
    const { app, page } = launched
    const name = await sessionName(page)
    await closeRunbook(launched)
    await openFromStartScreen(page, name)

    await clickMenuItem(app, ["File", "Start New Session"])
    await expect(page.getByTestId("session-name")).not.toHaveText(name)
    await expect(runbookHeading(page, "Before edit")).toBeVisible()
    await editScript(
      page.locator("#runbook-block-greet"),
      path.join(folder, "greet.sh"),
      "script-after",
    )
  })
})
