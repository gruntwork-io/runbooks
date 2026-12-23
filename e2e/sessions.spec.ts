import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import type { Locator, Page } from "@playwright/test"
import { readFromMain, runInMain } from "./main-process.ts"
import {
  clickMenuItem,
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  test,
  trust,
  INSECURE_SESSION_KEY,
  dialogPicks,
  sizeWindow,
  openFileEvent,
  chooseInSessionMenu,
  zoomTo200,
  copiedBy,
  standInForClipboard,
  offItsPlace,
} from "./fixtures.ts"
import { sizeForNextStart } from "./window-state.ts"

const RUNBOOK = `# Session runbook

<Command id="save" path="save.sh" />

<Command id="show" path="show.sh" />

<Command id="wait" path="wait.sh" />
`

const WAIT_SCRIPT = `#!/bin/bash
echo waiting
sleep 60
`

const SAVE_SCRIPT = `#!/bin/bash
mkdir -p work
echo from-first-run > work/saved
cd work
`

const SHOW_SCRIPT = `#!/bin/bash
echo "saved=$(cat work/saved 2>/dev/null || echo unset)"
echo "pwd=$PWD"
`

const HISTORY_RUNBOOK = `# History runbook

<Inputs id="config">
\`\`\`yaml
variables:
  - name: Greeting
    type: string
    description: What the script says
    default: hello
\`\`\`
</Inputs>

<Command id="greet" path="greet.sh" inputsId="config" outputs={["greeting"]} env={{ GREETING: "{{ .inputs.Greeting }}" }} />

<Command id="reply" path="reply.sh" env={{ GREETING: "{{ .outputs.greet.greeting }}" }} />
`

const GREET_SCRIPT = `#!/bin/bash
echo "$GREETING from greet"
echo "greeting=$GREETING" >> "$RUNBOOK_OUTPUT"
`

const REPLY_SCRIPT = `#!/bin/bash
echo "reply to $GREETING"
`

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

test.describe("Saved sessions", () => {
  let tmpDir: string
  let runbookDir: string
  let userDataDir: string
  let sessionDirs: string
  let trashDir: string

  test.beforeEach(({}, testInfo) => {
    // realpath: the output folder may be under a symlink, and a script's $PWD is not.
    const made = testInfo.outputPath("sessions")
    fs.mkdirSync(made, { recursive: true })
    tmpDir = fs.realpathSync(made)
    runbookDir = path.join(tmpDir, "runbook")
    // A space, as macOS's "Application Support" has.
    userDataDir = path.join(tmpDir, "user data")
    sessionDirs = path.join(userDataDir, "v1", "sessions", "dirs")
    trashDir = path.join(tmpDir, "trash")
    fs.mkdirSync(runbookDir)
    fs.mkdirSync(trashDir)
    fs.writeFileSync(path.join(runbookDir, "runbook.mdx"), RUNBOOK)
    fs.writeFileSync(path.join(runbookDir, "save.sh"), SAVE_SCRIPT)
    fs.writeFileSync(path.join(runbookDir, "show.sh"), SHOW_SCRIPT)
    fs.writeFileSync(path.join(runbookDir, "wait.sh"), WAIT_SCRIPT)
  })

  test.afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function terminalDir(name: string): string {
    const dir = path.join(tmpDir, name)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  function launcher(launch: (options: LaunchOptions) => Promise<Launched>) {
    return (cwd: string, args: string[] = [], env: Record<string, string> = {}) =>
      launch({
        defaultUserData: {
          env: { RUNBOOKS_TEST_TRASH_DIR: trashDir, ...INSECURE_SESSION_KEY, ...env },
        },
        args: [`--user-data-dir=${userDataDir}`, ...args],
        cwd,
      })
  }

  async function expectRunbook(page: Page, heading = "Session runbook"): Promise<void> {
    await expect(runbookHeading(page, heading)).toBeVisible({ timeout: 60_000 })
    await expect(page.locator("[data-status]").first()).toBeAttached()
    const prompt = page.getByRole("region", { name: "Trust this runbook" })
    if (await prompt.isVisible()) {
      await prompt.getByRole("button", { name: "I trust this runbook" }).click()
      await expect(prompt).toHaveCount(0)
    }
  }

  async function run(page: Page, id: string): Promise<Locator> {
    const block = blockOf(page, id)
    await block.getByRole("button", { name: "Run", exact: true }).click()
    await expect(block.locator(".block-status")).toHaveText("Done", { timeout: 30_000 })
    return block
  }

  /** The log is read apart from the block's status, so a block can show Done before its last lines. */
  async function pwdIn(log: Locator): Promise<string> {
    await expect(log).toHaveText(/^pwd=.+$/m)
    const pwd = /^pwd=(.*)$/m.exec(await log.innerText())?.[1]
    if (pwd === undefined) throw new Error("The log has no pwd= line.")
    return pwd
  }

  async function showSession(page: Page, saved: string): Promise<string> {
    const block = await run(page, "show")
    const log = block.getByLabel("Log output", { exact: true })
    await expect(log).toHaveText(new RegExp(`^saved=${saved}$`, "m"))
    return pwdIn(log)
  }

  async function sessionName(page: Page): Promise<string> {
    const name = page.getByTestId("session-name")
    await expect(name).toHaveText(/^[a-z]+-[a-z]+$/)
    return name.innerText()
  }

  async function openSessions(page: Page) {
    await page.getByRole("button", { name: "Menu" }).click()
    await page.getByRole("menuitem", { name: "Switch Session…" }).click()
    const dialog = page.getByRole("dialog", { name: "Sessions" })
    await expect(dialog).toBeVisible()
    return dialog
  }

  function sessionButton(dialog: Locator, name: string) {
    return dialog.locator(".sessions-row-open", { hasText: name })
  }

  async function resetFromMenu(launched: Launched) {
    await runInMain(
      launched.app,
      ({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById("reset-session")
        if (!item) throw new Error("no Start New Session menu item")
        item.click()
      },
      undefined,
    )
  }

  test("runs scripts in a directory of the session's own, and resumes it on the next launch", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const first = await launchApp(terminalDir("project"), [runbookDir])
    let sessionDir: string
    let name: string
    try {
      await expectRunbook(first.page)
      name = await sessionName(first.page)
      await expect(first.page).toHaveTitle(`runbook (${name}) - Gruntwork Runbooks`)
      await expect(first.page.getByText(/^Resumed session/)).toHaveCount(0)
      sessionDir = await showSession(first.page, "unset")
      expect(path.dirname(sessionDir)).toBe(sessionDirs)
      await standInForClipboard(first.page)
      await chooseInSessionMenu(first.page, "Copy Session Folder Path")
      await expect(first.page.getByRole("group").getByText("Copied")).toBeVisible()
      // The scratch userData folder has a space in its name, so the shell's form is quoted.
      const quote = process.platform === "win32" ? '"' : "'"
      expect(await copiedBy(first.page)).toBe(`${quote}${sessionDir}${quote}`)
      expect(path.basename(sessionDir)).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
      await run(first.page, "save")
    } finally {
      await first.app.close()
    }

    const second = await launchApp(terminalDir("project"), [runbookDir])
    try {
      await expectRunbook(second.page)
      expect(await sessionName(second.page)).toBe(name)
      const resumedAs = second.page.locator(".session-notice-title")
      await expect(resumedAs).toHaveText("Resumed at your next step")
      await second.page.getByRole("button", { name: "Dismiss" }).click()
      expect(await showSession(second.page, "from-first-run")).toBe(sessionDir)
    } finally {
      await second.app.close()
    }
    expect(fs.readdirSync(runbookDir).sort()).toEqual([
      "runbook.mdx",
      "save.sh",
      "show.sh",
      "wait.sh",
    ])
  })

  test("with no arguments, resumes the session last launched from that directory", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const project = terminalDir("project")
    const first = await launchApp(project, [runbookDir])
    try {
      await expectRunbook(first.page)
      await run(first.page, "save")
    } finally {
      await first.app.close()
    }

    const resumed = await launchApp(project)
    try {
      await expectRunbook(resumed.page)
      await showSession(resumed.page, "from-first-run")
    } finally {
      await resumed.app.close()
    }

    const elsewhere = await launchApp(terminalDir("elsewhere"))
    try {
      await expect(elsewhere.page.getByRole("region", { name: "Recent sessions" })).toBeVisible({
        timeout: 60_000,
      })
    } finally {
      await elsewhere.app.close()
    }

    const home = terminalDir("home")
    const fromDesktop = await launchApp(home, [], { HOME: home, USERPROFILE: home })
    try {
      await expectRunbook(fromDesktop.page)
      await showSession(fromDesktop.page, "from-first-run")
    } finally {
      await fromDesktop.app.close()
    }
  })

  test("renames the session from the title bar, and keeps the name and the directory on the next launch", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const first = await launchApp(terminalDir("project"), [runbookDir])
    let sessionDir: string
    try {
      await expectRunbook(first.page)
      sessionDir = await showSession(first.page, "unset")
      const field = first.page.getByRole("textbox", { name: "Session name" })

      await chooseInSessionMenu(first.page, "Rename Session")
      await expect(field).toBeFocused()
      await first.page.keyboard.type("Prod Deploy")
      await expect(field).toHaveValue("prod deploy")
      await first.page.keyboard.press("Enter")
      await expect(first.page.getByRole("alert")).toContainText(
        "Use lowercase letters, digits and hyphens",
      )

      await field.fill("prod-deploy")
      await first.page.keyboard.press("Enter")
      await expect(first.page.getByTestId("session-name")).toHaveText("prod-deploy")
      await expect(first.page).toHaveTitle("runbook (prod-deploy) - Gruntwork Runbooks")

      await first.page.getByText("Menu", { exact: true }).click()
      await first.page.getByRole("menuitem", { name: "Rename Session" }).click()
      await expect(field).toBeFocused()
      await first.page.keyboard.press("Escape")
      await expect(first.page.getByTestId("session-name")).toHaveText("prod-deploy")
    } finally {
      await first.app.close()
    }

    const second = await launchApp(terminalDir("project"), [runbookDir])
    try {
      await expectRunbook(second.page)
      await expect(second.page.getByTestId("session-name")).toHaveText("prod-deploy")
      expect(await showSession(second.page, "unset")).toBe(sessionDir)
    } finally {
      await second.app.close()
    }
  })

  test("shows the blocks as they were left on the next launch, and starts them over after a reset", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const historyDir = path.join(tmpDir, "history-runbook")
    fs.mkdirSync(historyDir)
    fs.writeFileSync(path.join(historyDir, "runbook.mdx"), HISTORY_RUNBOOK)
    fs.writeFileSync(path.join(historyDir, "greet.sh"), GREET_SCRIPT)
    fs.writeFileSync(path.join(historyDir, "reply.sh"), REPLY_SCRIPT)

    const greetingField = (page: Page) =>
      blockOf(page, "config").getByRole("textbox", { name: "Greeting" })

    const first = await launchApp(terminalDir("project"), [historyDir])
    try {
      await expectRunbook(first.page, "History runbook")
      const reply = blockOf(first.page, "reply")
      await expect(reply.getByRole("button", { name: "Run", exact: true })).toBeDisabled()

      await greetingField(first.page).fill("bonjour")
      await blockOf(first.page, "config").getByRole("button", { name: "Submit" }).click()
      await expect(blockOf(first.page, "config").locator(".block-status")).toHaveText("Done")
      const greet = await run(first.page, "greet")
      await expect(greet.getByLabel("Log output", { exact: true })).toContainText(
        "bonjour from greet",
      )
    } finally {
      await first.app.close()
    }

    const second = await launchApp(terminalDir("project"), [historyDir])
    try {
      await expectRunbook(second.page, "History runbook")
      await expect(greetingField(second.page)).toHaveValue("bonjour")
      const config = blockOf(second.page, "config")
      await expect(config.locator(".block-status")).toHaveText("Done")
      await expect(config.getByRole("button", { name: "Undo Submit" })).toBeVisible()
      await expect(config.getByRole("button", { name: "Submit", exact: true })).toBeVisible()

      const greet = blockOf(second.page, "greet")
      await expect(greet.locator(".block-status")).toHaveText("Done")
      const viewLogs = greet.getByRole("button", { name: "View Logs", exact: true })
      await expect(viewLogs).toHaveAttribute("aria-expanded", "false")
      await viewLogs.click()
      await expect(greet.getByLabel("Log output", { exact: true })).toContainText(
        "bonjour from greet",
      )
      await expect(greet.getByLabel("Outputs", { exact: true }).locator("dt")).toHaveText([
        "greeting",
      ])

      const reply = await run(second.page, "reply")
      await expect(reply.getByLabel("Log output", { exact: true })).toContainText(
        "reply to bonjour",
      )

      await resetFromMenu(second)

      await expect(greetingField(second.page)).toHaveValue("hello")
      const replyAgain = blockOf(second.page, "reply")
      await expect(second.page.getByRole("region", { name: "Trust this runbook" })).toBeVisible()
      await expect(greet).toHaveAttribute("data-status", "Blocked")
      await expect(greet.locator(".block-blockers")).toHaveText(
        "Nothing runs until you trust this runbook. Go to the trust notice",
      )
      await expect(replyAgain).toHaveAttribute("data-status", "Blocked")
      await expect(replyAgain.locator(".block-blockers")).toContainText(
        "Nothing runs until you trust this runbook.",
      )
      await expect(replyAgain.locator(".block-blockers li")).toHaveText([
        "greet to run successfully",
      ])

      await trust(second.page)
      await expect(greet).toHaveAttribute("data-status", "Idle")
      await expect(greet).toHaveAttribute("data-status", "Idle")
      await expect(replyAgain).toHaveAttribute("data-status", "Blocked")
      await expect(replyAgain.locator(".block-blockers li")).toHaveText([
        "greet to run successfully",
      ])
      await expect(replyAgain.locator(".block-blockers")).not.toContainText("trust")
      await expect(
        blockOf(second.page, "reply").getByRole("button", { name: "Run", exact: true }),
      ).toBeDisabled()
    } finally {
      await second.app.close()
    }
  })

  test("keeps a selected repository on the next launch, and starts the block over once it is gone", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const repo = path.join(tmpDir, "origin")
    fs.mkdirSync(repo)
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      })
    git("init", "-q", "-b", "main")
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n")
    git("add", "README.md")
    git("commit", "-q", "-m", "first")

    const cloneDir = path.join(tmpDir, "clone-runbook")
    fs.mkdirSync(cloneDir)
    fs.writeFileSync(
      path.join(cloneDir, "runbook.mdx"),
      `# Clone runbook

<Command id="checkout" command='git clone -q "${repo}" checkout && echo "pwd=$PWD"' />

<GitClone id="repo" title="Clone Repository" source="local" hideSourceSelect prefilledRepoDir="checkout" />

<Command id="where" env={{ CLONE_PATH: "{{ .outputs.repo.clone_path }}" }} command='echo "repo=$CLONE_PATH"' />
`,
    )

    let checkout = ""
    const first = await launchApp(terminalDir("project"), [cloneDir])
    try {
      await expectRunbook(first.page, "Clone runbook")
      const made = await run(first.page, "checkout")
      checkout = path.join(await pwdIn(made.getByLabel("Log output", { exact: true })), "checkout")
      const block = blockOf(first.page, "repo")
      const use = block.getByRole("button", { name: "Use This Repo", exact: true })
      await expect(use).toBeEnabled({ timeout: 30_000 })
      await use.click()
      await expect(block.locator(".block-status")).toHaveText("Done", { timeout: 30_000 })
      await expect(
        block.getByRole("button", { name: "Stop using this repo", exact: true }),
      ).toBeVisible()
    } finally {
      await first.app.close()
    }

    const second = await launchApp(terminalDir("project"), [cloneDir])
    try {
      await expectRunbook(second.page, "Clone runbook")
      const block = blockOf(second.page, "repo")
      await expect(block.locator(".block-status")).toHaveText("Done")
      await expect(
        block.getByRole("button", { name: "Stop using this repo", exact: true }),
      ).toBeVisible()
      const where = await run(second.page, "where")
      await expect(where.getByLabel("Log output", { exact: true })).toContainText(
        `repo=${checkout}`,
      )
    } finally {
      await second.app.close()
    }

    fs.rmSync(checkout, { recursive: true, force: true })
    const third = await launchApp(terminalDir("project"), [cloneDir])
    try {
      await expectRunbook(third.page, "Clone runbook")
      const block = blockOf(third.page, "repo")
      await expect(
        block.getByRole("region", { name: "This block's repository is gone" }),
      ).toBeVisible({
        timeout: 30_000,
      })
      await expect(
        block.getByRole("button", { name: "Stop using this repo", exact: true }),
      ).toHaveCount(0)
      await expect(
        blockOf(third.page, "where").getByRole("button", { name: "Run", exact: true }),
      ).toBeDisabled()
    } finally {
      await third.app.close()
    }
  })

  test("keeps a selected repository done on the next launch when it is on another branch, and says so under the block", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const repo = path.join(tmpDir, "origin")
    fs.mkdirSync(repo)
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      })
    git(repo, "init", "-q", "-b", "main")
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n")
    git(repo, "add", "README.md")
    git(repo, "commit", "-q", "-m", "first")

    const cloneDir = path.join(tmpDir, "branch-runbook")
    fs.mkdirSync(cloneDir)
    fs.writeFileSync(
      path.join(cloneDir, "runbook.mdx"),
      `# Branch runbook

<Command id="checkout" command='git clone -q "${repo}" checkout && echo "pwd=$PWD"' />

<GitClone id="repo" title="Clone Repository" source="local" hideSourceSelect prefilledRepoDir="checkout" />

<Command id="where" env={{ CLONE_PATH: "{{ .outputs.repo.clone_path }}" }} command='echo "repo=$CLONE_PATH"' />
`,
    )

    let checkout = ""
    const first = await launchApp(terminalDir("project"), [cloneDir])
    try {
      await expectRunbook(first.page, "Branch runbook")
      const made = await run(first.page, "checkout")
      checkout = path.join(await pwdIn(made.getByLabel("Log output", { exact: true })), "checkout")
      const block = blockOf(first.page, "repo")
      const use = block.getByRole("button", { name: "Use This Repo", exact: true })
      await expect(use).toBeEnabled({ timeout: 30_000 })
      await use.click()
      await expect(block.locator(".block-status")).toHaveText("Done", { timeout: 30_000 })
    } finally {
      await first.app.close()
    }

    git(checkout, "checkout", "-q", "-b", "feature")
    const second = await launchApp(terminalDir("project"), [cloneDir])
    try {
      await expectRunbook(second.page, "Branch runbook")
      const block = blockOf(second.page, "repo")
      const notice = block.getByRole("region", { name: "This repository is on feature, not main" })
      await expect(notice).toBeVisible({ timeout: 30_000 })
      await expect(notice).toContainText(
        "When last saved, this session had checked out main. Run git checkout main in the repository, or clone again.",
      )
      await expect(block.locator(".block-status")).toHaveText("Done")
      await expect(
        block.getByRole("button", { name: "Stop using this repo", exact: true }),
      ).toBeVisible()
      const where = await run(second.page, "where")
      await expect(where.getByLabel("Log output", { exact: true })).toContainText(
        `repo=${checkout}`,
      )
    } finally {
      await second.app.close()
    }
  })

  test("File > Start New Session starts over in a new directory, and is what the next launch resumes", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const first = await launchApp(terminalDir("project"), [runbookDir])
    let firstDir: string
    let secondDir: string
    let secondName: string
    try {
      await expectRunbook(first.page)
      const firstName = await sessionName(first.page)
      firstDir = await showSession(first.page, "unset")
      await run(first.page, "save")
      await showSession(first.page, "from-first-run")

      await resetFromMenu(first)

      await expect(first.page.getByTestId("session-name")).not.toHaveText(firstName)
      secondName = await sessionName(first.page)

      await expect(blockOf(first.page, "show").getByText("saved=from-first-run")).toHaveCount(0)
      await expectRunbook(first.page)
      secondDir = await showSession(first.page, "unset")
      expect(path.dirname(secondDir)).toBe(sessionDirs)
      expect(secondDir).not.toBe(firstDir)
      expect(fs.existsSync(path.join(firstDir, "work"))).toBe(true)
    } finally {
      await first.app.close()
    }

    const second = await launchApp(terminalDir("project"), [runbookDir])
    try {
      await expectRunbook(second.page)
      expect(await sessionName(second.page)).toBe(secondName)
      expect(await showSession(second.page, "unset")).toBe(secondDir)
    } finally {
      await second.app.close()
    }
  })

  test("switches between saved sessions from the header menu, and deletes one", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const launched = await launchApp(terminalDir("project"), [runbookDir])
    const { page } = launched
    try {
      await expectRunbook(page)
      const firstName = await sessionName(page)
      const firstDir = await showSession(page, "unset")
      await run(page, "save")

      await resetFromMenu(launched)
      await expect(page.getByTestId("session-name")).not.toHaveText(firstName)
      const secondName = await sessionName(page)
      await expectRunbook(page)
      const secondDir = await showSession(page, "unset")

      let dialog = await openSessions(page)
      await expect(sessionButton(dialog, secondName)).toBeDisabled()
      await sessionButton(dialog, firstName).click()
      await expect(page.getByTestId("session-name")).toHaveText(firstName)
      expect(await showSession(page, "from-first-run")).toBe(firstDir)

      const wait = blockOf(page, "wait")
      await wait.getByRole("button", { name: "Run", exact: true }).click()
      await expect(wait.getByLabel("Log output", { exact: true })).toContainText("waiting", {
        timeout: 30_000,
      })
      dialog = await openSessions(page)
      await sessionButton(dialog, secondName).click()
      const confirm = page.getByRole("alertdialog")
      await expect(confirm).toContainText("Stop the running script?")
      await confirm.getByRole("button", { name: "Stop and switch" }).click()
      await expect(page.getByTestId("session-name")).toHaveText(secondName)
      expect(await showSession(page, "unset")).toBe(secondDir)

      dialog = await openSessions(page)
      await dialog.getByRole("button", { name: `Delete ${firstName}` }).click()
      await dialog.getByRole("button", { name: "Delete", exact: true }).click()
      await expect(sessionButton(dialog, firstName)).toHaveCount(0)
      expect(fs.existsSync(firstDir)).toBe(false)
      expect(fs.readdirSync(trashDir)).toEqual([path.basename(firstDir)])
      expect(fs.existsSync(secondDir)).toBe(true)
    } finally {
      await launched.app.close()
    }
  })

  test("a session deleted from the start screen leaves its Recent sessions and File > Open Recent at once, and the last takes the heading with it", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const launched = await launchApp(terminalDir("project"), [runbookDir])
    const { app, page } = launched
    const openRecent = () =>
      readFromMain(
        app,
        ({ Menu }) =>
          Menu.getApplicationMenu()
            ?.getMenuItemById("open-recent")
            ?.submenu?.items.map(({ label }) => label),
        undefined,
      )
    try {
      await expectRunbook(page)
      const oldest = await sessionName(page)
      await resetFromMenu(launched)
      await expect(page.getByTestId("session-name")).not.toHaveText(oldest)
      const middle = await sessionName(page)
      await expectRunbook(page)
      const middleDir = await showSession(page, "unset")
      await resetFromMenu(launched)
      await expect(page.getByTestId("session-name")).not.toHaveText(middle)
      const newest = await sessionName(page)
      await clickMenuItem(app, ["File", "Close Runbook"])

      const start = page.locator(".welcome")
      const recent = page.getByRole("region", { name: "Recent sessions" })
      const rows = recent.getByRole("button")
      const listed = (...names: string[]) => names.map((name) => new RegExp(`^runbook.*${name}$`))
      await expect(rows).toHaveText(listed(newest, middle, oldest))
      await expect.poll(openRecent).toHaveLength(3)

      await clickMenuItem(app, ["File", "Switch Session…"])
      const dialog = page.getByRole("dialog", { name: "Sessions" })
      const remove = async (name: string) => {
        await dialog.getByRole("button", { name: `Delete ${name}` }).click()
        await dialog.getByRole("button", { name: "Delete", exact: true }).click()
        await expect(sessionButton(dialog, name)).toHaveCount(0)
      }
      await remove(middle)
      await expect(rows).toHaveText(listed(newest, oldest))
      await expect(dialog).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(dialog).toHaveCount(0)
      await expect(rows).toHaveText(listed(newest, oldest))
      await expect.poll(openRecent).toEqual([`runbook (${newest})`, `runbook (${oldest})`])
      expect(fs.readdirSync(trashDir)).toEqual([path.basename(middleDir)])

      await clickMenuItem(app, ["File", "Switch Session…"])
      await remove(newest)
      await expect(rows).toHaveText(listed(oldest))
      await remove(oldest)
      await expect(recent).toHaveCount(0)
      await page.keyboard.press("Escape")
      await expect(dialog).toHaveCount(0)
      await expect(start).toBeVisible()
      await expect(recent).toHaveCount(0)
      await expect.poll(openRecent).toEqual(["No Recent Sessions"])
    } finally {
      await app.close()
    }
  })

  async function savedSessions(launched: Launched, count: number): Promise<string[]> {
    const { app, page } = launched
    await expectRunbook(page)
    const names = [await sessionName(page)]
    while (names.length < count) {
      await resetFromMenu(launched)
      await expect(page.getByTestId("session-name")).not.toHaveText(names[0]!)
      names.unshift(await sessionName(page))
      await expectRunbook(page)
    }
    await clickMenuItem(app, ["File", "Close Runbook"])
    await expect(page.getByRole("region", { name: "Recent sessions" })).toBeVisible()
    return names
  }

  async function chooseFromMenu(page: Page, item: string | RegExp) {
    await page.getByRole("button", { name: "Menu" }).focus()
    await page.keyboard.press("Enter")
    await page.getByRole("menuitem", { name: item }).focus()
    await page.keyboard.press("Enter")
  }

  async function holdEnter(page: Page, until: () => Promise<void>) {
    for (let i = 0; i < 3; i++) await page.keyboard.down("Enter")
    await until()
    for (let i = 0; i < 3; i++) await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
  }

  async function deleteByKeyboard(dialog: Locator, name: string) {
    const page = dialog.page()
    await dialog.getByRole("button", { name: `Delete ${name}` }).focus()
    await page.keyboard.press("Enter")
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused()
    await page.keyboard.press("Shift+Tab")
    await holdEnter(page, () => expect(sessionButton(dialog, name)).toHaveCount(0))
  }

  test("the keyboard keeps its place through the Sessions dialog's deletes, and goes back to the Menu button", async ({
    launch,
  }) => {
    const launched = await launcher(launch)(terminalDir("project"), [runbookDir])
    const { page } = launched
    try {
      const [first, second, third, fourth] = await savedSessions(launched, 4)
      const menu = page.getByRole("button", { name: "Menu" })
      const dialog = page.getByRole("dialog", { name: "Sessions" })
      const filter = dialog.getByRole("searchbox", { name: "Filter sessions" })
      const bin = (name: string) => dialog.getByRole("button", { name: `Delete ${name}` })

      await chooseFromMenu(page, "Switch Session…")
      await expect(filter).toBeFocused()
      for (let i = 0; i < 4; i++) await page.keyboard.press("Tab")
      await expect(bin(second!)).toBeFocused()
      await page.keyboard.press("Enter")
      const cancel = dialog.getByRole("button", { name: "Cancel" })
      await expect(cancel).toBeFocused()
      const bins = process.platform === "win32" ? "Recycle Bin" : "Trash"
      await expect(cancel).toHaveAccessibleDescription(
        `Delete ${second}? Its files and cloned repositories go to the ${bins}. Its progress and sign-ins are deleted for good.`,
      )
      await page.keyboard.press("Enter")
      await expect(bin(second!)).toBeFocused()

      await deleteByKeyboard(dialog, second!)
      await expect(sessionButton(dialog, third!)).toBeFocused()
      await expect(dialog).toBeVisible()

      await deleteByKeyboard(dialog, fourth!)
      await expect(sessionButton(dialog, third!)).toBeFocused()
      await deleteByKeyboard(dialog, third!)
      await expect(sessionButton(dialog, first!)).toBeFocused()
      await deleteByKeyboard(dialog, first!)
      await expect(filter).toBeFocused()
      await expect(dialog.getByText("No saved sessions yet.")).toBeVisible()

      await page.keyboard.press("Escape")
      await expect(dialog).toHaveCount(0)
      await expect(menu).toBeFocused()
    } finally {
      await launched.app.close()
    }
  })

  test("every dialog the Menu opens gives the focus back to the Menu button, and the key that chose it does nothing in it", async ({
    launch,
  }) => {
    const launched = await launcher(launch)(terminalDir("project"), [runbookDir])
    const { page } = launched
    try {
      await expectRunbook(page)
      const name = await sessionName(page)
      const wait = blockOf(page, "wait")
      await wait.getByRole("button", { name: "Run", exact: true }).click()
      await expect(wait.getByLabel("Log output", { exact: true })).toContainText("waiting", {
        timeout: 30_000,
      })
      const menu = page.getByRole("button", { name: "Menu" })
      for (const [item, role, title] of [
        [/^Command Palette…/, "dialog", "Command Palette"],
        ["Switch Session…", "dialog", "Sessions"],
        ["Custom CA Certificate…", "dialog", "Custom CA Certificate"],
        ["AI Agent Access…", "dialog", "AI Agent Access"],
        ["Start New Session", "alertdialog", "Stop the running script?"],
      ] as const) {
        const dialog = page.getByRole(role, { name: title })
        await menu.focus()
        await page.keyboard.press("Enter")
        await page.getByRole("menuitem", { name: item }).focus()
        await holdEnter(page, () => expect(dialog).toBeVisible())
        await expect(dialog).toBeVisible()
        await expect(page.getByRole("dialog").or(page.getByRole("alertdialog"))).toHaveCount(1)
        await page.keyboard.press("Escape")
        await expect(dialog).toHaveCount(0)
        await expect(menu).toBeFocused()
      }
      await expect(page.getByTestId("session-name")).toHaveText(name)
    } finally {
      await launched.app.close()
    }
  })

  test("a recent session deleted from the dialog leaves the keyboard on the row that took its place, else on the start screen's first button", async ({
    launch,
  }) => {
    const launched = await launcher(launch)(terminalDir("project"), [runbookDir])
    const { app, page } = launched
    try {
      const [first, second] = await savedSessions(launched, 2)
      const rows = page.getByRole("region", { name: "Recent sessions" }).getByRole("button")
      const dialog = page.getByRole("dialog", { name: "Sessions" })
      const deleteFirst = async (name: string) => {
        await rows.first().focus()
        await clickMenuItem(app, ["File", "Switch Session…"])
        await deleteByKeyboard(dialog, name)
        await page.keyboard.press("Escape")
        await expect(dialog).toHaveCount(0)
      }
      await deleteFirst(first!)
      await expect(rows).toHaveCount(1)
      await expect(rows.first()).toContainText(second!)
      await expect(rows.first()).toBeFocused()

      await deleteFirst(second!)
      await expect(page.locator(".welcome button").first()).toBeFocused()
    } finally {
      await app.close()
    }
  })

  test("a session name as long as the app allows is cut in Recent sessions, and the smallest window doesn't scroll sideways", async ({
    launch,
  }) => {
    const named = path.join(tmpDir, "deploy-the-payments-service-to-production")
    fs.cpSync(runbookDir, named, { recursive: true })
    const launched = await launcher(launch)(terminalDir("project"), [named])
    const { app, page } = launched
    try {
      await expectRunbook(page)
      const long = "w".repeat(63)
      await chooseInSessionMenu(page, "Rename Session")
      const field = page.getByRole("textbox", { name: "Session name" })
      await field.fill(long)
      await field.press("Enter")
      await expect(page.getByTestId("session-name")).toHaveText(long)
      await clickMenuItem(app, ["File", "Close Runbook"])
      const row = page.getByRole("region", { name: "Recent sessions" }).getByRole("button")
      await expect(row).toBeVisible()
      await sizeWindow(app, page, 1024, 600)
      const sideways = () =>
        page.evaluate(() =>
          [...document.querySelectorAll("*")]
            .filter(
              (element) =>
                element.scrollWidth > element.clientWidth &&
                /auto|scroll/.test(getComputedStyle(element).overflowX),
            )
            .map((element) => element.className),
        )
      expect(await sideways()).toEqual([])
      expect((await row.boundingBox())!.width).toBeLessThanOrEqual(512)
      await expect(row).toHaveAttribute(
        "title",
        new RegExp(`^deploy-the-payments-service-to-production\n${long}\n`),
      )
    } finally {
      await app.close()
    }
  })

  test("finishing the runbook ends its session: the next launch starts a new one, which can switch back", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    fs.appendFileSync(
      path.join(runbookDir, "runbook.mdx"),
      `\n<Finish title="Finish this runbook" id="finish">\n\nNext: tell your team.\n\n</Finish>\n`,
    )
    const finishBlock = (page: Page) => blockOf(page, "finish")

    const first = await launchApp(terminalDir("project"), [runbookDir])
    let finishedName: string
    let finishedDir: string
    try {
      await expectRunbook(first.page)
      finishedName = await sessionName(first.page)
      finishedDir = await showSession(first.page, "unset")

      const finish = finishBlock(first.page)
      await expect(finish.getByText("Next: tell your team.")).toHaveCount(0)
      await finish.getByRole("button", { name: "Finish", exact: true }).click()
      await expect(finish.locator(".block-status")).toHaveText("Done")
      await expect(finish.getByText("Next: tell your team.")).toBeVisible()

      const dialog = await openSessions(first.page)
      await expect(sessionButton(dialog, finishedName)).toContainText("Finished")
    } finally {
      await first.app.close()
    }

    const second = await launchApp(terminalDir("project"), [runbookDir])
    let newName: string
    try {
      await expectRunbook(second.page)
      newName = await sessionName(second.page)
      expect(newName).not.toBe(finishedName)
      await expect(second.page.getByText(`New session ${newName}`, { exact: true })).toBeVisible()
      await expect(second.page.locator(".session-notice")).toContainText(
        `You finished this runbook in session ${finishedName} (`,
      )
      await expect(finishBlock(second.page)).toHaveAttribute("data-status", "Idle")
      expect(await showSession(second.page, "unset")).not.toBe(finishedDir)

      await second.page.getByRole("button", { name: "Switch session…", exact: true }).click()
      const dialog = second.page.getByRole("dialog", { name: "Sessions" })
      await expect(sessionButton(dialog, finishedName)).toContainText("Finished")
      await sessionButton(dialog, finishedName).click()
      await expect(second.page.getByTestId("session-name")).toHaveText(finishedName)
      await expect(
        second.page.getByText(`Resumed session ${finishedName}`, { exact: true }),
      ).toBeVisible()
      await expect(second.page.locator(".session-notice")).toContainText(
        /Last used .+\. 2 of 4 steps done\. You finished this runbook .+\. Next time you open the runbook, it won't come back to this session\./,
      )
      expect(await scrolled(second.page)).toBe(0)
      const finish = finishBlock(second.page)
      await expect(finish.locator(".block-status")).toHaveText("Done")
      await expect(finish.getByText("Next: tell your team.")).toBeVisible()
      await expect(finish.getByRole("button", { name: "Reset", exact: true })).toBeVisible()
      await expect(finish.getByRole("button", { name: "Finish", exact: true })).toBeDisabled()
    } finally {
      await second.app.close()
    }

    const third = await launchApp(terminalDir("project"), [runbookDir])
    try {
      await expectRunbook(third.page)
      expect(await sessionName(third.page)).toBe(newName)
      await expect(third.page.getByText("Resumed at your next step", { exact: true })).toBeVisible()
    } finally {
      await third.app.close()
    }
  })

  const STEPS_RUNBOOK = `# Steps runbook

<Command id="build" title="Build the release" path="build.sh" />

<Command id="tag" title="Tag the release" command="echo tagged" />

<Command id="announce" title="Announce it" command="echo announced" />
`

  function stepsRunbook(extra = ""): string {
    const dir = path.join(tmpDir, "steps-runbook")
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, "runbook.mdx"), `${STEPS_RUNBOOK}${extra}`)
    fs.writeFileSync(path.join(dir, "build.sh"), "#!/bin/bash\necho built\n")
    return dir
  }

  const scrolled = (page: Page) =>
    page.locator(".app-main").evaluate((pane) => Math.round(pane.scrollTop))

  const noticeOf = (page: Page) => page.locator(".session-notice")
  const countOf = (page: Page) => page.getByTestId("runbook-progress-count").locator(".sr-only")

  test("the notice of a resumed session says how far you are, once, and not after a reload or from behind", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const steps = stepsRunbook()
    const first = await launchApp(terminalDir("project"), [steps])
    try {
      await expectRunbook(first.page, "Steps runbook")
      await run(first.page, "build")
    } finally {
      await first.app.close()
    }

    const { app, page } = await launchApp(terminalDir("project"), [steps])
    try {
      await expectRunbook(page, "Steps runbook")
      await expect(noticeOf(page)).toContainText(/Last used .+\. 1 of 3 steps done\./)
      await expect(noticeOf(page)).not.toContainText("as you left them")
      await expect(noticeOf(page)).toContainText("Next: Tag the release.")
      await run(page, "tag")
      await expect(noticeOf(page)).toHaveCount(0)
      await expect(countOf(page)).toHaveText("2 of 3 steps done")

      const reloaded = page.waitForEvent("domcontentloaded")
      await clickMenuItem(app, ["View", "Reload"])
      await reloaded
      await expect(countOf(page)).toHaveText("2 of 3 steps done")
      await expect(noticeOf(page)).toHaveCount(0)

      await openFileEvent(app, path.join(runbookDir, "runbook.mdx"))
      await expect(runbookHeading(page, "Session runbook")).toBeVisible({ timeout: 60_000 })
      await clickMenuItem(app, ["File", "Close Runbook"])
      await expect(countOf(page)).toHaveText("2 of 3 steps done")
      await expect(noticeOf(page)).toHaveCount(0)
    } finally {
      await app.close()
    }
  })

  test("the notice names by title the step that starts over after its script changed", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const steps = stepsRunbook()
    const first = await launchApp(terminalDir("project"), [steps])
    try {
      await expectRunbook(first.page, "Steps runbook")
      await run(first.page, "build")
      await run(first.page, "tag")
    } finally {
      await first.app.close()
    }
    fs.writeFileSync(path.join(steps, "build.sh"), "#!/bin/bash\necho rebuilt\n")

    const second = await launchApp(terminalDir("project"), [steps])
    try {
      const { page } = second
      await expect(page.getByRole("region", { name: "Trust this runbook" })).toBeVisible({
        timeout: 60_000,
      })
      await expect(noticeOf(page).locator(".session-notice-title")).toHaveText(/^Resumed session /)
      await expect(noticeOf(page).getByRole("listitem")).toHaveText([
        "The runbook changed, so this step starts over: Build the release.",
      ])
    } finally {
      await second.app.close()
    }
  })

  test("the notice counts no step as done in a session that did none, and leaves out the steps that can't run", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const steps = stepsRunbook(`\n<Command id="broken" title="Never runs" />\n`)
    const first = await launchApp(terminalDir("project"), [steps])
    try {
      await expectRunbook(first.page, "Steps runbook")
    } finally {
      await first.app.close()
    }

    const second = await launchApp(terminalDir("project"), [steps])
    try {
      await expectRunbook(second.page, "Steps runbook")
      await expect(noticeOf(second.page)).toContainText("0 of 4 steps done.")
      await expect(noticeOf(second.page)).toContainText("Resumed session ")
      expect(await scrolled(second.page)).toBe(0)
      await run(second.page, "build")
      await run(second.page, "tag")
    } finally {
      await second.app.close()
    }

    const third = await launchApp(terminalDir("project"), [steps])
    try {
      await expectRunbook(third.page, "Steps runbook")
      await expect(noticeOf(third.page)).toContainText("2 of 4 steps done.")
      await expect(noticeOf(third.page)).toContainText("Next: Announce it.")
      await expect(blockOf(third.page, "announce")).toBeFocused()
      await expect(
        third.page.getByRole("button", { name: "1 can't run. Go to that step." }),
      ).toBeVisible()
      await run(third.page, "announce")
    } finally {
      await third.app.close()
    }

    const fourth = await launchApp(terminalDir("project"), [steps])
    try {
      await expectRunbook(fourth.page, "Steps runbook")
      await expect(noticeOf(fourth.page)).toContainText("3 of 4 steps done.")
      await expect(noticeOf(fourth.page)).toContainText("Resumed session ")
      expect(await scrolled(fourth.page)).toBe(0)
    } finally {
      await fourth.app.close()
    }
  })

  const LAUNCH = "Launch a new service"
  const LOCAL = "Set up dispatch-board for local work"

  const titledRunbook = (title: string, steps: ReadonlyArray<readonly [string, string]>) =>
    `---\ntitle: ${JSON.stringify(title)}\n---\n\n# Steps\n\n${steps
      .map(
        ([id, name]) =>
          `<Command id="${id}" title="${name}" ${id === "wait" ? 'path="wait.sh"' : 'command="true"'} />`,
      )
      .join("\n\n")}\n`

  const LAUNCH_RUNBOOK = titledRunbook(LAUNCH, [
    ["create", "Create the repository"],
    ["wait", "Staging manifests"],
    ["tell", "Tell the team"],
  ])

  const LOCAL_RUNBOOK = titledRunbook(LOCAL, [
    ["clone", "Clone it"],
    ["start", "Start it"],
  ])

  function folderOf(name: string, runbook: string): string {
    const dir = path.join(tmpDir, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "runbook.mdx"), runbook)
    fs.writeFileSync(path.join(dir, "wait.sh"), WAIT_SCRIPT)
    return dir
  }

  async function openStepsRunbook({ app, page }: Launched, folder: string): Promise<string> {
    const before = await page.getByTestId("session-name").innerText()
    await openFileEvent(app, path.join(folder, "runbook.mdx"))
    await expect(page.getByTestId("session-name")).not.toHaveText(before)
    await expectRunbook(page, "Steps")
    return sessionName(page)
  }

  const groupTitles = (dialog: Locator) => dialog.locator(".sessions-runbook")

  const lineOf = (dialog: Locator, name: string) =>
    sessionButton(dialog, name).locator(".sessions-row-name > span").first()

  const sidewaysIn = (page: Page) =>
    page.evaluate(() =>
      [...document.querySelectorAll("*")]
        .filter(
          (element) =>
            element.scrollWidth > element.clientWidth &&
            /auto|scroll/.test(getComputedStyle(element).overflowX),
        )
        .map((element) => element.className),
    )

  test("a launch to the start screen decrypts no saved session before its window has been shown", async ({
    launch,
  }) => {
    const service = folderOf("new-service-launch", LAUNCH_RUNBOOK)
    const launchApp = launcher(launch)
    const first = await launchApp(terminalDir("project"), [service])
    try {
      await expectRunbook(first.page, "Steps")
      await clickMenuItem(first.app, ["File", "Close Runbook"])
      await expect(first.page.getByRole("region", { name: "Recent sessions" })).toBeVisible()
    } finally {
      await first.app.close()
    }
    fs.renameSync(service, `${service}-moved`)

    const second = await launch({
      defaultUserData: { env: { RUNBOOKS_TEST_TRASH_DIR: trashDir, ...INSECURE_SESSION_KEY } },
      args: [`--user-data-dir=${userDataDir}`],
      cwd: terminalDir("project"),
      beforeStart: (app) =>
        runInMain(
          app,
          ({ BrowserWindow, safeStorage }) => {
            const drawn: boolean[] = []
            Object.assign(globalThis, { windowShownAtDecrypt: drawn })
            const decrypt = safeStorage.decryptString.bind(safeStorage)
            safeStorage.decryptString = (saved) => {
              drawn.push(BrowserWindow.getAllWindows().some((window) => window.isVisible()))
              return decrypt(saved)
            }
          },
          undefined,
        ),
    })
    try {
      await expect(
        second.page.getByRole("region", { name: "Open a runbook to get started." }),
      ).toBeVisible()
      const shownAtDecrypt = () =>
        readFromMain(
          second.app,
          () => Reflect.get(globalThis, "windowShownAtDecrypt") as boolean[],
          undefined,
        )
      await expect.poll(async () => (await shownAtDecrypt()).length).toBeGreaterThan(0)
      expect(await shownAtDecrypt()).not.toContain(false)
    } finally {
      await second.app.close()
    }
  })

  test("Switch Session says each runbook's title and how far each session is, also after a restart, and filters by them", async ({
    launch,
  }) => {
    const service = folderOf("new-service-launch", LAUNCH_RUNBOOK)
    const local = folderOf("local-setup", LOCAL_RUNBOOK)
    const launchApp = launcher(launch)
    const first = await launchApp(terminalDir("project"), [service])
    let serviceName: string
    let localName: string
    const lines = async (dialog: Locator) => {
      await expect(lineOf(dialog, serviceName)).toHaveText(
        "1 of 3 steps done · next: Staging manifests",
      )
      await expect(lineOf(dialog, localName)).toHaveText("2 of 2 steps done")
      await expect(groupTitles(dialog)).toHaveText([LOCAL, LAUNCH])
    }
    try {
      await expectRunbook(first.page, "Steps")
      serviceName = await sessionName(first.page)
      await run(first.page, "create")
      localName = await openStepsRunbook(first, local)
      await run(first.page, "clone")
      await run(first.page, "start")
      await lines(await openSessions(first.page))
    } finally {
      await first.app.close()
    }

    const second = await launchApp(terminalDir("project"), [local])
    try {
      await expectRunbook(second.page, "Steps")
      const dialog = await openSessions(second.page)
      await lines(dialog)
      const filter = dialog.getByRole("searchbox", { name: "Filter sessions" })
      for (const [typed, title] of [
        ["launch a new", LAUNCH],
        ["new-service", LAUNCH],
        [localName, LOCAL],
      ] as const) {
        await filter.fill(typed)
        await expect(groupTitles(dialog)).toHaveText([title])
      }
    } finally {
      await second.app.close()
    }
  })

  test("two copies of a runbook are two headings of one title, and show the ends of their paths", async ({
    launch,
  }) => {
    const deep = "a-folder-with-a-name-long-enough-to-be-cut-in-the-dialog".repeat(2)
    const one = folderOf(path.join(deep, "one"), LOCAL_RUNBOOK)
    const two = folderOf(path.join(deep, "two"), LOCAL_RUNBOOK)
    const launched = await launcher(launch)(terminalDir("project"), [one])
    try {
      await expectRunbook(launched.page, "Steps")
      await openStepsRunbook(launched, two)
      const dialog = await openSessions(launched.page)
      await expect(groupTitles(dialog)).toHaveText([LOCAL, LOCAL])
      const paths = dialog.locator(".sessions-path")
      await expect(paths).toHaveText([path.join(two, "runbook.mdx"), path.join(one, "runbook.mdx")])
      for (const shown of await paths.all()) {
        const [cutAtStart, endShows] = await shown.evaluate((line) => {
          const box = line.getBoundingClientRect()
          const words = line.querySelector("bdi")!.getBoundingClientRect()
          return [words.left < box.left, words.right <= box.right + 1]
        })
        expect([cutAtStart, endShows]).toEqual([true, true])
      }
    } finally {
      await launched.app.close()
    }
  })

  test("a runbook with steps that can't run says how many, and names no next one", async ({
    launch,
  }) => {
    const broken = folderOf(
      "webhook-key-rotation",
      `---\ntitle: Rotate a webhook key\n---\n\n# Steps\n\n<Command id="create" command="true" />\n\n<Command id="publish" dependsOn="missing" command="true" />\n\n<Check id="deliver" path="missing.sh" />\n`,
    )
    const launched = await launcher(launch)(terminalDir("project"), [broken])
    try {
      await expectRunbook(launched.page, "Steps")
      const name = await sessionName(launched.page)
      const dialog = await openSessions(launched.page)
      await expect(lineOf(dialog, name)).toHaveText("0 of 3 steps done · 2 can't run")
    } finally {
      await launched.app.close()
    }
  })

  test("at the smallest window, long titles and names are cut, the bin's question shows whole, and nothing scrolls sideways", async ({
    launch,
  }) => {
    const words = "w".repeat(300)
    const listedWords = `${"w".repeat(200)}…`
    const folder = folderOf("long", titledRunbook(words, [["create", words]]))
    const launched = await launcher(launch)(terminalDir("project"), [folder])
    const { app, page } = launched
    const long = "n".repeat(63)
    try {
      await expectRunbook(page, "Steps")
      await chooseInSessionMenu(page, "Rename Session")
      const field = page.getByRole("textbox", { name: "Session name" })
      await field.fill(long)
      await field.press("Enter")
      await expect(page.getByTestId("session-name")).toHaveText(long)
      await clickMenuItem(app, ["File", "Close Runbook"])
      const recent = page.getByRole("region", { name: "Recent sessions" }).getByRole("button")
      await expect(recent).toHaveAttribute("title", new RegExp(`^${listedWords}\n${long}\n`))
      await sizeWindow(app, page, 1024, 600)
      expect(await sidewaysIn(page)).toEqual([])

      await clickMenuItem(app, ["File", "Switch Session…"])
      const dialog = page.getByRole("dialog", { name: "Sessions" })
      await expect(groupTitles(dialog)).toHaveAttribute("title", listedWords)
      await expect(lineOf(dialog, long)).toHaveAttribute(
        "title",
        `0 of 1 step done · next: ${listedWords}`,
      )
      const bin = dialog.getByRole("button", { name: `Delete ${long}` })
      await expect(bin).toBeInViewport({ ratio: 1 })
      expect(await sidewaysIn(page)).toEqual([])

      await bin.click()
      await expect(dialog.getByText(`Delete ${long}?`)).toBeInViewport({ ratio: 1 })
      for (const button of ["Delete", "Cancel"])
        await expect(dialog.getByRole("button", { name: button, exact: true })).toBeInViewport({
          ratio: 1,
        })
      expect(await sidewaysIn(page)).toEqual([])
    } finally {
      await app.close()
    }
  })

  test("choosing another session with a script running asks about switching sessions, from the dialog and from Open Recent", async ({
    launch,
  }) => {
    const service = folderOf("new-service-launch", LAUNCH_RUNBOOK)
    const local = folderOf("local-setup", LOCAL_RUNBOOK)
    const launched = await launcher(launch)(terminalDir("project"), [local])
    const { app, page } = launched
    try {
      await expectRunbook(page, "Steps")
      const localName = await sessionName(page)
      await openStepsRunbook(launched, service)
      await blockOf(page, "wait").getByRole("button", { name: "Run", exact: true }).click()
      await expect(blockOf(page, "wait").getByLabel("Log output", { exact: true })).toContainText(
        "waiting",
        { timeout: 30_000 },
      )
      const asks = "A script is still running. Switching sessions stops it."

      const sessions = await openSessions(page)
      await sessionButton(sessions, localName).click()
      const confirm = page.getByRole("alertdialog")
      await expect(confirm).toContainText(asks)
      await confirm.getByRole("button", { name: "Keep running" }).click()
      await page.keyboard.press("Escape")

      await runInMain(
        app,
        ({ dialog }) => {
          const asked: string[] = []
          Object.assign(globalThis, { stopAsked: asked })
          dialog.showMessageBox = (async (...args: unknown[]) => {
            asked.push((args.at(-1) as { detail: string }).detail)
            return { response: 0, checkboxChecked: false }
          }) as typeof dialog.showMessageBox
        },
        undefined,
      )
      const label = `${LOCAL} (${localName})`
      await expect(() => clickMenuItem(app, ["File", "Open Recent", label])).toPass()
      await expect
        .poll(() =>
          readFromMain(
            app,
            () => (globalThis as unknown as { stopAsked: string[] }).stopAsked,
            undefined,
          ),
        )
        .toEqual([asks])
    } finally {
      await app.close()
    }
  })

  test("the session menu lists the recent sessions, fits long names, and asks before switching from a running script", async ({
    launch,
  }) => {
    const words = "w".repeat(300)
    const listedWords = `${"w".repeat(200)}…`
    const long = folderOf("long", titledRunbook(words, [["create", words]]))
    const local = folderOf("local-setup", LOCAL_RUNBOOK)
    const service = folderOf("new-service-launch", LAUNCH_RUNBOOK)
    const launched = await launcher(launch)(terminalDir("project"), [long])
    const { app, page } = launched
    const longName = "n".repeat(63)
    const session = page.locator(".title-bar-session")
    const menu = page.getByRole("menu")
    const recent = menu.getByRole("group", { name: "Recent" })
    try {
      await expectRunbook(page, "Steps")
      await chooseInSessionMenu(page, "Rename Session")
      const field = page.getByRole("textbox", { name: "Session name" })
      await field.fill(longName)
      await field.press("Enter")
      await expect(page.getByTestId("session-name")).toHaveText(longName)
      const localName = await openStepsRunbook(launched, local)
      await run(page, "clone")
      const serviceName = await openStepsRunbook(launched, service)
      await sizeWindow(app, page, 1024, 600)

      await session.focus()
      await page.keyboard.down("Enter")
      await page.keyboard.down("Enter")
      const first = menu.getByRole("menuitem", { name: "Rename Session" })
      await expect(first).toBeFocused()
      await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      await expect(first).toBeFocused()
      await expect(recent.locator("span > span")).toHaveText([
        LOCAL,
        `1 of 2 steps done · ${localName}`,
        listedWords,
        `0 of 1 step done · ${longName}`,
      ])
      await expect(recent.getByTitle(listedWords, { exact: true })).toHaveCount(1)
      await expect(recent.getByTitle(`0 of 1 step done · ${longName}`)).toHaveCount(1)
      expect(
        await menu.evaluate((element) => {
          const right = element.getBoundingClientRect().right
          return [
            element.scrollWidth - element.clientWidth,
            right <= window.innerWidth,
            [...element.querySelectorAll("[role='menuitem']")].every(
              (row) => row.getBoundingClientRect().right <= right,
            ),
          ]
        }),
      ).toEqual([0, true, true])
      expect(await sidewaysIn(page)).toEqual([])
      await page.keyboard.press("Escape")
      await expect(menu).toHaveCount(0)

      await blockOf(page, "wait").getByRole("button", { name: "Run", exact: true }).click()
      await expect(blockOf(page, "wait").getByLabel("Log output", { exact: true })).toContainText(
        "waiting",
        { timeout: 30_000 },
      )
      const chooseLocal = async () => {
        await session.click()
        await recent.getByRole("menuitem", { name: localName }).click()
      }
      await chooseLocal()
      const confirm = page.getByRole("alertdialog")
      await expect(confirm).toContainText("A script is still running. Switching sessions stops it.")
      await confirm.getByRole("button", { name: "Keep running" }).click()
      await expect(session).toBeFocused()
      await expect(page.getByTestId("session-name")).toHaveText(serviceName)

      await chooseLocal()
      await confirm.getByRole("button", { name: "Stop and switch" }).click()
      await expect(page.getByTestId("session-name")).toHaveText(localName)
      await expect(page.getByRole("dialog")).toHaveCount(0)
    } finally {
      await app.close()
    }
  })

  test("View > Reload shows the runbook open now, in its session, not the one the app was launched with", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const historyDir = path.join(tmpDir, "history-runbook")
    fs.mkdirSync(historyDir)
    fs.writeFileSync(path.join(historyDir, "runbook.mdx"), HISTORY_RUNBOOK)
    fs.writeFileSync(path.join(historyDir, "greet.sh"), GREET_SCRIPT)
    fs.writeFileSync(path.join(historyDir, "reply.sh"), REPLY_SCRIPT)
    const historyHeading = (page: Page) => runbookHeading(page, "History runbook")

    const { app, page } = await launchApp(terminalDir("project"), [runbookDir])
    try {
      await expectRunbook(page)
      await dialogPicks(app, historyDir)
      await clickMenuItem(app, ["File", "Open Runbook…"])
      await expect(historyHeading(page)).toBeVisible({ timeout: 60_000 })
      await expectRunbook(page, "History runbook")
      const name = await sessionName(page)
      await run(page, "greet")

      const reloaded = page.waitForEvent("domcontentloaded")
      await clickMenuItem(app, ["View", "Reload"])
      await reloaded

      await expect(historyHeading(page)).toBeVisible({ timeout: 60_000 })
      await expect(page.getByRole("heading", { name: "Session runbook" })).toHaveCount(0)
      expect(await sessionName(page)).toBe(name)
      await expect(blockOf(page, "greet").locator(".block-status")).toHaveText("Done")
    } finally {
      await app.close()
    }
  })

  const lines = (about: string) =>
    Array.from({ length: 30 }, (_, at) => `Line ${at + 1} about ${about}.`).join("\n\n")

  const command = (id: string, title: string) =>
    `<Command id="${id}" title="${title}" command="echo ${id}" />`

  const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
    [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

  const RELEASE_RUNBOOK = [
    "# Release it",
    chapter("Prepare", command("create", "Create the repository"), lines("preparing")),
    chapter(
      "Build",
      lines("building"),
      '<Command id="build" title="Build the release" path="build.sh" />',
      command("tag", "Tag the release"),
      lines("tags"),
    ),
    chapter(
      "Ship",
      command("announce", "Announce it"),
      lines("shipping"),
      command("staging", "Staging manifests"),
      command("tell", "Tell the team"),
      lines("telling"),
    ),
  ].join("\n\n")

  function releaseRunbook(): string {
    const dir = path.join(tmpDir, "release")
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, "runbook.mdx"), RELEASE_RUNBOOK)
    fs.writeFileSync(path.join(dir, "build.sh"), "#!/bin/bash\necho built\n")
    return dir
  }

  const RELEASE = "Release it"
  const nextChapter = (page: Page, title: string) =>
    page
      .getByRole("navigation", { name: "Chapters", exact: true })
      .getByRole("button", { name: `Next chapter: ${title}` })
      .click()
  const position = (page: Page) => page.locator(".page-position")
  const saidAtStep = (page: Page) => page.getByRole("status").filter({ hasText: /^At step / })
  const titleOf = (page: Page) => noticeOf(page).locator(".session-notice-title")
  const above = (page: Page) => page.locator(".runbook-column > .runbook-column-notice")
  const trustPrompt = (page: Page) => page.getByRole("region", { name: "Trust this runbook" })

  /** A first session with the four steps before "Staging manifests" done, then quit. */
  async function fourStepsDone(
    launch: (options: LaunchOptions) => Promise<Launched>,
    before?: (launched: Launched) => Promise<void>,
  ): Promise<{ readonly folder: string; readonly name: string }> {
    const folder = releaseRunbook()
    const first = await launcher(launch)(terminalDir("project"), [folder])
    try {
      const { page } = first
      await expectRunbook(page, RELEASE)
      await run(page, "create")
      await nextChapter(page, "Build")
      await run(page, "build")
      await run(page, "tag")
      await nextChapter(page, "Ship")
      await run(page, "announce")
      await before?.(first)
      return { folder, name: await sessionName(page) }
    } finally {
      await first.app.close()
    }
  }

  /** Where the step stands in the room under the chapter bar. */
  const roomAround = (page: Page, id: string) =>
    blockOf(page, id).evaluate((step) => {
      const pane = step.closest(".app-main")!.getBoundingClientRect()
      const bar = document.querySelector(".page-bar")!.getBoundingClientRect()
      const box = step.getBoundingClientRect()
      return { over: box.top - bar.bottom, under: pane.bottom - box.bottom, top: box.top }
    })

  async function atStaging(page: Page) {
    await expect(position(page)).toContainText("Chapter 3 of 3", { timeout: 60_000 })
    await expect(blockOf(page, "staging")).toBeFocused()
    await expect
      .poll(async () => {
        const { over, under } = await roomAround(page, "staging")
        return Math.abs(over - under) < 80
      })
      .toBe(true)
  }

  test("a started runbook opens at its next step without showing its top first, and keeps that only until a reload or a run", async ({
    launch,
  }) => {
    await fourStepsDone(launch)
    const launched = await launch({
      defaultUserData: {
        env: { RUNBOOKS_TEST_TRASH_DIR: trashDir, ...INSECURE_SESSION_KEY },
      },
      args: [`--user-data-dir=${userDataDir}`],
      cwd: terminalDir("project"),
      atLaunch: async (app) => {
        await app.context().addInitScript(() => {
          const seen = new Set<string>()
          Object.assign(window, { seenAtStart: seen })
          const record = () => {
            for (const selector of [
              ".page-position",
              "[data-testid=runbook-progress-count] .sr-only",
            ]) {
              const found = document.querySelector(selector)
              if (found?.checkVisibility({ visibilityProperty: true }))
                seen.add(found.textContent ?? "")
            }
            requestAnimationFrame(record)
          }
          requestAnimationFrame(record)
        })
      },
    })
    const { app, page } = launched
    try {
      await atStaging(page)
      expect(await blockOf(page, "staging").evaluate((step) => step.getAnimations().length)).toBe(1)
      await expect(above(page).locator(".session-notice-title")).toHaveText(
        "Resumed at your next step",
      )
      await expect(noticeOf(page)).toContainText(
        /Last used .+\. 4 of 6 steps done\. Next: Staging manifests\./,
      )
      await expect(countOf(page)).toHaveText("4 of 6 steps done")
      const seen = await page.evaluate(() => [
        ...(Reflect.get(window, "seenAtStart") as Set<string>),
      ])
      expect(seen.filter((text) => /Chapter 1 of|^0 of/.test(text))).toEqual([])
      expect(seen).toContain("4 of 6 steps done")
      await expect(
        page.getByRole("status").filter({ hasText: /^Resumed at your next step\. / }),
      ).toHaveCount(1)
      await expect(saidAtStep(page)).toHaveCount(0)

      await page.keyboard.press("Tab")
      await expect(blockOf(page, "staging").locator(":focus")).toHaveCount(1)

      await page.mouse.move(400, 400)
      await page.mouse.wheel(0, 500)
      await expect.poll(async () => (await roomAround(page, "staging")).over).toBeLessThan(0)
      const place = await scrolled(page)
      const reloaded = page.waitForEvent("domcontentloaded")
      await clickMenuItem(app, ["View", "Reload"])
      await reloaded
      await expect(countOf(page)).toHaveText("4 of 6 steps done")
      await expect(position(page)).toContainText("Chapter 3 of 3")
      await expect(noticeOf(page)).toHaveCount(0)
      await expect.poll(async () => Math.abs((await scrolled(page)) - place)).toBeLessThan(60)
    } finally {
      await app.close()
    }
  })

  test("a step that was running when the app quit is the next step on the next launch, and doesn't run by itself", async ({
    launch,
  }) => {
    const launchApp = launcher(launch)
    const first = await launchApp(terminalDir("project"), [runbookDir])
    try {
      await expectRunbook(first.page)
      await run(first.page, "save")
      await run(first.page, "show")
      const wait = blockOf(first.page, "wait")
      await wait.getByRole("button", { name: "Run", exact: true }).click()
      await expect(wait).toHaveAttribute("data-status", "Running")
    } finally {
      await first.app.close()
    }

    const second = await launchApp(terminalDir("project"))
    try {
      const wait = blockOf(second.page, "wait")
      await expect(titleOf(second.page)).toHaveText("Resumed at your next step", {
        timeout: 60_000,
      })
      await expect(noticeOf(second.page)).toContainText("2 of 3 steps done.")
      await expect(wait).toBeFocused()
      await expect(wait.locator(".block-status")).toHaveText("Cancelled")
      await expect(wait.getByRole("button", { name: "Run", exact: true })).toBeEnabled()
    } finally {
      await second.app.close()
    }
  })

  test("the notice goes with a run, and the step doesn't move under the pointer", async ({
    launch,
  }) => {
    await fourStepsDone(launch)
    const { app, page } = await launcher(launch)(terminalDir("project"))
    try {
      await atStaging(page)
      await expect(noticeOf(page)).toBeVisible()
      const staging = blockOf(page, "staging")
      const button = staging.getByRole("button", { name: "Run", exact: true })
      const { top } = await roomAround(page, "staging")
      await button.click()
      await expect(noticeOf(page)).toHaveCount(0)
      await expect(staging.locator(".block-status")).toHaveText("Done", { timeout: 30_000 })
      expect(Math.abs((await roomAround(page, "staging")).top - top)).toBeLessThanOrEqual(1)
    } finally {
      await app.close()
    }
  })

  test("× on the notice moves nothing, and leaves the keyboard in view with the key's repeats held back", async ({
    launch,
  }) => {
    await fourStepsDone(launch)
    const { app, page } = await launcher(launch)(terminalDir("project"))
    try {
      await atStaging(page)
      const { top } = await roomAround(page, "staging")
      await noticeOf(page).getByRole("button", { name: "Dismiss" }).focus()
      await page.keyboard.down("Enter")
      await expect(noticeOf(page)).toHaveCount(0)
      const focused = page.locator(".runbook-body :focus")
      await expect(focused).toBeInViewport()
      await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      expect(Math.abs((await roomAround(page, "staging")).top - top)).toBeLessThanOrEqual(1)
      await page.keyboard.press("Tab")
      await expect(focused).toBeInViewport()
    } finally {
      await app.close()
    }
  })

  test("every way back to a started session lands on its next step, and a key held through it presses nothing", async ({
    launch,
  }) => {
    const { name } = await fourStepsDone(launch)
    const other = folderOf("other", titledRunbook(LOCAL, [["clone", "Clone it"]]))
    const { app, page } = await launcher(launch)(terminalDir("project"), [other])
    try {
      await expectRunbook(page, "Steps")
      let dialog = await openSessions(page)
      await sessionButton(dialog, name).click()
      await atStaging(page)
      await expect(titleOf(page)).toHaveText("Resumed at your next step")

      await openFileEvent(app, path.join(other, "runbook.mdx"))
      await expect(runbookHeading(page, "Steps")).toBeVisible()
      await clickMenuItem(app, ["File", "Close Runbook"])
      await atStaging(page)
      await expect(noticeOf(page)).toHaveCount(0)
      await expect(saidAtStep(page)).toHaveCount(1)

      await clickMenuItem(app, ["File", "Close Runbook"])
      const row = page
        .getByRole("region", { name: "Recent sessions" })
        .getByRole("button", { name: new RegExp(name) })
      await row.focus()
      await page.keyboard.down("Enter")
      await expect(blockOf(page, "staging")).toBeFocused({ timeout: 60_000 })
      await page.evaluate(() => {
        window.addEventListener("keydown", (event) => {
          if (event.repeat) document.body.dataset["repeated"] = ""
        })
      })
      await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      await expect(page.locator("body[data-repeated]")).toHaveCount(0)
      await expect(titleOf(page)).toHaveText("Resumed at your next step")
      await expect(countOf(page)).toHaveText("4 of 6 steps done")

      dialog = await openSessions(page)
      await expect(sessionButton(dialog, name)).toBeDisabled()
    } finally {
      await app.close()
    }
  })

  /** Holds back what says where the steps of a session stand, from the next one opened on. */
  const holdStates = (app: Launched["app"]) =>
    runInMain(
      app,
      ({ BrowserWindow }, tag) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents
        const asked = new Set<string>()
        const held: Array<() => void> = []
        const heard = (_event: unknown, message: string) => {
          const read = JSON.parse(message) as { _tag: string; id: string; tag: string }
          if (read._tag === "Request" && read.tag === tag) asked.add(String(read.id))
        }
        contents.ipc.on("engine:from-page", heard)
        const send = contents.send
        contents.send = (channel: string, message: string) => {
          const { requestId } = JSON.parse(message) as { requestId?: string }
          if (channel === "engine:to-page" && asked.has(String(requestId)))
            held.push(() => contents.send(channel, message))
          else send.call(contents, channel, message)
        }
        const release = () => {
          contents.ipc.off("engine:from-page", heard)
          contents.send = send
          for (const go of held) go()
        }
        Object.assign(globalThis, { releaseStates: release })
      },
      "GetBlock",
    )
  const releaseStates = (app: Launched["app"]) =>
    runInMain(app, () => (Reflect.get(globalThis, "releaseStates") as () => void)(), undefined)

  test("what a person asks for while a started session opens is done, and the next step doesn't take the focus from it", async ({
    launch,
  }) => {
    const { name } = await fourStepsDone(launch)
    const other = folderOf("other", titledRunbook(LOCAL, [["clone", "Clone it"]]))
    const { app, page } = await launcher(launch)(terminalDir("project"), [other])
    const opening = async () => {
      await openFileEvent(app, path.join(other, "runbook.mdx"))
      await expectRunbook(page, "Steps")
      const dialog = await openSessions(page)
      await holdStates(app)
      await sessionButton(dialog, name).click()
      await expect(page.getByTestId("session-name")).toHaveText(name)
    }
    const statesKnown = async () => {
      await releaseStates(app)
      await expect(countOf(page)).toHaveText("4 of 6 steps done")
      await page.evaluate(
        () =>
          new Promise<void>((done) => {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => done())
            })
          }),
      )
    }
    try {
      await test.step("Find, from the menu", async () => {
        await opening()
        await clickMenuItem(app, ["Edit", "Find in Runbook…"])
        const field = page.getByRole("textbox", { name: "Find in runbook" })
        await expect(field).toBeFocused()
        await statesKnown()
        await expect(field).toBeFocused()
        await page.keyboard.type("preparing")
        await expect(page.getByRole("search")).toContainText("1 of 30")
        await page.keyboard.press("Escape")
      })

      await test.step("Next step", async () => {
        await opening()
        await page.keyboard.press("ControlOrMeta+j")
        await expect(blockOf(page, "staging")).not.toBeFocused()
        await statesKnown()
        await atStaging(page)
      })

      await test.step("a step in Contents", async () => {
        await sizeWindow(app, page, 1240, 900)
        await opening()
        await page.keyboard.press("ControlOrMeta+b")
        const over = page.locator(".contents-panel[data-over]")
        await over.getByRole("button", { name: /Tell the team/ }).click()
        await expect(over).toHaveCount(0)
        await expect(blockOf(page, "tell")).toBeFocused()
        await statesKnown()
        await expect(blockOf(page, "tell")).toBeFocused()
      })

      await test.step("the contents panel, closed before", async () => {
        await sizeWindow(app, page, 1280, 900)
        const panel = page.getByRole("navigation", { name: "Contents", exact: true })
        await expect(panel).toBeVisible()
        await page.keyboard.press("ControlOrMeta+b")
        await expect(panel).toHaveCount(0)
        await opening()
        await page.keyboard.press("ControlOrMeta+b")
        await expect(panel.locator("[data-key]:focus")).toHaveCount(1)
        await statesKnown()
        await expect(panel.locator("[data-key]:focus")).toHaveCount(1)
      })
    } finally {
      await app.close()
    }
  })

  test("waits at its top for trust after a script changed, then goes to the step that starts over", async ({
    launch,
  }) => {
    const { folder } = await fourStepsDone(launch)
    fs.writeFileSync(path.join(folder, "build.sh"), "#!/bin/bash\necho rebuilt\n")
    const { app, page } = await launcher(launch)(terminalDir("project"))
    try {
      await expect(trustPrompt(page)).toBeVisible({ timeout: 60_000 })
      await expect(titleOf(page)).toHaveText(/^Resumed session /)
      await expect(above(page)).toHaveCount(1)
      await expect(above(page).locator(".session-notice")).toHaveCount(0)
      const changed = "The runbook changed, so this step starts over: Build the release."
      await expect(noticeOf(page).getByRole("listitem")).toHaveText([changed])
      expect(await scrolled(page)).toBe(0)

      await trust(page)
      await expect(position(page)).toContainText("Chapter 2 of 3")
      await expect(blockOf(page, "build")).toBeFocused()
      await expect(above(page).locator(".session-notice-title")).toHaveText(
        "Resumed at your next step",
      )
      await expect(noticeOf(page)).toContainText("Next: Build the release.")
      await expect(noticeOf(page).getByRole("listitem")).toHaveText([changed])
      await run(page, "build")
      await expect(above(page).locator(".session-notice")).toBeVisible()
    } finally {
      await app.close()
    }
  })

  for (const after of [200, 400])
    test(`lands on the step in its usual place when the notice goes ${after} ms after trust`, async ({
      launch,
    }) => {
      const { folder } = await fourStepsDone(launch)
      fs.writeFileSync(path.join(folder, "build.sh"), "#!/bin/bash\necho rebuilt\n")
      const { app, page } = await launcher(launch)(terminalDir("project"))
      try {
        await expect(trustPrompt(page)).toBeVisible({ timeout: 60_000 })
        // A click made by the page is no press on the page, so the notice goes as after a run.
        await page.evaluate((ms) => {
          const column = document.querySelector(".runbook-column")!
          const seen = new MutationObserver(() => {
            const dismiss = column.querySelector<HTMLElement>(".session-notice-dismiss")
            if (column.querySelector(".runbook > .trust") !== null || dismiss === null) return
            seen.disconnect()
            setTimeout(() => dismiss.click(), ms)
          })
          seen.observe(column, { childList: true, subtree: true })
        }, after)
        await trust(page)
        await expect(noticeOf(page)).toHaveCount(0)
        expect(await offItsPlace(blockOf(page, "build"))).toBeLessThanOrEqual(2)
      } finally {
        await app.close()
      }
    })

  test("lands on the step in its usual place when the notice grows during Next step", async ({
    launch,
  }) => {
    await fourStepsDone(launch)
    const { app, page } = await launcher(launch)(terminalDir("project"))
    try {
      await atStaging(page)
      await page.locator(".app-main").evaluate((pane) => (pane.scrollTop = 0))
      const next = page.getByRole("banner").getByRole("button", { name: /next step/i })
      await next.evaluate((button) => {
        const grow = () => {
          const notice = document.querySelector<HTMLElement>(".session-notice")!
          notice.style.paddingBlock = "3rem"
          document.body.dataset["grown"] = ""
        }
        button.addEventListener("click", () => setTimeout(grow, 150), { once: true })
      })
      await next.click()
      await expect(page.locator("body[data-grown]")).toHaveCount(1)
      expect(await offItsPlace(blockOf(page, "staging"))).toBeLessThanOrEqual(2)
    } finally {
      await app.close()
    }
  })

  test("lands on the step in its usual place when Files opens during Next step", async ({
    launch,
  }) => {
    await fourStepsDone(launch)
    const { app, page } = await launcher(launch)(terminalDir("project"))
    try {
      await atStaging(page)
      await noticeOf(page).getByRole("button", { name: "Dismiss" }).click()
      await expect(noticeOf(page)).toHaveCount(0)
      await page.locator(".app-main").evaluate((pane) => (pane.scrollTop = 0))
      const next = page.getByRole("banner").getByRole("button", { name: /next step/i })
      await next.evaluate((button) => {
        const open = () => document.querySelector<HTMLElement>(".header-files")!.click()
        button.addEventListener("click", () => setTimeout(open, 150), { once: true })
      })
      await next.click()
      await expect(page.locator(".header-files")).toHaveAttribute("data-shown", "")
      expect(await offItsPlace(blockOf(page, "staging"))).toBeLessThanOrEqual(2)
    } finally {
      await app.close()
    }
  })

  test("goes nowhere once trusted if another chapter was opened while it waited", async ({
    launch,
  }) => {
    const { folder } = await fourStepsDone(launch)
    fs.writeFileSync(path.join(folder, "build.sh"), "#!/bin/bash\necho rebuilt\n")
    const { app, page } = await launcher(launch)(terminalDir("project"))
    try {
      await expect(trustPrompt(page)).toBeVisible({ timeout: 60_000 })
      await nextChapter(page, "Build")
      await page.locator(".app-main").evaluate((pane) => (pane.scrollTop = 0))
      await trust(page)
      await expect(countOf(page)).toHaveText("3 of 6 steps done")
      await expect(position(page)).toContainText("Chapter 2 of 3")
      await expect(titleOf(page)).toHaveText(/^Resumed session /)
      await expect(blockOf(page, "build")).not.toBeFocused()
      expect(await scrolled(page)).toBe(0)
    } finally {
      await app.close()
    }
  })

  test("in instruction mode goes to the next step at once", async ({ launch }) => {
    const { folder } = await fourStepsDone(launch, async ({ page }) => {
      await page.getByRole("button", { name: "Menu" }).click()
      await page.getByRole("menuitemcheckbox", { name: /Instruction mode/i }).click()
      await expect(page.locator(".instruction-mode")).toBeVisible()
    })
    fs.writeFileSync(path.join(folder, "build.sh"), "#!/bin/bash\necho rebuilt\n")
    const { app, page } = await launcher(launch)(terminalDir("project"))
    try {
      await expect(blockOf(page, "build")).toBeFocused({ timeout: 60_000 })
      await expect(trustPrompt(page)).toHaveCount(0)
      await expect(titleOf(page)).toHaveText("Resumed at your next step")
    } finally {
      await app.close()
    }
  })

  test("lands under the chapter bar in the smallest window, and with its notice in the page at 200%", async ({
    launch,
  }) => {
    const { name } = await fourStepsDone(launch, ({ app, page }) =>
      sizeForNextStart(app, page, userDataDir, 1024, 600),
    )
    const first = await launcher(launch)(terminalDir("project"))
    try {
      const { page } = first
      await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(600)
      await expect(blockOf(page, "staging")).toBeFocused({ timeout: 60_000 })
      await expect(above(page).locator(".session-notice")).toBeVisible()
      await expect
        .poll(async () => {
          const { over, under } = await roomAround(page, "staging")
          return over >= 0 && (under >= 0 ? true : over < 20)
        })
        .toBe(true)
    } finally {
      await first.app.close()
    }

    const other = folderOf("other", titledRunbook(LOCAL, [["clone", "Clone it"]]))
    const { app, page } = await launcher(launch)(terminalDir("project"), [other])
    try {
      await expectRunbook(page, "Steps")
      await zoomTo200(app, page)
      const dialog = await openSessions(page)
      await sessionButton(dialog, name).click()
      await expect(blockOf(page, "staging")).toBeFocused({ timeout: 60_000 })
      await expect(blockOf(page, "staging")).toBeInViewport()
      await expect(page.locator(".app-main > .runbook-column-notice .session-notice")).toHaveCount(
        1,
      )
    } finally {
      await app.close()
    }
  })

  test("goes to what an agent asks about in a session that was behind, without taking the focus there", async ({
    launch,
    userDataDir: ownData,
  }) => {
    const folder = releaseRunbook()
    const other = folderOf("other", titledRunbook(LOCAL, [["clone", "Clone it"]]))
    const launched = await launch({
      args: [folder],
      env: { RUNBOOKS_TEST_AGENT_PORT: "0" },
      settings: { agentAccess: true },
    })
    const { app, page } = launched
    await expectRunbook(page, RELEASE)
    await run(page, "create")
    await openFileEvent(app, path.join(other, "runbook.mdx"))
    await expectRunbook(page, "Steps")

    const file = path.join(ownData, "agent-mcp.json")
    await expect.poll(() => fs.existsSync(file), { timeout: 10_000 }).toBe(true)
    const endpoint = JSON.parse(fs.readFileSync(file, "utf8"))
    const mcp = new Client({ name: "e2e", version: "0" })
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(endpoint.url), {
        requestInit: { headers: endpoint.headers },
      }),
    )
    try {
      const call = async (tool: string, args: Record<string, unknown> = {}) =>
        ((await mcp.callTool({ name: tool, arguments: args })).structuredContent as { result: any })
          .result
      const behind = (await call("list_sessions")).find(
        (each: { path: string }) => each.path === path.join(folder, "runbook.mdx"),
      )
      const asked = await call("run_block", { session: behind.session, block: "staging" })
      expect(asked._tag).toBe("AwaitingApproval")
      await clickMenuItem(app, ["File", "Close Runbook"])
      await expect(position(page)).toContainText("Chapter 3 of 3", { timeout: 60_000 })
      await expect(blockOf(page, "staging")).toBeInViewport()
      await expect(blockOf(page, "staging")).not.toBeFocused()
    } finally {
      await mcp.close()
    }
  })
})

test("choosing a session open behind shows it, its script still running, by Open Recent and Switch Session", async ({
  launch,
  userDataDir,
}, testInfo) => {
  const folderOf = (name: string) => {
    const folder = testInfo.outputPath(name)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(
      path.join(folder, "runbook.mdx"),
      `# ${name}\n\n<Command id="wait" path="wait.sh" />\n`,
    )
    fs.writeFileSync(path.join(folder, "wait.sh"), WAIT_SCRIPT)
    return folder
  }
  const local = folderOf("local-setup")
  const webhook = folderOf("webhook-key-rotation")
  const service = folderOf("new-service-launch")
  const agents = folderOf("agent-demo")
  const { app, page } = await launch({
    args: [local],
    env: { ...INSECURE_SESSION_KEY, RUNBOOKS_TEST_AGENT_PORT: "0" },
    settings: { agentAccess: true },
  })
  const shown = (name: string) =>
    expect(runbookHeading(page, name)).toBeVisible({ timeout: 60_000 })
  const sessionName = async () => {
    const name = page.getByTestId("session-name")
    await expect(name).toHaveText(/^[a-z]+-[a-z]+$/)
    return name.innerText()
  }
  const wait = blockOf(page, "wait")
  const stillRunning = async () => {
    await expect(wait.locator(".block-status")).toHaveText("Running...")
    await expect(wait.getByLabel("Log output", { exact: true })).toContainText("waiting")
  }

  await shown("local-setup")
  await trust(page)
  const localName = await sessionName()
  await wait.getByRole("button", { name: "Run", exact: true }).click()
  await stillRunning()
  await openFileEvent(app, path.join(webhook, "runbook.mdx"))
  await shown("webhook-key-rotation")
  const webhookName = await sessionName()
  await openFileEvent(app, path.join(service, "runbook.mdx"))
  await shown("new-service-launch")

  const recent = `local-setup (${localName})`
  await expect
    .poll(() =>
      readFromMain(
        app,
        ({ Menu }) =>
          Menu.getApplicationMenu()
            ?.getMenuItemById("open-recent")
            ?.submenu?.items.map(({ label }) => label),
        undefined,
      ),
    )
    .toContain(recent)
  await clickMenuItem(app, ["File", "Open Recent", recent])
  await shown("local-setup")
  await stillRunning()

  await openFileEvent(app, path.join(service, "runbook.mdx"))
  await shown("new-service-launch")
  const serviceName = await sessionName()

  const endpointFile = path.join(userDataDir, "agent-mcp.json")
  await expect.poll(() => fs.existsSync(endpointFile)).toBe(true)
  const endpoint = JSON.parse(fs.readFileSync(endpointFile, "utf8")) as {
    url: string
    headers: Record<string, string>
  }
  const agent = new Client({ name: "e2e", version: "0" })
  await agent.connect(
    new StreamableHTTPClientTransport(new URL(endpoint.url), {
      requestInit: { headers: endpoint.headers },
    }),
  )
  try {
    const opened = await agent.callTool({
      name: "open_session",
      arguments: { path: path.join(agents, "runbook.mdx") },
    })
    expect(opened.isError ?? false, JSON.stringify(opened.content)).toBe(false)

    const openSessions = async () => {
      await clickMenuItem(app, ["File", "Switch Session…"])
      const dialog = page.getByRole("dialog", { name: "Sessions" })
      await expect(dialog).toBeVisible()
      return dialog
    }
    let dialog = await openSessions()
    const row = (name: string) => dialog.locator(".sessions-row-open", { hasText: name })
    const agentRow = dialog.getByRole("button", { name: /Open in an AI agent/ })
    await expect(agentRow).toBeDisabled()
    await expect(row(serviceName)).toContainText("On screen")
    await expect(row(serviceName)).toBeDisabled()
    for (const name of [localName, webhookName]) {
      await expect(row(name)).toBeEnabled()
      await expect(row(name).locator(".sessions-badge")).toHaveCount(0)
    }

    const bin = (name: string) => dialog.getByRole("button", { name: `Delete ${name}` })
    const agentName = await dialog
      .locator(".sessions-row", { hasText: "Open in an AI agent" })
      .locator(".sessions-row-session")
      .innerText()
    for (const [name, title] of [
      [serviceName, "Switch to another session to delete this one"],
      [localName, "Switch to this session, then to another, to delete it"],
      [agentName, "An AI agent has this session open, so it can't be deleted"],
    ] as const) {
      await expect(bin(name)).toBeDisabled()
      await expect(bin(name)).toHaveAttribute("title", title)
      await bin(name).scrollIntoViewIfNeeded()
      // A title shows only if the pointer lands on the element that has it.
      expect(
        await bin(name).evaluate((button) => {
          const { x, y, width, height } = button.getBoundingClientRect()
          return button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
        }),
      ).toBe(true)
    }

    await row(localName).click()
    await shown("local-setup")
    await stillRunning()

    dialog = await openSessions()
    await row(webhookName).click()
    const confirm = page.getByRole("alertdialog")
    await expect(confirm).toContainText("Stop the running script?")
    await confirm.getByRole("button", { name: "Keep running" }).click()
    await expect(confirm).toHaveCount(0)
    await expect(row(localName)).toContainText("On screen")
    await page.keyboard.press("Escape")
    await shown("local-setup")
    await stillRunning()
  } finally {
    await agent.close()
    await app.close()
  }
})
