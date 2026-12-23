import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { call } from "./bridge.ts"
import {
  clickMenuItem,
  dialogPicks,
  dialogShown,
  expect,
  INSECURE_SESSION_KEY,
  openFileEvent,
  runbookHeading,
  test,
} from "./fixtures.ts"
import { githubOnDisk } from "./github-on-disk.ts"
import { readFromMain, runInMain } from "./main-process.ts"

const REFUSED =
  "This isn't a runbook. A runbook is a .mdx or .md file, or a folder that has a runbook.mdx."

const PICKER_FILTERS = [{ name: "Runbook files", extensions: ["mdx", "md"] }]

function write(testInfo: TestInfo, file: string, text: string): string {
  const at = testInfo.outputPath(file)
  fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.writeFileSync(at, text)
  return at
}

const welcome = (page: Page) => page.getByRole("heading", { name: "Open a runbook" })

const notOpened = (page: Page, what: string) =>
  page.getByRole("alert", { name: `Runbooks could not open ${what}` })

async function dropFile(page: Page, file: string): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  const data = { items: [], files: [file], dragOperationsMask: 1 }
  for (const type of ["dragEnter", "dragOver", "drop"] as const)
    await cdp.send("Input.dispatchDragEvent", { type, x: 400, y: 300, data })
  await cdp.detach()
}

async function recordBoxes(app: ElectronApplication): Promise<() => Promise<string[]>> {
  await runInMain(
    app,
    ({ dialog }) => {
      const boxes: string[] = []
      Object.assign(globalThis, { boxes })
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const { message, detail } = args.at(-1) as Electron.MessageBoxOptions
        boxes.push(`${message}\n${detail}`)
        return { response: 0, checkboxChecked: false }
      }) as never
    },
    undefined,
  )
  return () =>
    readFromMain(app, () => [...(Reflect.get(globalThis, "boxes") as string[])], undefined)
}

async function savedPaths(page: Page): Promise<ReadonlyArray<string>> {
  const exit = (await call(page, "saved", "ListSavedSessions")) as {
    readonly _tag: string
    readonly value: { readonly sessions: ReadonlyArray<{ readonly path: string }> }
  }
  expect(exit, JSON.stringify(exit)).toMatchObject({ _tag: "Success" })
  return exit.value.sessions.map((session) => session.path)
}

const openRunbook = (app: ElectronApplication) => clickMenuItem(app, ["File", "Open Runbook…"])

test.describe("files that aren't runbooks", () => {
  test("are refused in a box while the app runs, the runbook shown stays, and no session is saved", async ({
    launch,
    launchAgain,
  }, testInfo) => {
    const shown = write(testInfo, "local-setup/runbook.mdx", "# Local setup\n")
    const todo = write(testInfo, "chores/todo.txt", "# Todo\n")
    const { app, page } = await launch({ args: [shown], env: INSECURE_SESSION_KEY })
    await expect(runbookHeading(page, "Local setup")).toBeVisible()
    const boxes = await recordBoxes(app)
    const box = `Runbooks could not open ${todo}\n${REFUSED}`

    await openFileEvent(app, todo)
    await expect.poll(boxes).toEqual([box])
    const second = await launchAgain(["open", "todo.txt"], { cwd: path.dirname(todo) })
    expect(second.code, second.output).toBe(0)
    await expect.poll(boxes).toEqual([box, box])
    await dropFile(page, todo)
    await expect.poll(boxes).toEqual([box, box, box])

    await dialogPicks(app, shown)
    await openRunbook(app)
    await expect
      .poll(() => dialogShown(app))
      .toEqual([expect.objectContaining({ filters: PICKER_FILTERS })])

    await expect(runbookHeading(page, "Local setup")).toBeVisible()
    expect(await savedPaths(page)).toEqual([shown])
  })

  test("that the app is started with are refused over the start screen", async ({
    launch,
  }, testInfo) => {
    const todo = write(testInfo, "chores/todo.txt", "# Todo\n")
    const byArgument = await launch({ args: ["open", todo], env: INSECURE_SESSION_KEY })
    await expect(welcome(byArgument.page)).toBeVisible()
    await expect(notOpened(byArgument.page, todo)).toContainText(REFUSED)
    expect(await savedPaths(byArgument.page)).toEqual([])
    await byArgument.app.close()

    const byEvent = await launch({
      env: INSECURE_SESSION_KEY,
      beforeStart: (app) => openFileEvent(app, todo),
    })
    await expect(welcome(byEvent.page)).toBeVisible()
    await expect(notOpened(byEvent.page, todo)).toContainText(REFUSED)
    await expect(byEvent.page.getByRole("region", { name: "Recent sessions" })).toHaveCount(0)
    expect(await savedPaths(byEvent.page)).toEqual([])
  })

  test("leave a .MD file and a folder with a runbook.mdx opening, each way", async ({
    launch,
    launchAgain,
  }, testInfo) => {
    const notes = write(testInfo, "notes/NOTES.MD", "# Capital notes\n")
    const folder = path.dirname(write(testInfo, "deploy/runbook.mdx", "# Folder runbook\n"))
    const started = await launch({ args: [notes] })
    await expect(runbookHeading(started.page, "Capital notes")).toBeVisible()
    await started.app.close()

    const cold = await launch({ beforeStart: (app) => openFileEvent(app, notes) })
    await expect(runbookHeading(cold.page, "Capital notes")).toBeVisible()
    await cold.app.close()

    const { app, page } = await launch({ args: [folder] })
    await expect(runbookHeading(page, "Folder runbook")).toBeVisible()
    const boxes = await recordBoxes(app)
    const ways: ReadonlyArray<(target: string) => Promise<unknown>> = [
      (target) => dropFile(page, target),
      (target) => openFileEvent(app, target),
      async (target) => {
        const second = await launchAgain([target])
        expect(second.code, second.output).toBe(0)
      },
      async (target) => {
        await dialogPicks(app, target)
        await openRunbook(app)
      },
    ]
    for (const open of ways) {
      await open(notes)
      await expect(runbookHeading(page, "Capital notes")).toBeVisible()
      await open(folder)
      await expect(runbookHeading(page, "Folder runbook")).toBeVisible()
    }
    expect(await boxes()).toEqual([])
  })

  test("from a URL are refused once downloaded, in the dialog or over the start screen, and the download is deleted", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { env } = githubOnDisk(testInfo, { "todo.txt": "# Todo\n" })
    const url = "https://github.com/acme/runbooks/blob/main/todo.txt"
    const clones = path.join(userDataDir, "v1", "clones")

    const { app, page } = await launch({ env })
    await expect(welcome(page)).toBeVisible()
    await clickMenuItem(app, ["File", "Open from URL…"])
    const dialog = page.getByRole("dialog", { name: "Open from URL" })
    await dialog.getByRole("textbox").fill(url)
    await page.keyboard.press("Enter")
    await expect(dialog.getByRole("alert")).toHaveText(REFUSED)
    expect(fs.readdirSync(clones)).toEqual([])
    await app.close()

    const started = await launch({ env, args: [url] })
    await expect(welcome(started.page)).toBeVisible()
    await expect(notOpened(started.page, url)).toContainText(REFUSED)
    expect(fs.readdirSync(clones)).toEqual([])
    expect(await savedPaths(started.page)).toEqual([])
  })

  test("that a session was saved from still open: at the start, after Reload and Reset, from Recent sessions, Open Recent and Switch Session", async ({
    launch,
  }, testInfo) => {
    const todo = write(testInfo, "chores/todo.txt", "# Water the plants\n")
    const other = write(testInfo, "other/runbook.mdx", "# Other runbook\n")
    const from = testInfo.outputPath("chores")
    const options = { env: INSECURE_SESSION_KEY, cwd: from }
    const old = await launch(options)
    await expect(welcome(old.page)).toBeVisible()
    await call(old.page, "old", "LaunchRunbook", {
      path: todo,
      launchedFrom: from,
      watch: "notice",
    })
    expect(await savedPaths(old.page)).toEqual([todo])
    await old.app.close()

    const { app, page } = await launch(options)
    const saved = runbookHeading(page, "Water the plants")
    await expect(saved).toBeVisible()
    const name = await page.getByTestId("session-name").innerText()
    await clickMenuItem(app, ["View", "Reload"])
    await expect(saved).toBeVisible()

    await clickMenuItem(app, ["File", "Close Runbook"])
    await page.getByRole("region", { name: "Recent sessions" }).getByRole("button").click()
    await expect(saved).toBeVisible()
    await expect(page.getByTestId("session-name")).toHaveText(name)

    await dialogPicks(app, other)
    const switchAway = async () => {
      await openRunbook(app)
      await expect(runbookHeading(page, "Other runbook")).toBeVisible()
    }
    await switchAway()
    await clickMenuItem(app, ["File", "Open Recent", `todo.txt (${name})`])
    await expect(saved).toBeVisible()

    await switchAway()
    await clickMenuItem(app, ["File", "Switch Session…"])
    const sessions = page.getByRole("dialog", { name: "Sessions" })
    await sessions.getByRole("button", { name: new RegExp(`^${name}`) }).click()
    await expect(saved).toBeVisible()

    await runInMain(
      app,
      ({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("reset-session")?.click(),
      undefined,
    )
    await expect(page.getByTestId("session-name")).not.toHaveText(name)
    await expect(saved).toBeVisible()
  })
})
