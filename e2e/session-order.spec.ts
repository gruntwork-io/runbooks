import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ElectronApplication, Page } from "@playwright/test"
import {
  clickMenuItem,
  expect,
  INSECURE_SESSION_KEY,
  type Launched,
  type LaunchOptions,
  openFileEvent,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"
import { readFromMain } from "./main-process.ts"

const SCRIPTS = {
  "generate.sh": `#!/bin/bash
echo generated > "$GENERATED_FILES/kept.txt"
`,
}

const NOWHERE = path.parse(process.cwd()).root

let folder: string
test.beforeEach(({}, testInfo) => {
  const made = testInfo.outputPath("session-order")
  fs.mkdirSync(made, { recursive: true })
  folder = fs.realpathSync(made)
})

function runbook(name: string): string {
  const at = path.join(folder, name)
  fs.mkdirSync(at)
  fs.writeFileSync(
    path.join(at, "runbook.mdx"),
    `# ${name}\n\n<Command id="generate" path="generate.sh" />\n`,
  )
  for (const [file, script] of Object.entries(SCRIPTS))
    fs.writeFileSync(path.join(at, file), script)
  return path.join(at, "runbook.mdx")
}

type Launch = (options?: LaunchOptions) => Promise<Launched>

const started = (
  launch: Launch,
  args: string[] = [],
  cwd = NOWHERE,
  env: Record<string, string> = {},
) => launch({ args, cwd, env: { ...INSECURE_SESSION_KEY, ...env } })

const shown = (page: Page, name: string) =>
  expect(runbookHeading(page, name)).toBeVisible({ timeout: 60_000 })

const sessionName = async (page: Page) => {
  const name = page.getByTestId("session-name")
  await expect(name).toHaveText(/^[a-z]+-[a-z]+$/)
  return name.innerText()
}

const block = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

async function generate(page: Page) {
  await block(page, "generate").getByRole("button", { name: "Run", exact: true }).click()
  await expect(block(page, "generate").locator(".block-status")).toHaveText("Done")
}

const recentMenu = (app: ElectronApplication) =>
  readFromMain(
    app,
    ({ Menu }) =>
      Menu.getApplicationMenu()
        ?.getMenuItemById("open-recent")
        ?.submenu?.items.map(({ label }) => label),
    undefined,
  )

test.describe("the session a restart comes back to", () => {
  const localThenService = async (launch: Launch) => {
    const local = runbook("local-setup")
    const service = runbook("new-service-launch")
    const launched = await started(launch, [local])
    const { app, page } = launched
    await shown(page, "local-setup")
    await trust(page)
    await generate(page)
    await openFileEvent(app, service)
    await shown(page, "new-service-launch")
    return launched
  }

  const restartShows = async (launch: Launch, app: ElectronApplication, name: string) => {
    await app.close()
    const home = path.join(folder, "home")
    fs.mkdirSync(home)
    const again = await started(launch, [], home, { HOME: home, USERPROFILE: home })
    await shown(again.page, name)
  }

  test("is the one opened second from the file manager, which was on screen", async ({
    launch,
  }) => {
    const { app } = await localThenService(launch)
    await restartShows(launch, app, "new-service-launch")
  })
})

const startScreenRows = (page: Page) =>
  page.getByRole("region", { name: "Recent sessions" }).getByRole("button")

/** A session the menu lists as `title (name)`, as its row on the start screen reads. */
const asRow = (listed: string) => new RegExp(`^${listed.replace(" (", ".*").replace(")", "$")}`)

test.describe("a delete that stops halfway", () => {
  const closedSession = async (launch: Launch) => {
    const trash = path.join(folder, "trash")
    fs.mkdirSync(trash)
    const launched = await launch({
      args: [runbook("local-setup")],
      cwd: NOWHERE,
      env: { ...INSECURE_SESSION_KEY, RUNBOOKS_TEST_TRASH_DIR: trash },
    })
    const { app, page } = launched
    await shown(page, "local-setup")
    await trust(page)
    await generate(page)
    const name = await sessionName(page)
    await clickMenuItem(app, ["File", "Close Runbook"])
    const recent = startScreenRows(page)
    const listed = `local-setup (${name})`
    await expect(recent).toHaveText([asRow(listed)])

    const dialog = page.getByRole("dialog", { name: "Sessions" })
    const openSessions = () => clickMenuItem(app, ["File", "Switch Session…"])
    const remove = async () => {
      await dialog.getByRole("button", { name: `Delete ${name}` }).click()
      await dialog.getByRole("button", { name: "Delete", exact: true }).click()
    }
    const listedEverywhere = async () => {
      await expect(dialog.getByRole("button", { name: `Delete ${name}` })).toBeEnabled()
      await page.keyboard.press("Escape")
      await expect(recent).toHaveText([asRow(listed)])
      await expect.poll(() => recentMenu(app)).toEqual([listed])
      await openSessions()
      await expect(dialog.getByRole("button", { name: `Delete ${name}` })).toBeEnabled()
    }
    const gone = async () => {
      await expect(dialog.getByText("No saved sessions yet.")).toBeVisible()
      await expect(recent).toHaveCount(0)
      await expect.poll(() => recentMenu(app)).toEqual(["No Recent Sessions"])
    }
    return { ...launched, name, dialog, openSessions, remove, listedEverywhere, gone }
  }

  const trashName = process.platform === "win32" ? "the Recycle Bin" : "the Trash"

  test("says so when the database is locked, keeps the session, and deletes it once it isn't", async ({
    launch,
    userDataDir,
  }) => {
    const session = await closedSession(launch)
    const { page, name, dialog } = session
    const database = new DatabaseSync(path.join(userDataDir, "v1", "sessions", "db", "sessions.db"))
    try {
      database.exec("BEGIN IMMEDIATE")
      await session.openSessions()
      await session.remove()
      await expect(dialog.getByRole("alert")).toHaveText(
        `${name}'s files are in ${trashName}, but the session couldn't be deleted, so it is still listed. Delete it again.`,
      )
      await session.listedEverywhere()
    } finally {
      database.close()
    }

    await dialog.locator(".sessions-row-open", { hasText: name }).click()
    await shown(page, "local-setup")
    await expect(block(page, "generate").locator(".block-status")).toHaveText("Done")
    await clickMenuItem(session.app, ["File", "Close Runbook"])
    await expect(page.getByRole("region", { name: "Recent sessions" })).toBeVisible()

    await session.openSessions()
    await session.remove()
    await session.gone()
  })

  test("names the state folder it couldn't delete and why, and deletes it once it can", async ({
    launch,
    userDataDir,
  }) => {
    const session = await closedSession(launch)
    const { name, dialog } = session
    const sessions = path.join(userDataDir, "v1", "sessions")
    const [id = ""] = fs.readdirSync(path.join(sessions, "dirs"))
    const state = path.join(sessions, "state", id)
    const locked = path.join(state, "locked")
    fs.mkdirSync(locked, { recursive: true })
    fs.writeFileSync(path.join(locked, "kept.txt"), "kept\n")
    fs.chmodSync(locked, 0o500)
    try {
      await session.openSessions()
      await session.remove()
      const said = dialog.getByRole("alert")
      await expect(said).toContainText(
        `${name}'s files are in ${trashName}, but its folder ${state}, which may hold sign-in files, couldn't be deleted: EACCES`,
      )
      await expect(said).toContainText("The session is still listed. Delete it again.")
      await session.listedEverywhere()
    } finally {
      fs.chmodSync(locked, 0o700)
    }

    await session.remove()
    await session.gone()
    expect(fs.existsSync(state)).toBe(false)
  })
})
