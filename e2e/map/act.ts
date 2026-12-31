import fs from "node:fs"
import path from "node:path"
import { expect, type Locator, type Page } from "@playwright/test"
import {
  clickMenuItem,
  dialogPicks,
  openFileEvent,
  panelText,
  sizeWindow,
  zoomTo200,
} from "../fixtures.ts"
import { seenAs } from "../seenAs.ts"
import { quitLeaving } from "../window-state.ts"
import type { Do, Leg, On, Seen } from "./entry.ts"
import type { World } from "./walk.ts"

const within = ({ page, sessions }: World, { step, session }: On): Page | Locator => {
  if (session === undefined)
    return step === undefined ? page : page.locator(`#runbook-block-${step}`)
  const id = sessions[Number(session) - 1]?.id
  if (id === undefined) throw new Error(`No session ${session} was seen yet.`)
  return page.locator(`[data-session="${id}"]`)
}

const located = (world: World, on: On) =>
  within(world, on).getByRole(
    on.role,
    on.more !== undefined
      ? { name: new RegExp(`^${on.name}`, "u") }
      : on.role === "button"
        ? seenAs(on.name)
        : { name: on.name, exact: true },
  )

/** Waited for first: Playwright scrolls as it tries to click what is off, and a focus on it is lost. */
const onceOn = async (world: World, on: On): Promise<Locator> => {
  const it = located(world, on)
  await expect(it).toBeEnabled()
  return it
}

const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true })

const line = (page: Page, text: string) => panelText(page.locator(".app-main"), text)

/** From where the heading is to just under the chapter bar. */
const upTo = (page: Page, name: string): Promise<number> =>
  heading(page, name).evaluate(
    (it) =>
      it.getBoundingClientRect().top -
      (document.querySelector(".page-bar")?.getBoundingClientRect().bottom ?? 0) -
      8,
  )

/** Runs in the page. The browser starts to scroll a frame after the wheel turns, and may take many. */
async function atRest(pane: Element): Promise<void> {
  const frame = () => new Promise(requestAnimationFrame)
  await frame()
  for (let was = NaN; was !== pane.scrollTop;) {
    was = pane.scrollTop
    await frame()
    await frame()
  }
}

async function actOnce(world: World, leg: Leg<Seen>, each: Do): Promise<void> {
  const { app, page, folder, home } = world
  switch (each.do) {
    case "launch":
      Object.assign(world, await world.launch([folder, ...(each.flags ?? [])]))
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
      return (await onceOn(world, each.on)).click()
    case "focus":
      return (await onceOn(world, each.on)).focus()
    case "type":
      return each.into === undefined
        ? page.keyboard.type(each.text)
        : (await onceOn(world, each.into)).pressSequentially(each.text)
    case "scroll":
      return (each.line === undefined ? heading : line)(page, each.to).evaluate(async (it) => {
        // Waits a frame before it scrolls.
        await new Promise(requestAnimationFrame)
        it.scrollIntoView({ block: "start", behavior: "instant" })
      })
    case "wheel":
      await page.locator(".app-main").hover()
      await page.mouse.wheel(0, "to" in each ? await upTo(page, each.to) : each.by)
      return page.locator(".app-main").evaluate(atRest)
    case "resize":
      return sizeWindow(app, page, each.width, each.height)
    case "restart":
      await quitLeaving(app, each.width, each.height)
      Object.assign(world, await world.launch([]))
      return expect
        .poll(() => world.page.evaluate(() => [innerWidth, innerHeight]))
        .toEqual([each.width, each.height])
    case "zoom":
      return zoomTo200(app, page)
    case "save": {
      const text = leg.texts[each.as]
      if (text === undefined) throw new Error(`Leg ${leg.id} has no text "${each.as}".`)
      const at = path.join(folder, each.file)
      if (each.replacing === undefined) return fs.writeFileSync(at, text)
      fs.writeFileSync(`${at}.new`, text)
      return fs.renameSync(`${at}.new`, at)
    }
    case "move":
      return fs.renameSync(path.join(folder, each.file), path.join(folder, each.to))
    case "pick":
      return dialogPicks(app, path.join(folder, each.file))
    case "open":
      return openFileEvent(app, path.join(folder, each.file))
    case "end":
      return fs.writeFileSync(path.join(home, "ended"), "")
  }
}

export async function act(world: World, leg: Leg<Seen>, does: ReadonlyArray<Do>): Promise<void> {
  for (const each of does) await actOnce(world, leg, each)
}
