/**
 * How the app fits into the person's system, end to end: the old app's
 * electron/e2e/system.spec.ts (step 0), ported test by test as the
 * rebuilt app gets each part. The application menu is
 * packages/app-main/src/system/.
 *
 * Ported:
 *
 * - File > Open Runbook…, View > Reload and File > Close Runbook, as
 *   today's: one runbook in the window, and the welcome screen after. The
 *   welcome screen's Open Runbook runs the same action.
 * - Installing the `runbooks` command, from the welcome screen's button and
 *   the menu's item: a development build can't, and nothing is written.
 *   The welcome screen's button says why under it, as an alert, as
 *   today's, and main shows no dialog for it (`InstallCli`). The menu's
 *   item says it in main's error box, and the command palette's command,
 *   from View > Command Palette…, there too, as today's.
 * - File > Open from URL…, Switch Session… and Rename Session…, as
 *   today's: each opens what it names. New: Open from URL's dialog says
 *   under its field why main can't open a link it can't parse, which
 *   needs no network.
 * - Help > Report Issue, as today's.
 * - The updater: an unpackaged build never asks the release feed, as
 *   today's: it never reads electron-updater's autoUpdater, which main
 *   imports (system/updater.ts).
 * - A terminal launch's value reaches a script over the profile's, and a
 *   desktop launch's scripts get the login shell profile's variables and
 *   PATH, as today's (system/shellEnvironment.ts).
 * - New: a folder the profile puts on PATH after launch reaches the
 *   scripts that start after the window comes to the front again.
 * - A Prerequisites check reads PATH again from the login shell before it
 *   looks, as today's did when a tool was missing; new: before every
 *   check, and a read that fails leaves PATH as it was and says so in the
 *   block.
 * - New: a read of PATH that fails says so in the window too, in a notice,
 *   once for each failure, through a reload, until a read ends well.
 * - A runbook file or folder dropped onto the window opens in place of the
 *   one shown, as the welcome screen's Drag & drop card says: dropped as
 *   the OS drops a file, through Chromium's own drag events, and waits for
 *   the person's trust as any runbook opened does. New: a drop that doesn't
 *   open, or isn't a runbook by its name, keeps the runbook shown and says
 *   why in a box on the window, and of several files dropped the first
 *   opens, and a box says so.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import * as net from "node:net"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { readFromMain, runInMain } from "./main-process.ts"
import { clickMenuItem, expect, runbookHeading, test, trust } from "./fixtures.ts"

/** Where the docs say the command is installed on macOS and Linux. */
const UNIX_LAUNCHER_PATH = "/usr/local/bin/runbooks"
const INSTALL_CLI = "Install 'runbooks' command in PATH"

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
  await expect(runbookHeading(page, heading)).toBeVisible({ timeout: 60_000 })
}

const welcome = (page: Page) => page.getByRole("heading", { name: "Open a runbook" })

/**
 * Drops `files` onto the middle of the window as the OS does: Chromium's
 * drag events with the files in them (`Input.dispatchDragEvent`), not
 * events the page makes, whose files are on no disk.
 */
async function dropFile(page: Page, ...files: ReadonlyArray<string>): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  const { width, height } = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }))
  const at = { x: Math.round(width / 2), y: Math.round(height / 2) }
  const data = { items: [], files: [...files], dragOperationsMask: 1 }
  for (const type of ["dragEnter", "dragOver", "drop"] as const)
    await cdp.send("Input.dispatchDragEvent", { type, ...at, data })
  await cdp.detach()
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

/** The menu the docs put the command's items in: the app menu on macOS, Help elsewhere. */
async function cliMenu(app: ElectronApplication): Promise<string> {
  if (process.platform !== "darwin") return "Help"
  return readFromMain(app, ({ app: electronApp }) => electronApp.name, undefined)
}

interface ShownDialog {
  /** "error" for an error box, otherwise the message box's type. */
  readonly kind: string
  readonly text: string
}

/** Replaces main's native dialogs, which a test can't click, with a record of what they showed. */
async function recordDialogs(app: ElectronApplication): Promise<void> {
  await runInMain(
    app,
    ({ dialog }) => {
      const shown: ShownDialog[] = []
      Object.assign(globalThis, { shownDialogs: shown })
      dialog.showErrorBox = (title, content) =>
        void shown.push({ kind: "error", text: `${title}\n${content}` })
      dialog.showMessageBox = (async (
        ...args: [Electron.MessageBoxOptions] | [Electron.BaseWindow, Electron.MessageBoxOptions]
      ) => {
        const options = args.length === 1 ? args[0] : args[1]
        shown.push({
          kind: options.type ?? "none",
          text: [options.title, options.message, options.detail].join("\n"),
        })
        return { response: 0, checkboxChecked: false }
      }) as never
    },
    undefined,
  )
}

function shownDialogs(app: ElectronApplication): Promise<ShownDialog[]> {
  return readFromMain(
    app,
    () => [...(Reflect.get(globalThis, "shownDialogs") as ShownDialog[])],
    undefined,
  )
}

/** What is at the launcher path, read without following a link. Null when nothing is. */
function launcherSnapshot(): { ino: number; size: number; mtimeMs: number } | null {
  try {
    const { ino, size, mtimeMs } = fs.lstatSync(UNIX_LAUNCHER_PATH)
    return { ino, size, mtimeMs }
  } catch {
    return null
  }
}

test.describe("the runbooks command", () => {
  test("every way to install it explains that a development build can't, and nothing is written", async ({
    launch,
  }) => {
    const before = launcherSnapshot()
    const { app, page } = await launch()
    await recordDialogs(app)

    // The welcome screen's button says why under it, as an alert, as today's, and keeps offering the install.
    await expect(welcome(page)).toBeVisible({ timeout: 60_000 })
    const welcomeScreen = page.getByRole("region", { name: "Open a runbook" })
    const install = welcomeScreen.getByRole("button", { name: /Install command line tool/ })
    await expect(install).toBeEnabled()
    await install.click()
    await expect(welcomeScreen.getByRole("alert")).toContainText("development build")
    await expect(install).toBeEnabled()
    // Main answered once it was done, and showed no dialog of its own for it.
    expect(await shownDialogs(app)).toEqual([])

    // The menu's item and the command palette's command say it in main's error box.
    await clickMenuItem(app, [await cliMenu(app), INSTALL_CLI])
    await expect
      .poll(() => shownDialogs(app))
      .toEqual([{ kind: "error", text: expect.stringContaining("development build") }])

    await clickMenuItem(app, ["View", "Command Palette…"])
    const palette = page.getByRole("dialog", { name: "Command Palette" })
    await palette.getByRole("option", { name: INSTALL_CLI }).click()
    await expect.poll(async () => (await shownDialogs(app)).length).toBe(2)
    expect((await shownDialogs(app))[1]).toEqual({
      kind: "error",
      text: expect.stringContaining("development build"),
    })

    expect(launcherSnapshot()).toEqual(before)
  })
})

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

  test("the welcome screen's Open Runbook opens the chosen runbook, as File > Open Runbook… does", async ({
    launch,
  }, testInfo) => {
    const chosen = writeRunbook(
      testInfo,
      "chosen",
      "# Chosen runbook\n\nOpened from the welcome.\n",
    )
    const { app, page } = await launch()
    await expect(welcome(page)).toBeVisible({ timeout: 60_000 })
    await runInMain(
      app,
      ({ dialog }, dir) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as never
      },
      chosen,
    )
    await page.getByRole("button", { name: /^Open Runbook/ }).click()
    await expectRunbook(page, "Chosen runbook")
  })

  test("a runbook dropped onto the window opens in place of the one shown, a file onto the welcome screen and a folder onto a runbook", async ({
    launch,
  }, testInfo) => {
    const first = writeRunbook(testInfo, "first", "# First dropped\n\nDropped as a file.\n")
    const second = writeRunbook(testInfo, "second", "# Second dropped\n\nDropped as a folder.\n")
    const { page } = await launch()
    await expect(welcome(page)).toBeVisible({ timeout: 60_000 })
    await dropFile(page, path.join(first, "runbook.mdx"))
    await expectRunbook(page, "First dropped")
    await dropFile(page, second)
    await expectRunbook(page, "Second dropped")
    await expect(runbookHeading(page, "First dropped")).toHaveCount(0)
  })

  test("a dropped runbook waits for the person's trust, with Run off", async ({
    launch,
  }, testInfo) => {
    const dir = writeRunbook(
      testInfo,
      "untrusted",
      '# Dropped command\n\n<Command id="hello" command="echo hello" />\n',
    )
    const { page } = await launch()
    await expect(welcome(page)).toBeVisible({ timeout: 60_000 })
    await dropFile(page, dir)
    await expectRunbook(page, "Dropped command")
    await expect(page.getByRole("region", { name: "Trust this runbook" })).toBeVisible()
    const hello = page.locator("#runbook-block-hello")
    await expect(hello.getByText("Waiting for you to trust this runbook.")).toBeVisible()
    await expect(hello.getByRole("button", { name: "Run" })).toBeDisabled()
  })

  test("a drop that isn't a runbook, or doesn't open, keeps the one shown and says why in a box; of several files the first opens, and a box says so", async ({
    launch,
  }, testInfo) => {
    const shown = writeRunbook(testInfo, "shown", "# Shown runbook\n\nStays.\n")
    const notes = testInfo.outputPath("notes.txt")
    fs.writeFileSync(notes, "# Notes\n")
    const empty = testInfo.outputPath("empty")
    fs.mkdirSync(empty)
    const first = writeRunbook(testInfo, "first", "# First of two\n")
    const second = writeRunbook(testInfo, "second", "# Second of two\n")
    const { app, page } = await launch({ args: [shown] })
    await expectRunbook(page, "Shown runbook")
    await recordDialogs(app)

    await dropFile(page, notes)
    await expect
      .poll(() => shownDialogs(app))
      .toEqual([
        {
          kind: "error",
          text: `\nRunbooks could not open ${notes}\nIt isn't a runbook. Drop a .mdx or .md file, or a folder that holds runbook.mdx.`,
        },
      ])
    await dropFile(page, empty)
    await expect
      .poll(async () => (await shownDialogs(app)).at(-1))
      .toEqual({
        kind: "error",
        text: `\nRunbooks could not open ${empty}\nThe folder has no runbook.mdx.`,
      })
    await expectRunbook(page, "Shown runbook")

    await dropFile(page, path.join(first, "runbook.mdx"), path.join(second, "runbook.mdx"))
    await expectRunbook(page, "First of two")
    await expect
      .poll(async () => (await shownDialogs(app)).at(-1))
      .toEqual({
        kind: "info",
        text: `\n2 files dropped; opened the first\nRunbooks opens one runbook at a time. It opened ${path.join(first, "runbook.mdx")}.`,
      })
  })

  test("File > Open from URL…, Switch Session… and Rename Session… open what they name", async ({
    launch,
  }, testInfo) => {
    const dir = writeRunbook(testInfo, "menu", "# Menu runbook\n\nFor the File menu.\n")
    const { app, page } = await launch({ args: [dir] })
    await expectRunbook(page, "Menu runbook")

    await clickMenuItem(app, ["File", "Open from URL…"])
    const openUrl = page.getByRole("dialog", { name: "Open from URL" })
    await expect(openUrl.getByRole("textbox")).toBeVisible()
    // Main parses the link as a launch's source, before any clone: one it
    // can't parse is answered with no network, under the field.
    await openUrl.getByRole("textbox").fill("not a url")
    await page.keyboard.press("Enter")
    await expect(openUrl.getByRole("alert")).toContainText("unsupported URL format")
    await page.keyboard.press("Escape")
    await expect(openUrl).toBeHidden()
    await expectRunbook(page, "Menu runbook")

    await clickMenuItem(app, ["File", "Switch Session…"])
    const sessions = page.getByRole("dialog", { name: "Sessions" })
    // The open runbook's session, grouped under the runbook's path.
    await expect(
      sessions.getByRole("region", { name: path.join(dir, "runbook.mdx") }),
    ).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(sessions).toBeHidden()

    await clickMenuItem(app, ["File", "Rename Session…"])
    await expect(page.getByRole("textbox", { name: "Session name" })).toBeFocused()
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

  /** A home whose bash login profile exports the greeting and puts a tool on PATH. */
  function profileHome(testInfo: TestInfo): string {
    const home = testInfo.outputPath("home")
    const bin = path.join(home, "profile-bin")
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, "runbooks-e2e-profile-tool"), "#!/bin/sh\necho tool=ran\n", {
      mode: 0o755,
    })
    fs.writeFileSync(
      path.join(home, ".bash_profile"),
      `export ${PROFILE_GREETING}=from-profile\nexport PATH="$HOME/profile-bin:$PATH"\n`,
    )
    return home
  }

  test("a desktop launch gives scripts the variables and PATH of the user's login shell profile", async ({
    launch,
  }, testInfo) => {
    const observed = testInfo.outputPath("observed.txt")
    const runbookDir = writeRunbook(
      testInfo,
      "shell-env",
      `# Shell environment

<Command id="observe" title="Observe the environment" path="observe.sh" successMessage="Observed" />
`,
      { "observe.sh": OBSERVE_SCRIPT(observed) },
    )
    // No terminal's variables, as Finder, the Dock or a desktop entry starts it
    // (empty counts as unset), and none of the profile's own.
    const { page } = await launch({
      args: [runbookDir],
      env: {
        HOME: profileHome(testInfo),
        SHELL: "/bin/bash",
        TERM: "",
        TERM_PROGRAM: "",
        ITERM_SESSION_ID: "",
        [PROFILE_GREETING]: "",
      },
    })
    await expectRunbook(page, "Shell environment")
    await trust(page)
    const block = page.locator("#runbook-block-observe")
    await block.getByRole("button", { name: "Run", exact: true }).click()
    // By its status: its successMessage says "Observed" in the status line.
    await expect(block).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
    await expect(block).toHaveAttribute("data-outcome", "success")
    expect(fs.readFileSync(observed, "utf8").trimEnd().split("\n")).toEqual([
      "greeting=from-profile",
      "tool=ran",
    ])
  })

  test("a folder the profile puts on PATH after launch reaches the scripts started once the window comes to the front", async ({
    launch,
  }, testInfo) => {
    const before = testInfo.outputPath("before.txt")
    const after = testInfo.outputPath("after.txt")
    const home = testInfo.outputPath("home")
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(path.join(home, ".bash_profile"), "")
    const runbookDir = writeRunbook(
      testInfo,
      "later-tool",
      `# Later tool

<Command id="before" title="Before" path="before.sh" successMessage="Looked" />

<Command id="after" title="After" path="after.sh" successMessage="Looked" />
`,
      { "before.sh": OBSERVE_SCRIPT(before), "after.sh": OBSERVE_SCRIPT(after) },
    )
    // A terminal launch: its PATH is read again all the same.
    const { app, page, output } = await launch({
      args: [runbookDir],
      env: { HOME: home, SHELL: "/bin/bash", TERM: "xterm-256color", TERM_PROGRAM: "runbooks-e2e" },
    })
    await expectRunbook(page, "Later tool")
    await trust(page)
    const run = async (id: string) => {
      const block = page.locator(`#runbook-block-${id}`)
      await block.getByRole("button", { name: "Run", exact: true }).click()
      // By its status: its successMessage says "Looked" in the status line.
      await expect(block).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
      await expect(block).toHaveAttribute("data-outcome", "success")
    }
    await run("before")
    expect(fs.readFileSync(before, "utf8")).toContain("tool=not found")

    // A tool installed since, whose installer put its folder on PATH in the profile.
    const bin = path.join(home, "profile-bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "runbooks-e2e-profile-tool"), "#!/bin/sh\necho tool=ran\n", {
      mode: 0o755,
    })
    fs.writeFileSync(path.join(home, ".bash_profile"), 'export PATH="$HOME/profile-bin:$PATH"\n')
    await runInMain(
      app,
      ({ BrowserWindow }) => {
        const [win] = BrowserWindow.getAllWindows()
        if (!win) throw new Error("no window to bring to the front")
        win.emit("focus")
      },
      undefined,
    )
    // The folders a read adds, after the shell's name: the system profile's may come first.
    const added = () =>
      output()
        .split("\n")
        .filter((line) => line.startsWith("shell-env: Added to PATH from /bin/bash: "))
        .flatMap((line) => line.slice(line.lastIndexOf(": ") + 2).split(", "))
    await expect.poll(added).toContain(bin)
    await run("after")
    expect(fs.readFileSync(after, "utf8")).toContain("tool=ran")
  })

  test("a Prerequisites check reads PATH again first, so Check again finds a tool the profile puts on PATH after launch, and says when it couldn't read it", async ({
    launch,
  }, testInfo) => {
    const home = testInfo.outputPath("home")
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(path.join(home, ".bash_profile"), "")
    const runbookDir = writeRunbook(
      testInfo,
      "later-tool",
      `# Later tool

<Prerequisites id="tools" title="Tools this runbook needs">

\`\`\`yaml
tools:
  - runbooks-e2e-profile-tool
\`\`\`

</Prerequisites>
`,
    )
    // A terminal launch: its PATH is read again all the same.
    const { page } = await launch({
      args: [runbookDir],
      env: { HOME: home, SHELL: "/bin/bash", TERM: "xterm-256color", TERM_PROGRAM: "runbooks-e2e" },
    })
    await expectRunbook(page, "Later tool")
    await trust(page)
    const block = page.locator("#runbook-block-tools")
    const tool = block.locator('[data-testid="tool-runbooks-e2e-profile-tool"]')
    await block.getByRole("button", { name: "Check the tools", exact: true }).click()
    await expect(block).toHaveAttribute("data-status", "Failed", { timeout: 30_000 })
    await expect(tool).toHaveAttribute("data-status", "missing")

    // A tool installed since, whose installer put its folder on PATH in the
    // profile. The test brings the window to the front nowhere: the check reads.
    const bin = path.join(home, "profile-bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "runbooks-e2e-profile-tool"), "#!/bin/sh\necho tool=ran\n", {
      mode: 0o755,
    })
    fs.writeFileSync(path.join(home, ".bash_profile"), 'export PATH="$HOME/profile-bin:$PATH"\n')
    const again = block.getByRole("button", { name: "Check again", exact: true })
    await again.click()
    await expect(block).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
    await expect(block).toHaveAttribute("data-outcome", "success")
    await expect(tool).toHaveAttribute("data-status", "found")
    await expect(tool).toContainText(`Found at ${path.join(bin, "runbooks-e2e-profile-tool")}`)

    // A profile that ends the shell before it prints PATH: the check looks on
    // the PATH from before, which still has the tool, and the block says so
    // under its description and in its log.
    fs.writeFileSync(path.join(home, ".bash_profile"), "exit 3\n")
    const why =
      "Runbooks couldn't read PATH again from your login shell: /bin/bash printed no PATH."
    const notice = block.getByRole("region", { name: "The run used the PATH from before" })
    await again.click()
    await expect(notice.getByText(why, { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(block).toHaveAttribute("data-outcome", "success")
    await expect(tool).toHaveAttribute("data-status", "found")
    await block.getByRole("button", { name: "View Logs", exact: true }).click()
    await expect(block.getByLabel("Log output", { exact: true })).toContainText(
      `${why} The run used the PATH from before.`,
    )
  })

  test("a read of PATH that fails says so in a notice in the window, once for each failure, until a read ends well", async ({
    launch,
  }, testInfo) => {
    const home = testInfo.outputPath("home")
    fs.mkdirSync(home, { recursive: true })
    const profile = path.join(home, ".bash_profile")
    // A profile that ends the shell before it prints PATH.
    const broken = "exit 3\n"
    // One that prints more than a read takes, 1 MiB: it fails another way.
    const loud = "head -c 2000000 /dev/zero | tr '\\0' x\n"
    fs.writeFileSync(profile, broken)
    const runbookDir = writeRunbook(
      testInfo,
      "path-notice",
      `# PATH notice

<Prerequisites id="tools" title="Tools this runbook needs">

\`\`\`yaml
tools:
  - sh
\`\`\`

</Prerequisites>
`,
    )
    // A terminal launch: no capture at start, and each check reads PATH.
    const { app, page } = await launch({
      args: [runbookDir],
      env: { HOME: home, SHELL: "/bin/bash", TERM: "xterm-256color", TERM_PROGRAM: "runbooks-e2e" },
    })
    await expectRunbook(page, "PATH notice")
    await trust(page)
    const block = page.locator("#runbook-block-tools")
    const notice = page.getByRole("status", { name: "PATH wasn't read again" })
    const said = (why: string) =>
      block
        .getByRole("region", { name: "The run used the PATH from before" })
        .getByText(`Runbooks couldn't read PATH again from your login shell: /bin/bash ${why}`, {
          exact: true,
        })
    const noPath = "printed no PATH."
    const tooMuch = "printed more than 1048576 bytes, the most a read of PATH takes."

    // The check's read fails: the block says so, and so does the window.
    await block.getByRole("button", { name: "Check the tools", exact: true }).click()
    await expect(said(noPath)).toBeVisible({ timeout: 30_000 })
    await expect(notice).toBeVisible()
    await expect(notice).toContainText(
      "Runbooks couldn't read PATH again from your login shell: /bin/bash printed no PATH.",
    )
    await expect(notice).toContainText(
      "Runbooks keeps the PATH it had, so scripts and checks may not find a tool installed since.",
    )
    await expect(notice).toContainText("$SHELL -ilc env must finish")

    // A read that ends well: the notice goes.
    fs.writeFileSync(profile, "")
    const again = block.getByRole("button", { name: "Check again", exact: true })
    await again.click()
    await expect(said(noPath)).toHaveCount(0, { timeout: 30_000 })
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(notice).toHaveCount(0)

    // A new failure shows it again. Dismissed, it stays hidden while the
    // reads fail, another way too: main says so before the block's run
    // starts, so once the run has ended, the window has heard it.
    fs.writeFileSync(profile, broken)
    await again.click()
    await expect(said(noPath)).toBeVisible({ timeout: 30_000 })
    await expect(notice).toBeVisible()
    await notice.getByRole("button", { name: "Dismiss" }).click()
    await expect(notice).toHaveCount(0)
    fs.writeFileSync(profile, loud)
    await again.click()
    await expect(said(tooMuch)).toBeVisible({ timeout: 30_000 })
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(notice).toHaveCount(0)

    // Nor does a reload of the page bring it back while the failure lasts.
    const reloaded = page.waitForEvent("domcontentloaded")
    await clickMenuItem(app, ["View", "Reload"])
    await reloaded
    await expectRunbook(page, "PATH notice")
    fs.writeFileSync(profile, broken)
    await again.click()
    await expect(said(noPath)).toBeVisible({ timeout: 30_000 })
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(notice).toHaveCount(0)
  })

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
