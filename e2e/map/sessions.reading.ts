import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { ElectronApplication, Page } from "@playwright/test"
import type { SavedSessions, SessionView } from "@runbooks/core/protocol"
import { readFromMain } from "../main-process.ts"
import { type Kept, REST, stepBegins } from "./drawn.ts"
import { ask, ranIn, sessionShown } from "./readings.ts"
import type { SessionsLook } from "./sessions.entry.ts"
import type { Reading, World } from "./walk.ts"

/** Runs in the page, so it names nothing outside itself. It looks once the page is at rest. */
async function seenOnPage(rest: typeof REST) {
  const kept: Kept = Reflect.get(globalThis, "walkKept")
  const FRAME = "section.block-frame"
  const TASK = `${FRAME}[data-class=task]`
  const isSeen = (element: Element | null | undefined) =>
    element?.checkVisibility({ visibilityProperty: true }) === true
  const all = (selector: string, within: ParentNode = document) =>
    [...within.querySelectorAll<HTMLElement>(selector)].filter(isSeen)
  const one = (selector: string, within: ParentNode = document) => all(selector, within)[0]
  const text = (element: Element | null | undefined) =>
    (element?.textContent ?? "").replace(/\s+/gu, " ").trim()
  const RUN = /^Run( again)?$/u
  const idOf = (step: Element) => step.id.replace("runbook-block-", "")
  const barBottom = (pane: Element) =>
    one(".page-bar")?.getBoundingClientRect().bottom ?? pane.getBoundingClientRect().top
  const nameOf = (element: Element): string => {
    const step = element.closest(FRAME)
    if (element === step) return `step ${idOf(step)}`
    const labelled = element instanceof HTMLInputElement ? element.labels?.[0] : undefined
    const name =
      element.getAttribute("aria-label") ??
      (text(labelled ?? element) || element.getAttribute("placeholder") || "an empty place")
    return step === null ? name : `${name} in step ${idOf(step)}`
  }

  const placeOf = (): { words: string; element?: Element; top: number } => {
    const pane = one(".app-main")
    if (pane === undefined || one(".runbook-body", pane) === undefined)
      return { words: "none", top: 0 }
    if (pane.scrollTop === 0) return { words: "the top", top: 0 }
    const topOf = (element: Element) => element.getBoundingClientRect().top
    const was = kept.was
    if (was !== undefined && isSeen(was.element) && Math.abs(topOf(was.element) - was.top) <= 1) {
      const name = was.element.matches(FRAME) ? nameOf(was.element) : text(was.element)
      return { words: `${name}, where it stood`, element: was.element, top: topOf(was.element) }
    }
    const bar = barBottom(pane)
    const step = document.activeElement
    if (step !== null && step.matches(FRAME)) {
      const box = step.getBoundingClientRect()
      const over = box.top - bar
      const under = pane.getBoundingClientRect().bottom - box.bottom
      const stands =
        over >= -1 && under >= -1
          ? Math.abs(over - under) < 80
            ? "whole, in the middle"
            : "whole under the bar"
          : box.height > pane.getBoundingClientRect().bottom - bar && over >= -1 && over <= 20
            ? "its top under the bar"
            : undefined
      if (stands !== undefined)
        return { words: `${nameOf(step)}, ${stands}`, element: step, top: box.top }
    }
    const heading = all(".runbook-body :is(h1, h2, h3)", pane).find((each) => {
      const gap = Math.round(topOf(each) - bar)
      return gap >= 0 && gap <= 16
    })
    if (heading !== undefined)
      return { words: `${text(heading)}, under the bar`, element: heading, top: topOf(heading) }
    const atEnd = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1
    return { words: atEnd ? "the end" : "between", top: 0 }
  }

  const focusOf = () => {
    const active = document.activeElement
    if (active === null || active === document.body) return "nothing"
    const status = active.closest<HTMLElement>(FRAME)?.dataset["status"]
    if (RUN.test(text(active)) && status === "Done") return "nothing"
    const pane = active.closest(".app-main")
    if (pane === null) return nameOf(active)
    const box = active.getBoundingClientRect()
    const out = box.bottom <= barBottom(pane) || box.top >= pane.getBoundingClientRect().bottom
    return `${nameOf(active)}${out ? ", out of view" : ""}`
  }

  const noticeOf = (notice: HTMLElement) => [
    notice.closest(".app-main") === null ? "above the page" : "in the page",
    text(one(".session-notice-title", notice)),
    ...all(".session-notice-text > p:not(.session-notice-title)", notice).map(text),
    ...all("li", notice).map(text),
    `buttons: ${all("button", notice).map(nameOf).join(", ")}`,
  ]

  const popups = () => all("[role=dialog], [role=alertdialog], [role=menu]")

  const openOf = (popup: Element) => {
    const labels = popup.getAttribute("aria-labelledby")?.split(" ") ?? []
    const label =
      popup.getAttribute("aria-label") ??
      labels.map((id) => text(document.getElementById(id))).join(" ")
    return `${popup.getAttribute("role")} ${label}`
  }

  const listedRow = (row: HTMLElement) => {
    const open = row.querySelector<HTMLButtonElement>(".sessions-row-open")
    const bin = row.querySelector<HTMLButtonElement>(".sessions-icon")
    return `${row.dataset["session"]}: ${[
      text(row.querySelector(".sessions-row-name > span")),
      ...all(".sessions-badge", row).map(text),
      text(row.querySelector(".sessions-row-used")),
      open?.disabled === true ? "can't be chosen" : "can be chosen",
      `bin ${bin?.disabled === true ? "off" : "on"}: ${bin?.title}`,
    ].join("; ")}`
  }

  const sideways = () =>
    [...document.querySelectorAll<HTMLElement>("*")]
      .filter(
        (each) =>
          each.scrollWidth > each.clientWidth &&
          // The window scrolls though its overflow says "visible".
          (each === document.documentElement ||
            (each.closest("pre") === null &&
              /auto|scroll/u.test(getComputedStyle(each).overflowX))),
      )
      .map((each) => {
        const name = each === document.documentElement ? "the window" : `.${each.className}`
        return `${name} scrolls sideways`
      })

  const outOfReach = () => {
    const top = popups().at(-1)
    if (top === undefined) return []
    return all("button, input, select, textarea, [role^=menuitem]", top).flatMap((each) => {
      const { left, right, top: from, bottom, width, height } = each.getBoundingClientRect()
      const inWindow = left >= 0 && from >= 0 && right <= innerWidth && bottom <= innerHeight
      const hit = document.elementFromPoint(left + width / 2, from + height / 2)
      return inWindow && each.contains(hit) ? [] : [`${nameOf(each)} is out of reach`]
    })
  }

  const read = () => {
    const pane = one(".app-main")
    const body = one(".runbook-body")
    const count = one('[data-testid="runbook-progress-count"] .sr-only')
    const { words, element, top } = placeOf()
    return {
      element,
      top,
      moving: {
        top,
        scrolled: [pane, ...all(".session-notice-text")].map((each) => each?.scrollTop),
        boxes: popups().map((each) => {
          const { x, y, width, height } = each.getBoundingClientRect()
          return [x, y, width, height]
        }),
        live: [...document.querySelectorAll("[role=status], [aria-live=polite]")].map(text),
      },
      seen: {
        // A narrower title bar keeps the name, and doesn't show it.
        session: document.querySelector('[data-testid="session-name"]')?.textContent ?? "none",
        title: document.title,
        count:
          count === undefined
            ? "none"
            : [count, one(".header-failed"), one(".header-cant-run")]
                .filter((each) => each !== undefined)
                .map(text)
                .join(", "),
        trust:
          body === undefined
            ? "none"
            : one('[aria-label="Trust this runbook"]') === undefined
              ? "not asked"
              : "asked",
        notice: all("[data-notice]").flatMap(noticeOf),
        chapter: text(one(".page-position")) || "none",
        place: words,
        focus: focusOf(),
        steps: [...document.querySelectorAll<HTMLElement>(TASK)].map((step) => {
          const run = [...step.querySelectorAll("button")].find((each) => RUN.test(text(each)))
          const barred = run?.closest(':disabled, [aria-disabled="true"], [inert]') !== null
          const button = run === undefined ? "" : `, Run ${barred ? "off" : "on"}`
          const { status } = step.dataset
          const word = status === "Done" ? text(step.querySelector(".block-status")) : status
          return `${idOf(step)} ${word}${button}`
        }),
        heard: kept.heard.slice(kept.from),
        open: popups().map(openOf),
        dialog: all(".sessions-dialog section[role=group]").flatMap((group) => [
          `${text(group.querySelector(".sessions-runbook"))}, ${text(group.querySelector(".sessions-path"))}`,
          ...all("li[data-session]", group).map(listedRow),
        ]),
        startScreen: all(".welcome-recent li[data-session]").map((row) => {
          const part = (name: string) => text(row.querySelector(`.welcome-recent-${name}`))
          return `${row.dataset["session"]}: ${part("title")}; ${part("line")}; ${part("used")}`
        }),
      },
    }
  }

  const drawn = (now: ReturnType<typeof read>) => JSON.stringify([now.seen, now.moving])
  let last = read()
  for (let frames = 0, still = 0; still < rest.still; frames++) {
    if (frames === rest.within) throw new Error("The page still moves.")
    await new Promise(requestAnimationFrame)
    const now = read()
    still = drawn(now) === drawn(last) ? still + 1 : 0
    last = now
  }

  const { element, top, seen } = last
  kept.at = element && { element, top }
  kept.read = kept.heard.length
  // A look is taken again, and a step that jumped may have come back by then.
  if (!seen.place.endsWith(", where it stood")) kept.was = undefined
  return { seen, misfits: [...sideways(), ...outOfReach()] }
}

const openRecentIn = (app: ElectronApplication) =>
  readFromMain(
    app,
    ({ Menu }) =>
      Menu.getApplicationMenu()
        ?.items.find(({ label }) => label === "File")
        ?.submenu?.items.find(({ label }) => label === "Open Recent")
        ?.submenu?.items.filter(({ enabled }) => enabled)
        .map(({ label }) => label) ?? [],
    undefined,
  )

/** What the engine holds, but for when each session was last used. */
async function held(page: Page) {
  const saved = await ask<SavedSessions>(page, "ListSavedSessions", {})
  const shown: SessionView | undefined = await sessionShown(page)
  return {
    sessions: saved.sessions.map(({ session, name, createdAt }) => ({
      id: String(session),
      name: String(name),
      createdAt: String(createdAt),
    })),
    shown: shown && {
      id: String(shown.session),
      trusted: shown.trust.trusted,
      steps: shown.blocks.flatMap((block) =>
        block.class === "task" ? [`${block.block} ${block.status._tag}`] : [],
      ),
    },
  }
}

function numbered(
  { sessions }: World,
  seen: ReadonlyArray<{ id: string; name: string; createdAt: string }>,
) {
  for (const { id, name } of seen.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const at = sessions.findIndex((each) => each.id === id)
    sessions.splice(at === -1 ? sessions.length : at, 1, { id, name })
  }
}

/** Ids, names, times and the folder the runbooks are in differ by run. */
function toldAnew({ sessions, folder }: World, line: string): string {
  const anew = sessions.reduce(
    (told, { id, name }, at) =>
      told
        .replaceAll(id, `session ${at + 1}`)
        // One name can end another.
        .replace(new RegExp(`(?<![\\w-])${name}(?![\\w-])`, "gu"), `name ${at + 1}`),
    line,
  )
  return anew
    .replaceAll(`${path.dirname(folder)}${path.sep}`, "")
    .replace(/just now|\b[1-3] minutes? ago/gu, "some time ago")
}

interface Read {
  readonly look: SessionsLook
  readonly shown: Awaited<ReturnType<typeof held>>["shown"]
  readonly misfits: ReadonlyArray<string>
}

const reads = new WeakMap<World, Read>()

const readIn = (world: World): Read => {
  const read = reads.get(world)
  if (read === undefined) throw new Error("Nothing was looked at yet.")
  return read
}

const numberOf = ({ sessions }: World, id: string | undefined) =>
  id === undefined ? "none" : String(sessions.findIndex((each) => each.id === id) + 1)

export const sessionsReading: Reading<SessionsLook> = {
  begins: ({ page }) => page.evaluate(stepBegins),
  look: async (world) => {
    const { app, page, home, loads } = world
    const before = await held(page)
    const { seen, misfits } = await page.evaluate(seenOnPage, REST)
    const recent = await openRecentIn(app)
    const ran = ranIn(home).toSorted()
    if (!isDeepStrictEqual(await held(page), before))
      throw new Error("The engine moved on meanwhile.")
    numbered(world, before.sessions)
    const anew = (line: string) => toldAnew(world, line)
    const number = (name: string) =>
      name === "none" ? name : String(world.sessions.findIndex((each) => each.name === name) + 1)
    const look: SessionsLook = {
      loads: String(loads()),
      session: number(seen.session),
      title: anew(seen.title),
      count: seen.count,
      trust: seen.trust,
      notice: seen.notice.map(anew),
      chapter: seen.chapter,
      place: seen.place,
      focus: seen.focus,
      steps: seen.steps,
      heard: seen.heard.map(anew),
      open: seen.open,
      dialog: seen.dialog.map(anew),
      startScreen: seen.startScreen.map(anew),
      openRecent: recent.map((label) => number(/\(([^()]*)\)$/u.exec(label)?.[1] ?? label)),
      ran,
    }
    reads.set(world, { look, shown: before.shown, misfits })
    return look
  },
  rules: {
    engine: async (world) => {
      const { look, shown } = readIn(world)
      const page = {
        session: look.session,
        trusted: look.trust === "none" ? undefined : look.trust === "not asked",
        steps: look.steps.map((step) => step.split(",")[0]),
      }
      const engine = {
        session: numberOf(world, shown?.id),
        trusted: shown?.trusted,
        steps: shown?.steps ?? [],
      }
      return isDeepStrictEqual(page, engine)
        ? undefined
        : `the page has ${JSON.stringify(page)}, the engine ${JSON.stringify(engine)}`
    },
    fits: async (world) => readIn(world).misfits.join("; ") || undefined,
  },
}
