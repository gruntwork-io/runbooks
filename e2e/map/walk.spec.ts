import fs from "node:fs"
import path from "node:path"
import { test } from "../fixtures.ts"
import { githubOnDisk } from "../github-on-disk.ts"
import { drawnIn, keepWhatIsHeard, sayWhatIsDrawn } from "./drawn.ts"
import { walkEnvironment } from "./environment.ts"
import { askedOfOthers, standInForOthers } from "./others.ts"
import { WALKS } from "./show.ts"
import type { World } from "./walk.ts"

// It would be of the leg's end: the runner takes its own.
test.use({ screenshot: "off" })

for (const { entry, legs } of WALKS)
  for (const { leg, play } of legs)
    test(`${entry.feature}: ${leg.id}`, async ({ launch }, testInfo) => {
      const made = testInfo.outputPath("team", "runbook")
      for (const [file, text] of Object.entries(leg.files)) {
        fs.mkdirSync(path.dirname(path.join(made, file)), { recursive: true })
        fs.writeFileSync(path.join(made, file), text)
      }
      const folder = fs.realpathSync(made)
      const environment = walkEnvironment(
        testInfo.outputPath("environment"),
        leg.github && githubOnDisk(testInfo).env,
      )
      const drew: string[] = []
      let loads = 0
      const opened = async (flags: ReadonlyArray<string>) => {
        const { app, page } = await launch({
          args: [folder, ...flags],
          environment,
          beforeStart: async (starting) => {
            await standInForOthers(starting)
            await starting.context().addInitScript(sayWhatIsDrawn)
            await starting.context().addInitScript(keepWhatIsHeard)
            starting.context().on("console", (message) => {
              const notice = drawnIn(message.text())
              if (notice !== undefined) drew.push(notice)
            })
          },
        })
        page.setDefaultTimeout(5_000)
        await page.waitForLoadState("domcontentloaded")
        loads = 0
        page.on("domcontentloaded", () => loads++)
        return { app, page }
      }
      const world: World = {
        ...(await opened(leg.flags ?? [])),
        folder,
        home: environment.HOME,
        launch: opened,
        loads: () => loads,
        asked: () => askedOfOthers(world.app, folder),
        drawn: async () => drew.splice(0),
        sessions: [],
      }
      await play(world, testInfo)
    })
