import fs from "node:fs"
import path from "node:path"
import { test } from "../fixtures.ts"
import { githubOnDisk } from "../github-on-disk.ts"
import { drawnIn, keepFirstPictures, keepWhatIsHeard, sayWhatIsDrawn } from "./drawn.ts"
import { walkEnvironment } from "./environment.ts"
import { askedOfOthers, standInForOthers } from "./others.ts"
import { keepPageWords } from "./page.ts"
import { WALKS } from "./show.ts"
import type { World } from "./walk.ts"

test.use({
  // It would be of the leg's end: the runner takes its own.
  screenshot: "off",
  // With a space, as macOS's Application Support has one.
  userDataDir: async ({ userDataDir }, use) => {
    const named = path.join(userDataDir, "user data")
    fs.mkdirSync(named)
    await use(named)
  },
})

for (const { entry, starting: ofLook, legs } of WALKS)
  for (const { leg, play } of legs)
    test(`${entry.feature}: ${leg.id}`, async ({ launch, userDataDir }, testInfo) => {
      const made = testInfo.outputPath("team", "runbook")
      for (const [file, text] of Object.entries(leg.files)) {
        fs.mkdirSync(path.dirname(path.join(made, file)), { recursive: true })
        fs.writeFileSync(path.join(made, file), text)
      }
      const folder = fs.realpathSync(made)
      const environment = {
        ...walkEnvironment(
          testInfo.outputPath("environment"),
          leg.github && githubOnDisk(testInfo).env,
        ),
        ...leg.environment,
      }
      const drew: string[] = []
      let loads = 0
      const opened = async (args: ReadonlyArray<string>) => {
        const { app, page } = await launch({
          args,
          environment,
          beforeStart: async (starting) => {
            await standInForOthers(starting)
            await starting.context().addInitScript(keepPageWords)
            await starting.context().addInitScript(sayWhatIsDrawn)
            await starting.context().addInitScript(keepWhatIsHeard)
            await starting.context().addInitScript(keepFirstPictures)
            starting.context().on("console", (message) => {
              const notice = drawnIn(message.text())
              if (notice !== undefined) drew.push(notice)
            })
            await ofLook?.(starting)
          },
        })
        page.setDefaultTimeout(5_000)
        await page.waitForLoadState("domcontentloaded")
        loads = 0
        page.on("domcontentloaded", () => loads++)
        return { app, page }
      }
      const world: World = {
        ...(await opened([folder, ...(leg.flags ?? [])])),
        folder,
        home: environment.HOME,
        userData: userDataDir,
        launch: opened,
        loads: () => loads,
        asked: () => askedOfOthers(world.app, folder),
        drawn: async () => drew.splice(0),
        sessions: [],
      }
      await play(world, testInfo)
    })
