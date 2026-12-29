import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication } from "@playwright/test"
import { expect, expectCleanRunbook, test } from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"

const RUNBOOK = path.join(import.meta.dirname, "..", "blocks", "inputs", "testdata", "end-to-end")

test.describe("Saved sessions", () => {
  function writeV0Sessions(userDataDir: string) {
    const v0 = path.join(userDataDir, "v0")
    const dirs = path.join(v0, "sessions", "dirs")
    const credentials = path.join(v0, "sessions", "credentials")
    const kept = {
      [path.join(v0, "sessions", "db", "sessions.db")]: "sqlite",
      [path.join(dirs, "s-1", "values.tfvars")]: "a = 1\n",
      [path.join(userDataDir, "v0-backup", "kept.txt")]: "kept\n",
    }
    const signIn = path.join(credentials, "s-1", "azure", "msal_token_cache.json")
    for (const [file, content] of Object.entries({ ...kept, [signIn]: "{}" })) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
    }
    return { dirs, credentials, signIn, kept }
  }

  function expectKept(kept: Readonly<Record<string, string>>): void {
    for (const [file, content] of Object.entries(kept))
      expect(fs.readFileSync(file, "utf8")).toBe(content)
  }

  async function answerMessageBoxes(app: ElectronApplication): Promise<void> {
    await runInMain(
      app,
      ({ dialog, shell }) => {
        const shown: unknown[] = []
        const openedPaths: string[] = []
        Object.assign(globalThis, { shownBoxes: shown, openedPaths })
        dialog.showMessageBox = (async (...args: unknown[]) => {
          shown.push(args.at(-1))
          return { response: 0, checkboxChecked: false }
        }) as never
        shell.openPath = async (folder) => {
          openedPaths.push(folder)
          return ""
        }
      },
      undefined,
    )
  }

  const shownBoxes = (app: ElectronApplication) =>
    readFromMain(app, () => Reflect.get(globalThis, "shownBoxes") as unknown, undefined)

  const openedPaths = (app: ElectronApplication) =>
    readFromMain(app, () => Reflect.get(globalThis, "openedPaths") as unknown, undefined)

  // Electron answers `app.isPackaged` true for an app started from a file when ELECTRON_FORCE_IS_PACKAGED is set.
  test("leaves v0 as it was when the app isn't packaged but its environment says it is", async ({
    launch,
    userDataDir,
  }) => {
    const { signIn, kept } = writeV0Sessions(userDataDir)

    const { app, page } = await launch({
      args: [RUNBOOK],
      env: { ELECTRON_FORCE_IS_PACKAGED: "true" },
      beforeStart: answerMessageBoxes,
    })
    await expectCleanRunbook(page)
    expect(
      await readFromMain(app, ({ app: electronApp }) => electronApp.isPackaged, undefined),
    ).toBe(true)
    // Past the page's first load, which is when a packaged app deletes the sign-ins.
    await page.waitForTimeout(1_000)

    expectKept({ ...kept, [signIn]: "{}" })
    expect(await shownBoxes(app)).toEqual([])
  })

  test(
    "keeps the sessions 0.35 saved in v0 when it starts packaged, deletes their sign-ins, and says once where they are",
    { tag: "@packaged-only" },
    async ({ launch, userDataDir }) => {
      const { dirs, credentials, signIn, kept } = writeV0Sessions(userDataDir)
      const answerInTime = async (app: ElectronApplication) => {
        await answerMessageBoxes(app)
        expect(
          fs.existsSync(credentials),
          "the dialog was replaced before the app could show one",
        ).toBe(true)
      }

      const first = await launch({ atLaunch: answerInTime })
      await expect(first.page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()

      await expect.poll(() => openedPaths(first.app)).toEqual([dirs])
      expect(await shownBoxes(first.app)).toEqual([
        expect.objectContaining({ detail: expect.stringContaining(dirs) }),
      ])
      expect(fs.existsSync(credentials)).toBe(false)
      expectKept(kept)
      await first.app.close()

      fs.mkdirSync(path.dirname(signIn), { recursive: true })
      fs.writeFileSync(signIn, "{}")
      const second = await launch({ atLaunch: answerInTime })
      await expect(second.page.getByRole("heading", { name: "Open a runbook" })).toBeVisible()
      await expect.poll(() => fs.existsSync(credentials)).toBe(false)
      // Past the delete, which is when the message would show.
      await second.page.waitForTimeout(1_000)
      expect(await shownBoxes(second.app)).toEqual([])
      expectKept(kept)
    },
  )
})
