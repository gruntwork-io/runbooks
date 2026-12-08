/**
 * Sessions, end to end: the old app's electron/e2e/sessions.spec.ts as
 * baseline/behaviour-changes/e2e-sessions.patch rewrites it, for the
 * behaviour changes that a block's `cd` and `export` last only until its
 * script ends and that a script reads values from `env`, not from templates
 * (`runbookEnv`, `cd`, `scriptTemplates`), that <Finish> and <GitClone> name
 * themselves (`requiredTitle`), and that GitClone's local checkout is a
 * folder in the session's working folder, named relative to it
 * (`localCheckout`).
 *
 * The app is launched on a throwaway runbook and user data folder, quit,
 * and launched again. The session's folder and what its blocks left come
 * back. `runbooks` with no arguments resumes the session last launched from
 * that folder. File > Reset Session starts over. The runbook's next launch
 * after it was finished in its session starts over too. The Sessions dialog
 * switches between saved sessions and deletes one, to the trash
 * (RUNBOOKS_TEST_TRASH_DIR stands in for it).
 *
 * Its steps are today's, in the new window's words:
 * - a block is `#runbook-block-<id>`, its status `.block-status`, its run's
 *   log `getByLabel("Log output", { exact: true })` and its outputs `getByLabel("Outputs", { exact: true })`;
 * - a block that waits for another offers no Run, where today's disabled it,
 *   and so does a Finish with no final check once it is done
 *   (`TaskBlock.staysDone`);
 * - a submitted form is Done and offers Submit and Undo Submit, where
 *   today's hid Submit (`submitStays` in baseline/behaviour-changes.ts);
 * - a GitClone that used its checkout is Done and offers Stop using this
 *   repo, as today's does (blocks/git-clone/docs.mdx, What changed);
 * - a new session asks for trust again (finish.spec.ts), so each wait for
 *   the runbook trusts it if the app asks.
 *
 * Steps that use what other packages build (the Header menu, the
 * clipboard, the welcome screen's words) are today's. File > Open Runbook…
 * and View > Reload are clicked in the application menu, the native file
 * dialog made to pick the runbook, where today's spec sent the page
 * `file:open-runbook` and called `webContents.reload()`: this app's main
 * asks for the runbook itself (system/applicationMenu.ts), and its page
 * takes no such message.
 *
 * The user data folder has a space in its path, as macOS's "Application
 * Support" has: every session's folder, and so every script's $PWD, has
 * one. So each launch passes its own --user-data-dir, through
 * `defaultUserData`, which leaves out the fixture's.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { runInMain } from "./main-process.ts"
import {
  clickMenuItem,
  expect,
  type Launched,
  type LaunchOptions,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"

const RUNBOOK = `# Session runbook

<Command id="save" path="save.sh" />

<Command id="show" path="show.sh" />

<Command id="wait" path="wait.sh" />
`

// A script still running when the user switches sessions.
const WAIT_SCRIPT = `#!/bin/bash
echo waiting
sleep 60
`

// What a block leaves in its session: a file in the session's directory.
// Its `cd` lasts only until the script ends.
const SAVE_SCRIPT = `#!/bin/bash
mkdir -p work
echo from-first-run > work/saved
cd work
`

const SHOW_SCRIPT = `#!/bin/bash
echo "saved=$(cat work/saved 2>/dev/null || echo unset)"
echo "pwd=$PWD"
`

// A form, a script that reads it and publishes an output, and a script that
// reads that output.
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

/** Lets Linux's hardcoded key encrypt, where there is no secret service (saved-sessions.spec.ts). */
const INSECURE_KEY = { RUNBOOKS_TEST_INSECURE_SESSION_KEY: "1" }

/** A block of the runbook the window shows. */
const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

test.describe("Saved sessions", () => {
  let tmpDir: string
  let runbookDir: string
  let userDataDir: string
  /** Where each session gets its own directory. */
  let sessionDirs: string
  /** Stands in for the OS trash (RUNBOOKS_TEST_TRASH_DIR, packages/app-main/src/sessions/trash.ts). */
  let trashDir: string

  test.beforeEach(({}, testInfo) => {
    // realpath: the output folder may be under a symlink, and a script's $PWD is not.
    const made = testInfo.outputPath("sessions")
    fs.mkdirSync(made, { recursive: true })
    tmpDir = fs.realpathSync(made)
    runbookDir = path.join(tmpDir, "runbook")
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

  /** A directory to run the app from, as a terminal's working directory. */
  function terminalDir(name: string): string {
    const dir = path.join(tmpDir, name)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  /** Launches from `cwd` with `args` after the app's own, on the user data folder with a space. */
  function launcher(launch: (options: LaunchOptions) => Promise<Launched>) {
    return (cwd: string, args: string[] = [], env: Record<string, string> = {}) =>
      launch({
        defaultUserData: {
          env: { RUNBOOKS_TEST_TRASH_DIR: trashDir, ...INSECURE_KEY, ...env },
        },
        args: [`--user-data-dir=${userDataDir}`, ...args],
        cwd,
      })
  }

  /**
   * Waits for the runbook to render, and trusts it if the app asks. The
   * window draws the runbook before it has read its session, and the trust
   * prompt in the same render as the blocks' statuses once it has
   * (trustPrompt.tsx, live.ts): whether it asks is known once a block has
   * a status.
   */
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

  /**
   * The directory a script's `pwd=` line in `log` names, once the line is
   * there: the log view reads the run's log apart from the block's status
   * (logs/runLog.ts), so a block can show Done before its last lines.
   */
  async function pwdIn(log: Locator): Promise<string> {
    await expect(log).toHaveText(/^pwd=.+$/m)
    const pwd = /^pwd=(.*)$/m.exec(await log.innerText())?.[1]
    if (pwd === undefined) throw new Error("The log has no pwd= line.")
    return pwd
  }

  /** Runs the `show` block and gives the directory its script ran in. */
  async function showSession(page: Page, saved: string): Promise<string> {
    const block = await run(page, "show")
    const log = block.getByLabel("Log output", { exact: true })
    await expect(log).toHaveText(new RegExp(`^saved=${saved}$`, "m"))
    return pwdIn(log)
  }

  /** The session name the window shows. */
  async function sessionName(page: Page): Promise<string> {
    const name = page.getByTestId("session-name")
    await expect(name).toHaveText(/^[a-z]+-[a-z]+$/)
    return name.innerText()
  }

  /** Opens the Sessions dialog from the header's menu. */
  async function openSessions(page: Page) {
    await page.getByRole("button", { name: "Menu" }).click()
    await page.getByRole("menuitem", { name: "Switch Session…" }).click()
    const dialog = page.getByRole("dialog", { name: "Sessions" })
    await expect(dialog).toBeVisible()
    return dialog
  }

  /** A session's row in the Sessions dialog, which switches to it. */
  function sessionButton(dialog: Locator, name: string) {
    return dialog.getByRole("button", { name: new RegExp(`^${name}`) })
  }

  /** File > Reset Session, the application menu's item. */
  async function resetFromMenu(launched: Launched) {
    await runInMain(
      launched.app,
      ({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById("reset-session")
        if (!item) throw new Error("no Reset Session menu item")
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
      // The session's name, the runbook's (its folder's: it has no title) and the app's.
      await expect(first.page).toHaveTitle(`${name} - runbook - Gruntwork Runbooks`)
      await expect(first.page.getByText(/^Resumed session/)).toHaveCount(0)
      sessionDir = await showSession(first.page, "unset")
      expect(path.dirname(sessionDir)).toBe(sessionDirs)
      // The folder button next to the name copies that directory.
      await first.page.getByRole("button", { name: "Copy session directory" }).click()
      await expect(first.page.getByRole("tooltip")).toHaveText("Session directory copied")
      expect(await first.app.evaluate(({ clipboard }) => clipboard.readText())).toBe(sessionDir)
      // The directory is named after the session's id, a version 7 UUID.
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
      await expect(second.page.getByText(`Resumed session ${name}`)).toBeVisible()
      await second.page.getByRole("button", { name: "Dismiss" }).click()
      // What the first run's block wrote is back, and scripts still start in
      // the session's directory: its `cd` did not carry over.
      expect(await showSession(second.page, "from-first-run")).toBe(sessionDir)
    } finally {
      await second.app.close()
    }
    // The runbook's folder got nothing but what the test put there.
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

    // No session was launched from this directory.
    const elsewhere = await launchApp(terminalDir("elsewhere"))
    try {
      await expect(elsewhere.page.getByText("Open a runbook to get started.")).toBeVisible({
        timeout: 60_000,
      })
    } finally {
      await elsewhere.app.close()
    }

    // The home directory is where a desktop launcher starts the app: a launch
    // from there has no directory of its own and resumes the latest session.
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

      await first.page.getByTestId("session-name").click()
      await expect(field).toBeFocused()
      // Typed over the selected name, and lowercased as it is typed.
      await first.page.keyboard.type("Prod Deploy")
      await expect(field).toHaveValue("prod deploy")
      await first.page.keyboard.press("Enter")
      await expect(first.page.getByRole("alert")).toContainText(
        "Use lowercase letters, digits and hyphens",
      )

      await field.fill("prod-deploy")
      await first.page.keyboard.press("Enter")
      await expect(first.page.getByTestId("session-name")).toHaveText("prod-deploy")
      await expect(first.page).toHaveTitle("prod-deploy - runbook - Gruntwork Runbooks")

      // The header menu's item opens the field too, and the field gets the
      // focus the closing menu would otherwise take back.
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
      // A rename changes what the session is called, not where it lives.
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
      // Nothing has published the output the second script reads.
      await expect(reply.getByRole("button", { name: "Run", exact: true })).toBeDisabled()

      await greetingField(first.page).fill("bonjour")
      await blockOf(first.page, "config").getByRole("button", { name: "Submit" }).click()
      // The Submit renews greet's next run: a Run of the one drawn before it is refused.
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
      // The form has what was typed, and is still submitted.
      await expect(greetingField(second.page)).toHaveValue("bonjour")
      const config = blockOf(second.page, "config")
      await expect(config.locator(".block-status")).toHaveText("Done")
      await expect(config.getByRole("button", { name: "Undo Submit" })).toBeVisible()
      await expect(config.getByRole("button", { name: "Submit", exact: true })).toBeVisible()

      // The script shows as run, with its log and its output. A log the
      // window finds already written stays closed until opened, as today's.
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

      // The script that reads the output runs without the first running again.
      const reply = await run(second.page, "reply")
      await expect(reply.getByLabel("Log output", { exact: true })).toContainText(
        "reply to bonjour",
      )

      await resetFromMenu(second)

      // A reset session has no history: the form and the scripts start over. It is a new
      // session, so it has no trust either, as today's trust banner starts over with one.
      await expect(greetingField(second.page)).toHaveValue("hello")
      const replyAgain = blockOf(second.page, "reply")
      await expect(second.page.getByRole("region", { name: "Trust this runbook" })).toBeVisible()
      await expect(greet).toHaveAttribute("data-status", "Blocked")
      await expect(greet.locator(".block-blockers")).toHaveText(
        "Waiting for you to trust this runbook.",
      )
      await expect(replyAgain).toHaveAttribute("data-status", "Blocked")
      await expect(replyAgain.locator(".block-blockers")).toContainText(
        "Waiting for you to trust this runbook.",
      )
      await expect(replyAgain.locator(".block-blockers li")).toHaveText([
        "greet to run successfully",
      ])

      // Trusted again, greet is ready, not done (today's spec checks it shows no success):
      // a person's run takes the form's starting values, as today's does. reply still
      // waits for greet's output.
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
    // A repository outside the session, with one commit, which a Command
    // checks out in the session's working folder: a local checkout is a
    // folder there, named relative to it.
    const repo = path.join(tmpDir, "origin")
    fs.mkdirSync(repo)
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env: {
          ...process.env,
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

    /** The checkout, in the session's working folder. */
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
      // The checkout is still in use, and its outputs are there for the next block.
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
      // Its outputs went with it.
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
        "This session was working on main, and the blocks that follow expect it. Run git checkout main in the repository, or clone again.",
      )
      // The run stays: the block is done, and its outputs are there for the next block.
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

  test("File > Reset Session starts over in a new directory, and is what the next launch resumes", async ({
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

      // The title bar shows the session that replaced the first one.
      await expect(first.page.getByTestId("session-name")).not.toHaveText(firstName)
      secondName = await sessionName(first.page)

      // The blocks start over: the earlier run's output is gone.
      await expect(blockOf(first.page, "show").getByText("saved=from-first-run")).toHaveCount(0)
      await expectRunbook(first.page)
      secondDir = await showSession(first.page, "unset")
      expect(path.dirname(secondDir)).toBe(sessionDirs)
      expect(secondDir).not.toBe(firstDir)
      // The session it replaced keeps its directory.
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

      // Back to the first session: its directory and what was written there come back.
      let dialog = await openSessions(page)
      await expect(sessionButton(dialog, secondName)).toBeDisabled()
      await sessionButton(dialog, firstName).click()
      await expect(page.getByTestId("session-name")).toHaveText(firstName)
      expect(await showSession(page, "from-first-run")).toBe(firstDir)

      // A running script makes the switch ask first.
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

      // Delete the first session: it leaves the list, and its directory goes to the trash.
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

      // The Sessions dialog has the session as finished.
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
      await expect(second.page.getByText(`New session ${newName}`)).toBeVisible()
      await expect(
        second.page.getByText(`You finished this runbook in session ${finishedName} (`),
      ).toBeVisible()
      // The blocks start over, in the new session's own directory: the Finish is ready to run again.
      await expect(finishBlock(second.page)).toHaveAttribute("data-status", "Idle")
      expect(await showSession(second.page, "unset")).not.toBe(finishedDir)

      // Back to the finished session from the notice: its blocks are as they were left.
      await second.page.getByRole("button", { name: "Switch session…", exact: true }).click()
      const dialog = second.page.getByRole("dialog", { name: "Sessions" })
      await expect(sessionButton(dialog, finishedName)).toContainText("Finished")
      await sessionButton(dialog, finishedName).click()
      await expect(second.page.getByTestId("session-name")).toHaveText(finishedName)
      await expect(second.page.getByText(`Resumed session ${finishedName}`)).toBeVisible()
      await expect(second.page.getByText(/You finished this runbook in it/)).toBeVisible()
      const finish = finishBlock(second.page)
      await expect(finish.locator(".block-status")).toHaveText("Done")
      await expect(finish.getByText("Next: tell your team.")).toBeVisible()
      // It offers what it can do: a reset, and no Finish, which would do nothing.
      await expect(finish.getByRole("button", { name: "Reset", exact: true })).toBeVisible()
      await expect(finish.getByRole("button", { name: "Finish", exact: true })).toBeDisabled()
    } finally {
      await second.app.close()
    }

    // Going back to look at the finished session doesn't make it what the
    // next launch replaces: that launch continues the session started since.
    const third = await launchApp(terminalDir("project"), [runbookDir])
    try {
      await expectRunbook(third.page)
      expect(await sessionName(third.page)).toBe(newName)
      await expect(third.page.getByText(`Resumed session ${newName}`)).toBeVisible()
    } finally {
      await third.app.close()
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
      // File > Open Runbook… of another runbook. The native file dialog can't
      // be driven: make it pick that runbook.
      await runInMain(
        app,
        ({ dialog }, dir) => {
          dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as never
        },
        historyDir,
      )
      await clickMenuItem(app, ["File", "Open Runbook…"])
      await expect(historyHeading(page)).toBeVisible({ timeout: 60_000 })
      await expectRunbook(page, "History runbook")
      const name = await sessionName(page)
      await run(page, "greet")

      // The page loads again, so what it shows next is the reloaded page's.
      const reloaded = page.waitForEvent("domcontentloaded")
      await clickMenuItem(app, ["View", "Reload"])
      await reloaded

      await expect(historyHeading(page)).toBeVisible({ timeout: 60_000 })
      await expect(page.getByRole("heading", { name: "Session runbook" })).toHaveCount(0)
      expect(await sessionName(page)).toBe(name)
      // The session's history is back: the script that ran shows its run.
      await expect(blockOf(page, "greet").locator(".block-status")).toHaveText("Done")
    } finally {
      await app.close()
    }
  })
})
