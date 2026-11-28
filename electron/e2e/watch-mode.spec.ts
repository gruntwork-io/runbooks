/**
 * E2E tests for watch mode (`--watch`) and for reloading a script file that
 * changed on disk.
 *
 * Launches the real app on a throwaway runbook, edits runbook.mdx on disk,
 * and checks that the app reloads it. Running a block after the reload shows
 * which executable registry the main process used: rebuilt from the edited
 * file by default, or frozen at open with --disable-live-file-reload.
 *
 * Without --watch, editing a block's script file leaves the registry as it
 * is until the user reloads the script from the block.
 *
 * Prerequisites: run `electron-vite build` first (expects ./dist/main/index.js).
 *
 * Run with:
 *   bunx playwright test --config electron/e2e/playwright.config.ts 'watch-mode\.spec'
 */
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "@playwright/test"
import * as path from "path"
import * as fs from "fs"
import * as os from "os"
import { fileURLToPath } from "url"
import { MOCK_KEYCHAIN } from "./launch.ts"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, "../..")
const MAIN_ENTRY = path.join(ROOT, "dist/main/index.js")

function runbook(heading: string, message: string): string {
  return `# ${heading}\n\n<Command id="greet" command="echo ${message}" />\n`
}

test.describe("Watch mode", () => {
  let tmpDir: string
  let runbookPath: string

  test.beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-watch-e2e-"))
    const runbookDir = path.join(tmpDir, "runbook")
    fs.mkdirSync(runbookDir)
    runbookPath = path.join(runbookDir, "runbook.mdx")
    fs.writeFileSync(runbookPath, runbook("Before edit", "watch-before"))
  })

  test.afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  /** Launch with `flags` on the runbook, trust it, and wait for it to render. */
  async function launch(flags: string[]): Promise<{ app: ElectronApplication; page: Page }> {
    const app = await electron.launch({
      // --user-data-dir isolates the single-instance lock and trust state.
      args: [
        MAIN_ENTRY,
        MOCK_KEYCHAIN,
        `--user-data-dir=${path.join(tmpDir, "user-data")}`,
        ...flags,
        path.dirname(runbookPath),
      ],
      env: {
        ...process.env,
        ELECTRON_NO_UPDATER: "1",
        RUNBOOKS_TELEMETRY_DISABLE: "1",
      },
    })
    const page = await app.firstWindow()
    await page.waitForLoadState("domcontentloaded")
    await expect(page.getByRole("heading", { name: "Before edit" })).toBeVisible({
      timeout: 60_000,
    })

    const trustButton = page.getByRole("button", { name: "I trust this Runbook" })
    if (await trustButton.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await trustButton.click()
      await expect(trustButton).not.toBeVisible({ timeout: 5_000 })
    }
    return { app, page }
  }

  /**
   * Edit runbook.mdx on disk and wait for the app to show the new version.
   * Write again if the first write landed before the watcher was ready.
   */
  async function editRunbook(page: Page): Promise<void> {
    await expect(async () => {
      fs.writeFileSync(runbookPath, runbook("After edit", "watch-after"))
      await expect(page.getByRole("heading", { name: "After edit" })).toBeVisible({
        timeout: 2_000,
      })
    }).toPass({ timeout: 15_000 })
  }

  async function runGreet(page: Page) {
    const block = page.locator('[data-testid="greet"]')
    await block.getByRole("button", { name: "Run", exact: true }).click()
    await expect(block.locator('[data-testid="icon-success"]')).toBeVisible({ timeout: 30_000 })
    return block
  }

  test("reloads the runbook and runs the edited command after runbook.mdx changes", async () => {
    const { app, page } = await launch(["--watch"])
    try {
      await editRunbook(page)

      const block = await runGreet(page)
      await expect(block.getByText("watch-after", { exact: true })).toBeVisible()
      await expect(block.getByText("Script changed")).toHaveCount(0)
    } finally {
      await app.close()
    }
  })

  test("saving runbook.mdx unchanged after a script edit shows and runs the edited script", async () => {
    // A path-based block: the runbook's own text never changes, so the MDX
    // isn't recompiled and the block stays mounted across the reload.
    const scriptPath = path.join(path.dirname(runbookPath), "greet.sh")
    const content = `# Before edit\n\n<Command id="greet" path="greet.sh" />\n`
    fs.writeFileSync(scriptPath, "#!/bin/bash\necho script-before\n")
    fs.writeFileSync(runbookPath, content)
    const { app, page } = await launch(["--watch"])
    try {
      const block = page.locator('[data-testid="greet"]')
      // The metadata row's "View Source Code" opens the collapsed source.
      await block.getByRole("button", { name: "View Source Code" }).first().click()
      await expect(block.getByText("script-before")).toBeVisible()

      fs.writeFileSync(scriptPath, "#!/bin/bash\necho script-after\n")
      // Save runbook.mdx with the same bytes; save again if the first save
      // landed before the watcher was ready.
      // The edit first shows in the block's "Script changed" notice; once the
      // reload has rebuilt the registry, the notice goes and the source shows it.
      await expect(async () => {
        fs.writeFileSync(runbookPath, content)
        await expect(block.getByText("script-after").first()).toBeVisible({ timeout: 2_000 })
        await expect(block.getByText("Script changed")).toHaveCount(0, { timeout: 2_000 })
      }).toPass({ timeout: 15_000 })

      await runGreet(page)
      // The run's log output, not the source view
      await expect(block.locator(".terminal-text", { hasText: /^script-after$/ })).toBeVisible()
    } finally {
      await app.close()
    }
  })

  for (const flags of [[], ["--watch", "--disable-live-file-reload"]]) {
    test(`a script edited on disk runs as loaded until it is reloaded from its block (flags: ${flags.join(" ") || "none"})`, async () => {
      const scriptPath = path.join(path.dirname(runbookPath), "greet.sh")
      fs.writeFileSync(scriptPath, "#!/bin/bash\necho script-before\n")
      fs.writeFileSync(runbookPath, `# Before edit\n\n<Command id="greet" path="greet.sh" />\n`)
      const { app, page } = await launch(flags)
      try {
        const block = page.locator('[data-testid="greet"]')
        const output = (line: RegExp) => block.locator(".terminal-text", { hasText: line })

        // Edit again if the first edit landed before the script watcher was ready.
        await expect(async () => {
          fs.writeFileSync(scriptPath, "#!/bin/bash\necho script-after\n")
          await expect(block.getByText("Script changed")).toBeVisible({ timeout: 2_000 })
        }).toPass({ timeout: 15_000 })
        const diff = block.getByTestId("script-change-diff")
        await expect(diff).toContainText("-echo script-before")
        await expect(diff).toContainText("+echo script-after")

        await runGreet(page)
        await expect(output(/^script-before$/)).toBeVisible()

        await block.getByRole("button", { name: "Reload script" }).click()
        await expect(block.getByText("Script changed")).toHaveCount(0)

        await block.getByRole("button", { name: "Run", exact: true }).click()
        await expect(output(/^script-after$/)).toBeVisible({ timeout: 30_000 })
      } finally {
        await app.close()
      }
    })
  }

  test("--disable-live-file-reload reloads the view but keeps running the command approved at open", async () => {
    const { app, page } = await launch(["--watch", "--disable-live-file-reload"])
    try {
      await editRunbook(page)

      const block = await runGreet(page)
      await expect(block.getByText("watch-before", { exact: true })).toBeVisible()
      await expect(block.getByText("Script changed")).toBeVisible()
    } finally {
      await app.close()
    }
  })
})
