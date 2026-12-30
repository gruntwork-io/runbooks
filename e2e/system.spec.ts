import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { readFromMain, runInMain } from "./main-process.ts"
import { clickMenuItem, expect, runbookHeading, test, trust, dialogPicks } from "./fixtures.ts"

const UNIX_LAUNCHER_PATH = "/usr/local/bin/runbooks"
const INSTALL_CLI = "Install 'runbooks' Command in PATH"

const PROFILE_GREETING = "E2E_PROFILE_GREETING"

const LOUD_PROFILE_BYTES = 2_000_000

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

/** Uses Chromium's `Input.dispatchDragEvent`, not page-made events, whose files are on no disk. */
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

async function cliMenu(app: ElectronApplication): Promise<string> {
  if (process.platform !== "darwin") return "Help"
  return readFromMain(app, ({ app: electronApp }) => electronApp.name, undefined)
}

interface ShownDialog {
  readonly kind: string
  readonly text: string
}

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

    await expect(welcome(page)).toBeVisible({ timeout: 60_000 })
    const welcomeScreen = page.getByRole("region", { name: "Open a runbook" })
    const install = welcomeScreen.getByRole("button", { name: /Install the runbooks command/ })
    await expect(install).toBeEnabled()
    await install.click()
    await expect(welcomeScreen.getByRole("alert")).toContainText("development build")
    await expect(install).toBeEnabled()
    expect(await shownDialogs(app)).toEqual([])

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
    await dialogPicks(app, chosen)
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
    await expect(hello.getByText("Nothing runs until you trust this runbook.")).toBeVisible()
    await expect(hello.getByRole("button", { name: "Run" })).toBeDisabled()
  })

  test("a drop that isn't a runbook, or doesn't open, keeps the one shown and says why in a dialog; of several files the first opens, and a dialog says so", async ({
    launch,
  }, testInfo) => {
    const shown = writeRunbook(testInfo, "shown", "# Shown runbook\n\nStays.\n")
    const notes = testInfo.outputPath("notes.txt")
    fs.writeFileSync(notes, "# Notes\n")
    const empty = testInfo.outputPath("empty")
    fs.mkdirSync(empty)
    const first = writeRunbook(testInfo, "first", "# First of two\n")
    const second = writeRunbook(testInfo, "second", "# Second of two\n")
    const { page } = await launch({ args: [shown] })
    await expectRunbook(page, "Shown runbook")

    const closed = async (name: string, text: string) => {
      const dialog = page.getByRole("dialog", { name })
      await expect(dialog).toContainText(text)
      await dialog.getByRole("button", { name: "Close" }).click()
      await expect(page.getByRole("dialog")).toHaveCount(0)
    }
    await dropFile(page, notes)
    await closed("Can't open notes.txt", "This isn't a runbook.")
    await dropFile(page, empty)
    await closed("Can't open empty", "This folder has no runbook.mdx.")
    await expectRunbook(page, "Shown runbook")

    await dropFile(page, path.join(first, "runbook.mdx"), path.join(second, "runbook.mdx"))
    await expectRunbook(page, "First of two")
    await closed(
      "Opened the first of 2 files",
      `Runbooks opens one runbook at a time. It opened ${path.join(first, "runbook.mdx")}.`,
    )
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
    // No terminal's variables, as Finder, the Dock or a desktop entry starts it; empty counts as unset.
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
    await expect(block).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
    await expect(block).toHaveAttribute("data-outcome", "success")
    expect(fs.readFileSync(observed, "utf8").trimEnd().split("\n")).toEqual([
      "greeting=from-profile",
      "tool=ran",
    ])
  })

  test("after a desktop start, Check again finds the new version the login shell gives while the old one is still installed, and a Command after it runs that file", async ({
    launch,
  }, testInfo) => {
    const tool = "runbooks-e2e-versioned-tool"
    const home = testInfo.outputPath("home")
    fs.mkdirSync(home, { recursive: true })
    const install = (version: string) => {
      const folder = testInfo.outputPath(`tool-${version}`)
      fs.mkdirSync(folder)
      const script = `#!/bin/sh\necho '${tool} version ${version}'\n`
      fs.writeFileSync(path.join(folder, tool), script, { mode: 0o755 })
      return folder
    }
    const old = install("1.0.0")
    const next = install("2.0.0")
    const given = testInfo.outputPath("login-shell-folder")
    /** By a rename: a focus of the window reads the login shell too. */
    const loginShellGives = (folder: string) => {
      fs.writeFileSync(`${given}.next`, folder)
      fs.renameSync(`${given}.next`, given)
    }
    loginShellGives(old)
    const shell = testInfo.outputPath("login-shell")
    fs.writeFileSync(
      shell,
      `#!/bin/sh\nPATH="$(cat '${given}'):/usr/bin:/bin"\nexport PATH\neval "$2"\n`,
      { mode: 0o755 },
    )
    const observed = testInfo.outputPath("observed.txt")
    const runbookDir = writeRunbook(
      testInfo,
      "changed-version",
      `# Changed version

<Prerequisites id="tools" title="Tools this runbook needs">

\`\`\`yaml
tools:
  - name: ${tool}
    version: ">= 2"
\`\`\`

</Prerequisites>

<Command id="which" title="Which tool" path="which.sh" dependsOn="tools" />
`,
      { "which.sh": `#!/bin/sh\n{ command -v ${tool}; ${tool} --version; } > '${observed}'\n` },
    )
    const { page } = await launch({
      args: [runbookDir],
      env: {
        HOME: home,
        SHELL: shell,
        PATH: `${old}:/usr/bin:/bin`,
        TERM: "",
        TERM_PROGRAM: "",
        ITERM_SESSION_ID: "",
      },
    })
    await expectRunbook(page, "Changed version")
    await trust(page)
    const block = page.locator("#runbook-block-tools")
    const found = block.getByTestId(`tool-${tool}`)
    await block.getByRole("button", { name: "Check the tools", exact: true }).click()
    await expect(found).toHaveAttribute("data-status", "wrongVersion", { timeout: 30_000 })
    await expect(found).toContainText("Wrong version: you have 1.0.0, and this runbook needs >= 2.")
    await expect(found.getByText(path.join(old, tool), { exact: true })).toBeVisible()

    loginShellGives(next)
    await block.getByRole("button", { name: "Check again", exact: true }).click()
    await expect(found).toHaveAttribute("data-status", "found", { timeout: 30_000 })
    await expect(found.getByText("OK: 2.0.0", { exact: true })).toBeVisible()
    await expect(found.getByText(path.join(next, tool), { exact: true })).toBeVisible()
    await expect(block).toHaveAttribute("data-status", "Done")

    const which = page.locator("#runbook-block-which")
    await which.getByRole("button", { name: "Run", exact: true }).click()
    await expect(which).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
    await expect(which).toHaveAttribute("data-outcome", "success")
    expect(fs.readFileSync(observed, "utf8").trimEnd().split("\n")).toEqual([
      path.join(next, tool),
      `${tool} version 2.0.0`,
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
    const { app, page, output } = await launch({
      args: [runbookDir],
      env: { HOME: home, SHELL: "/bin/bash", TERM: "xterm-256color", TERM_PROGRAM: "runbooks-e2e" },
    })
    await expectRunbook(page, "Later tool")
    await trust(page)
    const run = async (id: string) => {
      const block = page.locator(`#runbook-block-${id}`)
      await block.getByRole("button", { name: "Run", exact: true }).click()
      await expect(block).toHaveAttribute("data-status", "Done", { timeout: 30_000 })
      await expect(block).toHaveAttribute("data-outcome", "success")
    }
    await run("before")
    expect(fs.readFileSync(before, "utf8")).toContain("tool=not found")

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
    const readFolders = () =>
      output()
        .split("\n")
        .filter((line) => line.startsWith("shell-env: PATH changed by a read from /bin/bash: "))
        .flatMap((line) => line.slice(line.lastIndexOf(": ") + 2).split(path.delimiter))
    await expect.poll(readFolders).toContain(bin)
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
    await expect(tool).toContainText("Found, not run")
    await expect(tool).toContainText(path.join(bin, "runbooks-e2e-profile-tool"))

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
    /** By a rename: a focus of the window reads the profile too, and an emptied one reads well. */
    const writeProfile = (text: string) => {
      fs.writeFileSync(`${profile}.next`, text)
      fs.renameSync(`${profile}.next`, profile)
    }
    const broken = "exit 3\n"
    const loud = `head -c ${LOUD_PROFILE_BYTES} /dev/zero | tr '\\0' x\n`
    writeProfile(broken)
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
    const { app, page } = await launch({
      args: [runbookDir],
      env: { HOME: home, SHELL: "/bin/bash", TERM: "xterm-256color", TERM_PROGRAM: "runbooks-e2e" },
    })
    await expectRunbook(page, "PATH notice")
    await trust(page)
    const block = page.locator("#runbook-block-tools")
    const notice = page.getByRole("status", { name: "Newly installed tools may not be found" })
    const said = (why: string) =>
      block
        .getByRole("region", { name: "The run used the PATH from before" })
        .getByText(`Runbooks couldn't read PATH again from your login shell: /bin/bash ${why}`, {
          exact: true,
        })
    const noPath = "printed no PATH."
    const tooMuch = "printed more than 1048576 bytes, the most a read of PATH takes."

    await block.getByRole("button", { name: "Check the tools", exact: true }).click()
    await expect(said(noPath)).toBeVisible({ timeout: 30_000 })
    await expect(notice).toBeVisible()
    await expect(notice).toContainText(
      "Runbooks couldn't read PATH again from your login shell: /bin/bash printed no PATH.",
    )
    await expect(notice).toContainText(
      "Until this works, scripts and checks use the PATH from before.",
    )
    await expect(notice).toContainText("run $SHELL -ilc env in a terminal")

    writeProfile("")
    const again = block.getByRole("button", { name: "Check again", exact: true })
    await again.click()
    await expect(said(noPath)).toHaveCount(0, { timeout: 30_000 })
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(notice).toHaveCount(0)

    writeProfile(broken)
    await again.click()
    await expect(said(noPath)).toBeVisible({ timeout: 30_000 })
    await expect(notice).toBeVisible()
    await notice.getByRole("button", { name: "Dismiss" }).click()
    await expect(notice).toHaveCount(0)
    writeProfile(loud)
    await again.click()
    await expect(said(tooMuch)).toBeVisible({ timeout: 30_000 })
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(notice).toHaveCount(0)

    const reloaded = page.waitForEvent("domcontentloaded")
    await clickMenuItem(app, ["View", "Reload"])
    await reloaded
    await expectRunbook(page, "PATH notice")
    writeProfile(broken)
    await again.click()
    await expect(said(noPath)).toBeVisible({ timeout: 30_000 })
    await expect(block).toHaveAttribute("data-status", "Done")
    await expect(notice).toHaveCount(0)
  })
})
