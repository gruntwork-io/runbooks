import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { readFromMain, runInMain } from "./main-process.ts"
import { call } from "./bridge.ts"
import { expect, expectCleanRunbook, test } from "./fixtures.ts"

const RUNBOOK_FOLDER = path.resolve(
  import.meta.dirname,
  "..",
  "blocks",
  "command",
  "testdata",
  "end-to-end",
)

const RUNBOOKS = path.join(import.meta.dirname, "runbooks")
const WALK = path.join(RUNBOOKS, "walk")

async function openSessions(
  page: Page,
): Promise<ReadonlyArray<{ readonly session: string; readonly path: string }>> {
  const exit = (await call(page, "list", "ListSessions")) as {
    readonly value: ReadonlyArray<{ readonly session: string; readonly path: string }>
  }
  return exit.value
}

async function openRunbooks(page: Page): Promise<ReadonlyArray<string>> {
  return (await openSessions(page)).map((session) => session.path)
}

/** The event macOS emits when Finder opens a file with the app; a click in Finder shows only in a packaged app. */
async function openFileEvent(app: ElectronApplication, file: string): Promise<void> {
  await runInMain(
    app,
    ({ app: electron }, opened) => {
      const event = new Event("open-file", { cancelable: true })
      electron.emit("open-file", event, opened)
      const earlier: unknown = Reflect.get(globalThis, "openFilePrevented")
      Object.assign(globalThis, {
        openFilePrevented: [...(Array.isArray(earlier) ? earlier : []), event.defaultPrevented],
      })
    },
    file,
  )
}

function openFilesPrevented(app: ElectronApplication): Promise<ReadonlyArray<boolean>> {
  return readFromMain(
    app,
    () => Reflect.get(globalThis, "openFilePrevented") as ReadonlyArray<boolean>,
    undefined,
  )
}

async function watchFocus(app: ElectronApplication): Promise<() => Promise<number>> {
  await runInMain(
    app,
    ({ BrowserWindow }) => {
      const [appWindow] = BrowserWindow.getAllWindows()
      if (!appWindow) throw new Error("the app has no window")
      const focused: string[] = []
      Object.assign(globalThis, { focused })
      const focus = appWindow.focus.bind(appWindow)
      appWindow.focus = () => {
        focused.push("focus")
        focus()
      }
    },
    undefined,
  )
  return () =>
    readFromMain(
      app,
      () => (Reflect.get(globalThis, "focused") as ReadonlyArray<string>).length,
      undefined,
    )
}

interface GitHubOnDisk {
  readonly env: Readonly<Record<string, string>>
  readonly token: string
}

function githubOnDisk(testInfo: TestInfo): GitHubOnDisk {
  const root = testInfo.outputPath("github")
  const remotes = path.join(root, "remotes")
  const repo = path.join(remotes, "acme", "runbooks.git")
  fs.mkdirSync(path.join(repo, "walk"), { recursive: true })
  fs.copyFileSync(path.join(WALK, "runbook.mdx"), path.join(repo, "walk", "runbook.mdx"))
  const home = path.join(root, "home")
  fs.mkdirSync(home)
  const gitconfig = path.join(root, "gitconfig")
  fs.writeFileSync(gitconfig, `[url "file://${remotes}/"]\n\tinsteadOf = https://github.com/\n`)
  // Built at runtime so secret scanners don't flag the fixture.
  const token = ["e2e", "not", "a", "real", "token"].join("-")
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GH_CONFIG_DIR: path.join(home, ".config", "gh"),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GH_HOST: "github.com",
    GITHUB_TOKEN: token,
    GH_TOKEN: token,
  }
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.email=e2e@example.com",
        "-c",
        "user.name=E2E",
        "-c",
        "commit.gpgsign=false",
      ].concat(args),
      { cwd: repo, stdio: "pipe", env: { ...process.env, ...env } },
    )
  git("init", "-b", "main")
  git("add", ".")
  git("commit", "-m", "The walk runbook")
  return { env, token }
}

function leftInClones(userDataDir: string): string[] {
  const clones = path.join(userDataDir, "v1", "clones")
  return fs.existsSync(clones) ? fs.readdirSync(clones) : []
}

test.describe("launching the app", () => {
  test(
    "with no runbook, shows a welcome screen that says how to open one, with today's Open Runbook, Open from URL and Install buttons",
    { tag: "@packaged" },
    async ({ launch }) => {
      const { page } = await launch()
      const welcome = page.getByRole("region", { name: "Open a runbook" })
      await expect(welcome.getByRole("img", { name: "Gruntwork Runbooks" })).toBeVisible()
      await expect(welcome).toContainText(/Runbooks v\d+\.\d+\.\d+/)
      const logo = await welcome.getByRole("img", { name: "Gruntwork Runbooks" }).boundingBox()
      const version = await welcome.getByText(/^Runbooks v/).boundingBox()
      const height = await page.evaluate(() => window.innerHeight)
      if (logo === null || version === null) throw new Error("The welcome screen is not laid out.")
      const middle = (logo.y + version.y + version.height) / 2
      expect(Math.abs(middle - (height - 80) / 2)).toBeLessThan(4)
      await expect(welcome.getByRole("button")).toHaveText([
        /^Open Runbook/,
        /^Open from URL/,
        /^Install command line tool/,
      ])
      expect(await openRunbooks(page)).toEqual([])
    },
  )

  test(
    "with a runbook file's path, opens that runbook",
    { tag: "@packaged" },
    async ({ launch }) => {
      const runbook = path.join(WALK, "runbook.mdx")
      const { page } = await launch({ args: [runbook] })
      await expectCleanRunbook(page)
      await expect(page.getByTestId("runbook-name")).toHaveText("Walk the document")
      expect(await openRunbooks(page)).toEqual([runbook])
    },
  )

  test(
    "with a relative path, opens the runbook in the folder it names from where it started",
    { tag: "@packaged" },
    async ({ launch }) => {
      const { page } = await launch({ args: ["walk"], cwd: RUNBOOKS })
      await expect(page.getByTestId("runbook-name")).toHaveText("Walk the document")
      expect(await openRunbooks(page)).toEqual([path.join(WALK, "runbook.mdx")])
    },
  )

  test("with a path to nothing, says so in the window over the welcome screen, and on its standard error", async ({
    launch,
  }) => {
    const missing = path.join(RUNBOOKS, "missing")
    const { page, output } = await launch({ args: [missing] })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    const notice = page.getByRole("alert", { name: `Runbooks could not open ${missing}` })
    await expect(notice).toContainText("There is no file or folder there.")
    await expect
      .poll(output)
      .toContain(`Runbooks could not open ${missing}: there is no file or folder there.`)
    expect(await openRunbooks(page)).toEqual([])
    await notice.getByRole("button", { name: "Dismiss" }).click()
    await expect(notice).toBeHidden()
    await page.reload()
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    await expect(page.getByRole("alert")).toHaveCount(0)
  })

  test("with a GitHub URL, clones the repository into its user data folder and shows the runbook", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { env } = githubOnDisk(testInfo)
    const { page } = await launch({
      env,
      args: ["https://github.com/acme/runbooks/tree/main/walk"],
    })
    await expect(page.getByTestId("runbook-name")).toHaveText("Walk the document")
    const [clone] = leftInClones(userDataDir)
    expect(await openRunbooks(page)).toEqual([
      path.join(userDataDir, "v1", "clones", String(clone), "runbooks", "walk", "runbook.mdx"),
    ])
  })

  // Specs that read main's output run unpackaged only: a packaged launch has no start gate, so a no-secret assertion would pass on nothing; output() and mainOutput() throw instead.
  test(
    "hands a spec none of main's output once packaged, whose launch can't hear all of it: output() throws",
    { tag: "@packaged-only" },
    async ({ launch }) => {
      const { output } = await launch()
      expect(() => output()).toThrow("A packaged launch has no start gate")
    },
  )

  test(
    "hands a spec none of main's own writes once packaged, whose launch has no start gate to keep them: mainOutput() rejects",
    { tag: "@packaged-only" },
    async ({ launch }) => {
      const { mainOutput } = await launch()
      await expect(mainOutput()).rejects.toThrow("A packaged launch has no start gate")
    },
  )

  // Chromium's processes share main's standard error, so lines of theirs can land between two of main's.
  test("gives main's own writes without a line another process wrote between them, which output() has", async ({
    launch,
  }) => {
    const { app, output, mainOutput } = await launch()
    const id = randomUUID()
    const lines = {
      first: `wiring first ${id}`,
      foreign: `wiring foreign ${id}`,
      second: `wiring second ${id}`,
    }
    await runInMain(
      app,
      (_electron, { first, foreign, second }) => {
        const { spawnSync } = process.getBuiltinModule("node:child_process")
        process.stderr.write(`${first}\n`)
        spawnSync("sh", ["-c", 'echo "$0" >&2', foreign], { stdio: "inherit" })
        process.stderr.write(`${second}\n`)
      },
      lines,
    )
    // Other lines, Chromium's, may be in the pipe too, so the three are in order, not one after another.
    await expect
      .poll(output)
      .toMatch(
        new RegExp(`${lines.first}\\n[\\s\\S]*${lines.foreign}\\n[\\s\\S]*${lines.second}\\n`),
      )
    const own = await mainOutput()
    expect(own).toContain(`${lines.first}\n${lines.second}\n`)
    expect(own).not.toContain(lines.foreign)
  })

  test("with a URL that can't be cloned, says why in one line without its credentials, and in the window over the welcome screen", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { env, token } = githubOnDisk(testInfo)
    // Built at runtime so secret scanners don't flag the fixture.
    const password = ["e2e", "pass", "word"].join("-")
    const { page, output } = await launch({
      env,
      args: [`https://someone:${password}@github.com/acme/missing/tree/main/walk`],
    })
    await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
    await expect
      .poll(output)
      .toContain(
        "Runbooks could not open https://github.com/acme/missing/tree/main/walk: authentication failed for github.com/acme/missing (token may be invalid or expired): verify GITHUB_TOKEN, check that the repository exists, or re-run: gh auth login\n",
      )
    expect(
      output()
        .split("\n")
        .filter((line) => line.startsWith("Runbooks could not open")),
    ).toHaveLength(1)
    expect(output()).not.toContain(password)
    expect(output()).not.toContain(token)
    const notice = page.getByRole("alert", {
      name: "Runbooks could not open https://github.com/acme/missing/tree/main/walk",
    })
    await expect(notice).toContainText("Authentication failed for github.com/acme/missing")
    expect(await page.content()).not.toContain(password)
    expect(await page.content()).not.toContain(token)
    expect(await openRunbooks(page)).toEqual([])
    expect(leftInClones(userDataDir)).toEqual([])
  })

  test("removes the clones an earlier run left when it starts, and its own when it quits", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { env } = githubOnDisk(testInfo)
    const left = path.join(userDataDir, "v1", "clones", "left-by-a-crash", "runbooks")
    fs.mkdirSync(left, { recursive: true })
    fs.writeFileSync(path.join(left, "runbook.mdx"), "# Left behind\n")

    const { app, page } = await launch({
      env,
      args: ["https://github.com/acme/runbooks/tree/main/walk"],
    })
    await expect(page.getByTestId("runbook-name")).toHaveText("Walk the document")
    const cloned = leftInClones(userDataDir)
    expect(cloned).toHaveLength(1)
    expect(cloned).not.toContain("left-by-a-crash")

    await app.close()
    expect(fs.existsSync(path.join(userDataDir, "v1", "clones"))).toBe(false)
  })

  test(
    "again with a runbook's path, from another folder, shows that runbook in the first window",
    { tag: "@packaged" },
    async ({ launch, launchAgain }) => {
      const { app, page } = await launch({ args: [RUNBOOK_FOLDER] })
      await expect(page.getByTestId("runbook-name")).toHaveText("end-to-end")

      const second = await launchAgain(["walk"], { cwd: RUNBOOKS })

      expect(second.code, second.output).toBe(0)
      await expect(page.getByTestId("runbook-name")).toHaveText("Walk the document")
      expect(app.windows()).toHaveLength(1)
      expect(await openRunbooks(page)).toEqual([
        path.join(RUNBOOK_FOLDER, "runbook.mdx"),
        path.join(WALK, "runbook.mdx"),
      ])
    },
  )

  test("given a file by an open-file event, shows that runbook in the window and keeps the one it showed open", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [RUNBOOK_FOLDER] })
    await expect(page.getByTestId("runbook-name")).toHaveText("end-to-end")
    const walk = path.join(WALK, "runbook.mdx")
    const focused = await watchFocus(app)

    await openFileEvent(app, walk)

    await expect(page.getByTestId("runbook-name")).toHaveText("Walk the document")
    expect(app.windows()).toHaveLength(1)
    expect(await openRunbooks(page)).toEqual([path.join(RUNBOOK_FOLDER, "runbook.mdx"), walk])
    expect(await openFilesPrevented(app)).toEqual([true])
    await expect.poll(focused).toBe(1)
  })

  test("given a file by an open-file event before the app is ready, as macOS does when a double-click starts it, opens that runbook in place of the session the start would resume", async ({
    launch,
  }, testInfo) => {
    const endToEnd = path.join(RUNBOOK_FOLDER, "runbook.mdx")
    const walk = path.join(WALK, "runbook.mdx")
    const from = testInfo.outputPath("from")
    fs.mkdirSync(from, { recursive: true })
    // Sessions are saved with Linux's hardcoded key where it has no secret service.
    const options = { env: { RUNBOOKS_TEST_INSECURE_SESSION_KEY: "1" }, cwd: from }
    const first = await launch({ ...options, args: [RUNBOOK_FOLDER] })
    await expect(first.page.getByTestId("runbook-name")).toHaveText("end-to-end")
    await first.app.close()

    const resumed = await launch(options)
    await expect(resumed.page.getByTestId("runbook-name")).toHaveText("end-to-end")
    expect(await openRunbooks(resumed.page)).toEqual([endToEnd])
    await resumed.app.close()

    let prevented: ReadonlyArray<boolean> = []
    const started = await launch({
      ...options,
      beforeStart: async (app) => {
        await openFileEvent(app, walk)
        prevented = await openFilesPrevented(app)
      },
    })
    await expect(started.page.getByTestId("runbook-name")).toHaveText("Walk the document")
    expect(await openRunbooks(started.page)).toEqual([walk])
    expect(prevented).toEqual([true])
  })

  test("given the file of a runbook that is open already but not shown by an open-file event, shows that runbook's session again, and opens no other", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [RUNBOOK_FOLDER] })
    const endToEnd = path.join(RUNBOOK_FOLDER, "runbook.mdx")
    const walk = path.join(WALK, "runbook.mdx")
    const [firstSession] = await openSessions(page)
    await openFileEvent(app, walk)
    await expect(page.getByTestId("runbook-name")).toHaveText("Walk the document")

    await openFileEvent(app, endToEnd)

    await expect(page.getByTestId("runbook-name")).toHaveText("end-to-end")
    const sessions = await openSessions(page)
    expect(sessions.map(({ path: file }) => file)).toEqual([walk, endToEnd])
    expect(sessions[1]?.session).toBe(firstSession?.session)
  })

  test(
    "again with the path of the runbook the window shows, keeps its session and opens no other",
    { tag: "@packaged" },
    async ({ launch, launchAgain }) => {
      const { page } = await launch({ args: [RUNBOOK_FOLDER] })
      await expect(page.getByTestId("runbook-name")).toHaveText("end-to-end")
      const before = await openSessions(page)

      const second = await launchAgain([RUNBOOK_FOLDER])

      expect(second.code, second.output).toBe(0)
      await expect(page.getByTestId("runbook-name")).toHaveText("end-to-end")
      expect(await openSessions(page)).toEqual(before)
    },
  )

  test(
    "again with no runbook focuses the first window and opens nothing",
    { tag: "@packaged" },
    async ({ launch, launchAgain }) => {
      const { app, page } = await launch()
      const focused = await watchFocus(app)

      const second = await launchAgain([])

      expect(second.code, second.output).toBe(0)
      await expect.poll(focused).toBe(1)
      expect(app.windows()).toHaveLength(1)
      expect(await openRunbooks(page)).toEqual([])
    },
  )
})
