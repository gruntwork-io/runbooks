import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { clickMenuItem, dialogPicks, sizeWindow } from "../fixtures.ts"
import type { Do, Leg, On, Seen } from "./entry.ts"
import type { World } from "./walk.ts"

const located = (page: Page, { role, name, step }: On) =>
  (step === undefined ? page : page.locator(`#runbook-block-${step}`)).getByRole(role, {
    name,
    exact: true,
  })

async function actOnce(world: World, leg: Leg<Seen>, each: Do): Promise<void> {
  const { app, page, folder } = world
  switch (each.do) {
    case "launch":
      Object.assign(world, await world.launch(each.flags ?? []))
      return
    case "quit":
      return app.close()
    case "menu":
      for (let at = 0; at < (each.times ?? 1); at++)
        await clickMenuItem(app, [each.menu, each.item])
      return
    case "key":
      return page.keyboard.press(each.keys)
    case "hold":
      for (let at = 0; at <= each.repeats; at++) await page.keyboard.down(each.keys)
      return
    case "release":
      return page.keyboard.up(each.keys)
    case "click":
      return located(page, each.on).click()
    case "focus":
      return located(page, each.on).focus()
    case "type":
      return each.into === undefined
        ? page.keyboard.type(each.text)
        : located(page, each.into).pressSequentially(each.text)
    case "scroll":
      return page.getByRole("heading", { name: each.to, exact: true }).evaluate(async (heading) => {
        // The app puts a new chapter in its place twice, the second time a frame later.
        await new Promise(requestAnimationFrame)
        heading.scrollIntoView({ block: "start", behavior: "instant" })
      })
    case "resize":
      return sizeWindow(app, page, each.width, each.height)
    case "save": {
      const text = leg.texts[each.as]
      if (text === undefined) throw new Error(`Leg ${leg.id} has no text "${each.as}".`)
      return fs.writeFileSync(path.join(folder, each.file), text)
    }
    case "move":
      return fs.renameSync(path.join(folder, each.file), path.join(folder, each.to))
    case "pick":
      return dialogPicks(app, path.join(folder, each.file))
  }
}

export async function act(world: World, leg: Leg<Seen>, does: ReadonlyArray<Do>): Promise<void> {
  for (const each of does) await actOnce(world, leg, each)
}
