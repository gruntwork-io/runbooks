/**
 * How the app fits into the person's system, end to end: the old app's
 * electron/e2e/system.spec.ts (step 0), ported test by test as the
 * rebuilt app gets each part. The application menu is
 * packages/app-main/src/system/.
 *
 * Ported:
 *
 * - File > Open Runbook…, View > Reload and File > Close Runbook, as
 *   today's: one runbook in the window, and the welcome screen after.
 * - Help > Report Issue, as today's.
 * - The updater: an unpackaged build never asks the release feed, as
 *   today's. The rebuilt app has no updater yet.
 * - A terminal launch's value reaches a script over the profile's, as
 *   today's. The rebuilt app does not read the login shell yet.
 *
 * Not ported yet, each for the part it waits on:
 *
 * - Installing the `runbooks` command: the CLI install part, the welcome
 *   screen's button, and the command palette.
 * - File > Open from URL…, Switch Session… and Rename Session…: the
 *   sessions package's actions, which their window commands run.
 * - A desktop launch's scripts get the login shell profile's variables and
 *   PATH: the shell environment part.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import * as net from "node:net"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { readFromMain, runInMain } from "../electron/e2e/main-process.ts"
import { expect, test, trust } from "./fixtures.ts"

const ISSUES_URL = "https://github.com/gruntwork-io/runbooks/issues"
const DOCS_URL = "https://runbooks.gruntwork.io/"
/** What electron-updater's GitHub provider fetches first. */
const RELEASE_FEED_URL = "https://github.com/gruntwork-io/runbooks/releases.atom"
/**
 * How long to watch for an update check: today's packaged build makes its
 * first one 10 seconds after the window opens.
 */
const UPDATE_CHECK_WINDOW_MS = 15_000

const PROFILE_GREETING = "E2E_PROFILE_GREETING"

/** Writes a runbook with `content` as its runbook.mdx, plus `files`, in the test's folder, and gives its folder. */
function writeRunbook(
  testInfo: TestInfo,
  name: string,
  content: string,
  files: Record<string, string> = {},
): string {
  const dir = testInfo.outputPath(name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "runbook.mdx"), content)
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text)
  return dir
}

async function expectRunbook(page: Page, heading: string): Promise<void> {
  await expect(page.getByRole("heading", { name: heading })).toBeVisible({ timeout: 60_000 })
}

const welcome = (page: Page) => page.getByRole("heading", { name: "Open a runbook" })

/**
 * Clicks the native menu item at `labels`, a top-level menu and then an
 * item in it, as a click in the menu bar does: with the app's window
 * focused.
 */
function clickMenuItem(app: ElectronApplication, labels: readonly string[]): Promise<void> {
  return runInMain(
    app,
    ({ BrowserWindow, Menu }, itemPath) => {
      let items = Menu.getApplicationMenu()?.items ?? []
      let item: Electron.MenuItem | undefined
      for (const label of itemPath) {
        item = items.find((candidate) => candidate.label === label)
        if (!item) throw new Error(`no menu item ${itemPath.join(" > ")}`)
        items = item.submenu?.items ?? []
      }
      const [win] = BrowserWindow.getAllWindows()
      if (!item || !win) throw new Error(`no window to click ${itemPath.join(" > ")} in`)
      item.click(undefined, win, win.webContents)
    },
    labels,
  )
}

/** Has main record each URL it opens outside the app, and returns a reader of them. */
async function recordOpened(app: ElectronApplication): Promise<() => Promise<string[]>> {
  await runInMain(
    app,
    ({ shell }) => {
      const opened: string[] = []
      Object.assign(globalThis, { opened })
      shell.openExternal = async (url) => void opened.push(url)
    },
    undefined,
  )
  return () =>
    readFromMain(app, () => [...(Reflect.get(globalThis, "opened") as string[])], undefined)
}

test.describe("the application menu", () => {
  test("File > Open Runbook… opens the chosen runbook, View > Reload keeps it, and File > Close Runbook closes it", async ({
    launch,
  }, testInfo) => {
    const first = writeRunbook(testInfo, "first", "# First runbook\n\nOpened at launch.\n")
    const second = writeRunbook(testInfo, "second", "# Second runbook\n\nOpened from the menu.\n")
    const { app, page } = await launch({ args: [first] })
    await expectRunbook(page, "First runbook")

    // The native file dialog can't be driven: make it pick the second runbook.
    await runInMain(
      app,
      ({ dialog }, dir) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as never
      },
      second,
    )
    await clickMenuItem(app, ["File", "Open Runbook…"])
    await expectRunbook(page, "Second runbook")

    const reloaded = page.waitForEvent("domcontentloaded")
    await clickMenuItem(app, ["View", "Reload"])
    await reloaded
    await expectRunbook(page, "Second runbook")
    await expect(page.getByRole("heading", { name: "First runbook" })).toHaveCount(0)

    await clickMenuItem(app, ["File", "Close Runbook"])
    await expect(welcome(page)).toBeVisible()
    await expect(page.getByRole("heading", { name: "Second runbook" })).toHaveCount(0)
  })

  test("Help > Report Issue opens the issue tracker in the browser", async ({ launch }) => {
    const { app, page } = await launch()
    await expect(welcome(page)).toBeVisible({ timeout: 60_000 })
    const opened = await recordOpened(app)

    await clickMenuItem(app, ["Help", "Report Issue"])
    await expect.poll(opened).toEqual([ISSUES_URL])
  })

  test("Help > Learn More opens the docs in the browser", async ({ launch }) => {
    const { app, page } = await launch()
    await expect(welcome(page)).toBeVisible({ timeout: 60_000 })
    const opened = await recordOpened(app)

    await clickMenuItem(app, ["Help", "Learn More"])
    await expect.poll(opened).toEqual([DOCS_URL])
  })
})

test.describe("the updater", () => {
  test("an unpackaged build never asks the release feed for an update", async ({ launch }) => {
    // Every session's connections to GitHub, including the session an
    // updater makes its requests in, go to this server, which counts and
    // closes them. --proxy-server would only cover the default session.
    let connections = 0
    const github = net.createServer((socket) => {
      connections++
      socket.destroy()
    })
    await new Promise<void>((resolve) => {
      github.listen(0, "127.0.0.1", resolve)
    })
    try {
      const address = github.address()
      if (address === null || typeof address === "string") throw new Error("server has no port")
      const target = `127.0.0.1:${address.port}`
      const rules = ["github.com", "*.github.com", "*.githubusercontent.com"]
        .map((host) => `MAP ${host} ${target}`)
        .join(", ")
      const { app, page } = await launch({ args: [`--host-resolver-rules=${rules}`] })

      // A request from a session of its own reaches the server.
      await runInMain(
        app,
        async ({ session }, url) => {
          await session
            .fromPartition("system-spec-control", { cache: false })
            .fetch(url)
            .catch(() => undefined)
        },
        RELEASE_FEED_URL,
      )
      await expect.poll(() => connections).toBeGreaterThan(0)
      const afterControl = connections

      await page.waitForTimeout(UPDATE_CHECK_WINDOW_MS)
      expect(connections).toBe(afterControl)
    } finally {
      await new Promise<void>((resolve) => {
        github.close(() => resolve())
      })
    }
  })
})

test.describe("the environment scripts start from", () => {
  const OBSERVE_SCRIPT = (observed: string) => `#!/bin/bash
set -euo pipefail
{
  echo "greeting=\${${PROFILE_GREETING}-unset}"
  if command -v runbooks-e2e-profile-tool >/dev/null; then
    runbooks-e2e-profile-tool
  else
    echo "tool=not found"
  fi
} > '${observed}'
`

  test("a terminal launch gives scripts the value it was started with, over the profile's", async ({
    launch,
  }, testInfo) => {
    const observed = testInfo.outputPath("observed.txt")
    const home = testInfo.outputPath("home")
    const runbookDir = writeRunbook(
      testInfo,
      "shell-env",
      `# Shell environment

<Command id="observe" title="Observe the environment" path="observe.sh" successMessage="Observed" />
`,
      { "observe.sh": OBSERVE_SCRIPT(observed) },
    )
    // The login shell's profile exports a variable and puts a tool on PATH.
    const bin = path.join(home, "profile-bin")
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, "runbooks-e2e-profile-tool"), "#!/bin/sh\necho tool=ran\n", {
      mode: 0o755,
    })
    fs.writeFileSync(
      path.join(home, ".bash_profile"),
      `export ${PROFILE_GREETING}=from-profile\nexport PATH="$HOME/profile-bin:$PATH"\n`,
    )

    // SHELL names the shell whose profile sets the variable too: if the app
    // reads the login shell on a terminal launch, the launch's value must still win.
    const { page } = await launch({
      args: [runbookDir],
      env: {
        HOME: home,
        TERM: "xterm-256color",
        TERM_PROGRAM: "runbooks-e2e",
        SHELL: "/bin/bash",
        [PROFILE_GREETING]: "from-launch",
      },
    })
    await expectRunbook(page, "Shell environment")
    await trust(page)
    const block = page.locator("#runbook-block-observe")
    await block.getByRole("button", { name: "Run", exact: true }).click()
    // By its status, not its words: its successMessage says "Observed" in the
    // status line (`DocumentBlock.messages`).
    await expect(block).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
    await expect(block).toHaveAttribute("data-outcome", "success")
    expect(fs.readFileSync(observed, "utf8").trimEnd().split("\n")[0]).toBe("greeting=from-launch")
  })
})
