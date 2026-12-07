/**
 * Saved sessions, end to end: the app keeps each session in the sessions
 * database in its user data folder (v1/sessions/db/sessions.db,
 * packages/app-main/src/engine.ts), encrypted with Electron's safeStorage
 * (packages/app-main/src/sessionCipher.ts), and resumes it when it opens
 * the runbook again.
 *
 * Every launch passes --use-mock-keychain (fixtures.ts), so on macOS each
 * launch has the mock Keychain's key, the same one. Linux CI has no secret
 * service, so safeStorage has only the key Chromium hardcodes, which the
 * app takes only when RUNBOOKS_TEST_INSECURE_SESSION_KEY=1 asks.
 *
 * Today's app keeps its saved sessions in `v0` in the same folder, which this
 * app never reads: a packaged app removes it when it starts, and an app that
 * isn't packaged leaves it (packages/app-main/src/system/todaysSessions.ts).
 *
 * What the window says of a resumed session, and the Sessions dialog that
 * switches between saved sessions, are sessions.spec.ts's, ported from
 * today's electron/e2e/sessions.spec.ts.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"
import { readFromMain } from "./main-process.ts"

/** Inputs' test runbook: `config` is a form whose required Name starts empty. */
const RUNBOOK = path.join(import.meta.dirname, "..", "blocks", "inputs", "testdata", "end-to-end")

/** Lets Linux's hardcoded key encrypt, where there is no secret service. Other platforms ignore it. */
const INSECURE_KEY = { RUNBOOKS_TEST_INSECURE_SESSION_KEY: "1" }

test.describe("Saved sessions", () => {
  test("a value typed into a trusted runbook's form is back once the app closes and opens it again", async ({
    launch,
  }) => {
    const first = await launch({ args: [RUNBOOK], env: INSECURE_KEY })
    await expectCleanRunbook(first.page)
    await trust(first.page)
    const typed = first.page.locator("#runbook-block-config")
    await typed.getByRole("textbox", { name: "Name" }).fill("web")
    // Ready once the engine has the required Name, which it saves as it takes it.
    await expect(typed).toHaveAttribute("data-status", "Idle")
    await first.app.close()

    const { page } = await launch({ args: [RUNBOOK], env: INSECURE_KEY })
    const config = page.locator("#runbook-block-config")
    await expect(config.getByRole("textbox", { name: "Name" })).toHaveValue("web")
    await expect(config).toHaveAttribute("data-status", "Idle")
    // Trusted, as it was left: no prompt.
    await expect(page.getByRole("region", { name: "Trust this runbook" })).toHaveCount(0)
  })

  test("a sessions.db the app cannot use: the runbook still opens and runs, main's output names the file, and it is left as it was", async ({
    launch,
    userDataDir,
  }) => {
    const file = path.join(userDataDir, "v1", "sessions", "db", "sessions.db")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const garbage = "not a database\n".repeat(512)
    fs.writeFileSync(file, garbage)

    const { app, page, output } = await launch({ args: [RUNBOOK] })
    await trust(page)
    const config = page.locator("#runbook-block-config")
    await config.getByRole("textbox", { name: "Name" }).fill("web")
    await config.getByRole("button", { name: "Submit" }).click()
    await expect(config).toHaveAttribute("data-status", "Done")
    await expect(config).toHaveAttribute("data-outcome", "success")
    const deploy = page.locator("#runbook-block-deploy")
    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")
    expect(output()).toContain(
      `The sessions database ${file} cannot be used, so sessions are not kept after this run`,
    )
    await app.close()
    expect(fs.readFileSync(file, "utf8")).toBe(garbage)
  })

  /** What today's app (0.35 and earlier) keeps in `v0` in the user data folder, and a folder beside it that only starts with its name. */
  function writeTodaysSessions(userDataDir: string): {
    readonly v0: string
    readonly beside: string
  } {
    const v0 = path.join(userDataDir, "v0")
    fs.mkdirSync(path.join(v0, "sessions", "dirs", "s-1"), { recursive: true })
    fs.mkdirSync(path.join(v0, "sessions", "db"), { recursive: true })
    fs.writeFileSync(path.join(v0, "sessions", "db", "sessions.db"), "sqlite")
    fs.writeFileSync(path.join(v0, "sessions", "dirs", "s-1", "values.tfvars"), "a = 1\n")
    const beside = path.join(userDataDir, "v0-backup")
    fs.mkdirSync(beside)
    fs.writeFileSync(path.join(beside, "kept.txt"), "kept\n")
    return { v0, beside }
  }

  /** What `writeTodaysSessions` wrote, read back: it is all there. */
  function expectTodaysSessionsKept(v0: string): void {
    expect(fs.readFileSync(path.join(v0, "sessions", "db", "sessions.db"), "utf8")).toBe("sqlite")
    expect(fs.readFileSync(path.join(v0, "sessions", "dirs", "s-1", "values.tfvars"), "utf8")).toBe(
      "a = 1\n",
    )
  }

  // Not packaged, as every other launch of these specs, as a developer runs it
  // on a machine whose v0 belongs to the release they still use.
  test("leaves the folder today's app keeps its sessions in, v0, as it was when the app isn't packaged", async ({
    launch,
    userDataDir,
  }) => {
    const { v0 } = writeTodaysSessions(userDataDir)

    const { page } = await launch({ args: [RUNBOOK] })
    await expectCleanRunbook(page)
    // Past the page's first load, which is when a packaged app removes it.
    await page.waitForTimeout(1_000)

    expectTodaysSessionsKept(v0)
  })

  // Electron answers `app.isPackaged` true for an app started from a file when
  // ELECTRON_FORCE_IS_PACKAGED is set, whatever the app is. A developer or an
  // agent with it set, on a machine whose v0 belongs to the release they still
  // use, runs an app that isn't packaged.
  test("leaves v0 as it was when the app isn't packaged but its environment says it is", async ({
    launch,
    userDataDir,
  }) => {
    const { v0 } = writeTodaysSessions(userDataDir)

    const { app, page } = await launch({
      args: [RUNBOOK],
      env: { ELECTRON_FORCE_IS_PACKAGED: "true" },
    })
    await expectCleanRunbook(page)
    // The premise: the environment alone makes Electron say it is packaged.
    expect(
      await readFromMain(app, ({ app: electronApp }) => electronApp.isPackaged, undefined),
    ).toBe(true)
    // Past the page's first load, which is when a packaged app removes it.
    await page.waitForTimeout(1_000)

    expectTodaysSessionsKept(v0)
  })

  test(
    "removes the folder today's app keeps its sessions in, v0, when it starts packaged, and nothing beside it",
    { tag: "@packaged-only" },
    async ({ launch, userDataDir }) => {
      const { v0, beside } = writeTodaysSessions(userDataDir)

      const { page } = await launch()
      await expect(page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()

      await expect.poll(() => fs.existsSync(v0)).toBe(false)
      expect(fs.readFileSync(path.join(beside, "kept.txt"), "utf8")).toBe("kept\n")
    },
  )
})
