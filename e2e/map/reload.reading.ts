import fs from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { ElectronApplication, Page } from "@playwright/test"
import { call } from "../bridge.ts"
import { dialogShown } from "../fixtures.ts"
import { REST } from "./drawn.ts"
import type { ReloadLook } from "./reload.entry.ts"
import type { Reading, World } from "./walk.ts"

/** Runs in the page, so it names nothing outside itself. It looks once the page is at rest. */
async function seenOnPage(rest: typeof REST) {
  const steps = () => [...document.querySelectorAll<HTMLElement>("section[data-class=task]")]
  const FRAME = "section.block-frame"
  const idOf = (step: Element) => step.id.replace("runbook-block-", "")
  const nameOf = (element: Element): string => {
    const step = element.closest(FRAME)
    if (element === step) return `step ${idOf(step)}`
    if (element.matches("[data-notice] :not(button)")) return "the notice's text"
    const labelled = element instanceof HTMLInputElement ? element.labels?.[0] : undefined
    const name =
      element.getAttribute("aria-label") ??
      ((labelled ?? element).textContent.trim() || "an empty place")
    return step === null ? name : `${name} in step ${idOf(step)}`
  }
  // Run loses the focus as its step is drawn running, and keeps it if the step ended before that.
  const focusOf = (focused: Element | null) =>
    focused === null ||
    focused === document.body ||
    (focused.textContent.trim() === "Run" &&
      focused.closest<HTMLElement>(FRAME)?.dataset["status"] === "Done")
      ? "nothing"
      : nameOf(focused)
  const whereItWas = () => {
    const { at, top } = (Reflect.get(globalThis, "walkAt") ?? {}) as { at?: Element; top?: number }
    const stays = at?.getClientRects().length !== 0 && at?.getBoundingClientRect().top === top
    return stays ? at : undefined
  }
  const place = () => {
    const pane = document.querySelector(".app-main")
    if (pane === null) return "no runbook"
    if (pane.scrollTop === 0) return "the top"
    const bar = document.querySelector(".page-bar")?.getBoundingClientRect().bottom ?? 0
    const under = (line: number) =>
      [...pane.querySelectorAll(`.runbook-page, h2, ${FRAME}`)].findLast((each) => {
        const gap = Math.round(each.getBoundingClientRect().top - line)
        return each.getClientRects().length > 0 && gap >= 0 && gap <= 16
      })
    // As a notice comes or goes, the text stays where it is on screen, and the bar moves.
    const above =
      pane.getBoundingClientRect().top - (pane.parentElement?.getBoundingClientRect().top ?? 0)
    const at = whereItWas() ?? under(bar - above) ?? under(bar)
    if (at !== undefined) {
      Object.assign(globalThis, { walkAt: { at, top: at.getBoundingClientRect().top } })
      return nameOf(at)
    }
    return pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1 ? "the end" : "between"
  }
  const session = document.querySelector('[data-testid="session-name"]')?.textContent ?? "no name"
  /** What a notice lists: all of a short list, or how long one is and which end of it is in view. */
  const listed = (items: ReadonlyArray<Element>) => {
    if (items.length === 0) return ""
    // What a line says after its place holds the app's version.
    if (items.length < 3)
      return ` (${items.map((each) => each.textContent.split(":")[0]).join("; ")})`
    const list = items[0]?.closest("[data-notice] > div")?.getBoundingClientRect()
    const isInView = (item: Element | undefined) => {
      const box = item?.getBoundingClientRect()
      if (list === undefined || box === undefined) return false
      return box.top >= list.top - 1 && box.bottom <= list.bottom + 1
    }
    const end = isInView(items.at(-1)) ? "the last" : isInView(items[0]) ? "the first" : "no end"
    return ` (${items.length}, ${end} in view)`
  }
  const read = () => ({
    at: [...document.querySelectorAll(".app-main, [data-notice] > div")].map(
      (each) => each.scrollTop,
    ),
    seen: {
      drafts: [...document.querySelectorAll(".runbook-body p")].flatMap(
        (each) => /^The (\w+) draft\.$/u.exec(each.textContent)?.[1] ?? [],
      ),
      chapter: document.querySelector(".page-position")?.textContent ?? "none",
      place: place(),
      focus: focusOf(document.activeElement),
      notices: [...document.querySelectorAll("[data-notice]")].map((each) => {
        const title = each.querySelector(".session-notice-title")?.textContent ?? ""
        const label = (each.getAttribute("aria-label") ?? title).replace(session, "…")
        const buttons = [...each.querySelectorAll("button")].map(nameOf).join(", ")
        return `${label}${listed([...each.querySelectorAll("li")])}: ${buttons}`
      }),
      asksForTrust: document.querySelector('[aria-label="Trust this runbook"]') !== null,
      steps: steps().map((each) => `${idOf(each)}: ${each.dataset["status"]}`),
      scriptChange: [...document.querySelectorAll(".diff-hunk")].flatMap((each) =>
        each.textContent.split("\n").filter((line) => /^[-+]/u.test(line)),
      ),
      source:
        document.querySelector('[aria-label="Source of tag.sh"] [aria-label="Source code"]')
          ?.textContent ?? "",
      field: document.querySelector<HTMLInputElement>("#runbook-block-who input")?.value ?? "",
    },
  })
  let last = read()
  for (let frames = 0, still = 0; frames < rest.within; frames++) {
    await new Promise(requestAnimationFrame)
    const now = read()
    still = JSON.stringify(now) === JSON.stringify(last) ? still + 1 : 0
    if (still === rest.still) return now.seen
    last = now
  }
  throw new Error("The page still moves.")
}

const linesOf = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : []

const draftsIn = (text: string) =>
  [...text.matchAll(/The (\w+) draft\./gu)].map(([, name = ""]) => name)

const TRUST = "Trust this runbook"

/** The notices a look has, by name. A page that loads anew can draw those of the step before first. */
const namesIn = ({ notices, asksForTrust }: ReloadLook): ReadonlyArray<string> => [
  ...notices.map((each) =>
    each.startsWith("Resumed ") ? "opened" : each.replace(/(?: \(.*\))?: .*$/u, ""),
  ),
  ...(asksForTrust ? [TRUST] : []),
]

const looks = new WeakMap<World, { readonly now: ReloadLook; readonly before?: ReloadLook }>()

/** What the step before saw, to a rule of the step that sees `now`. */
function seenBefore(world: World, now: ReloadLook): ReloadLook | undefined {
  const last = looks.get(world)
  if (last?.now === now) return last.before
  looks.set(world, { now, ...(last && { before: last.now }) })
  return last?.now
}

const NOTICES = {
  Changed: "Runbook changed",
  Held: "This runbook changed on disk",
  Gone: "This runbook's file is gone",
}

/** What a notice should say of the file, beside the drafts on the page. */
function stateOf(
  file: string,
  drafts: ReadonlyArray<string>,
  reloadsOnSave: true | undefined,
): "Changed" | "Gone" | undefined {
  if (!fs.existsSync(file)) return "Gone"
  const same = isDeepStrictEqual(draftsIn(fs.readFileSync(file, "utf8")), drafts)
  return same || reloadsOnSave === true ? undefined : "Changed"
}

const dialogsOf = async (app: ElectronApplication) => {
  const shown = await dialogShown(app)
  return Array.isArray(shown) ? shown.length : 0
}

async function answered<Value>(page: Page, tag: string, payload?: unknown): Promise<Value> {
  const { value } = (await call(page, `walk-${tag}`, tag, payload)) as { readonly value: Value }
  return value
}

/** The sessions a person opened. The last is the one on the page. */
const openIn = async (page: Page) =>
  (
    await answered<ReadonlyArray<Record<"session" | "name" | "openedBy", string>>>(
      page,
      "ListSessions",
    )
  ).filter(({ openedBy }) => openedBy === "person")

/** The names of a window's sessions, in the order they opened: they differ by run, so a look has a name's place here. */
const sessions = new WeakMap<Page, Set<string>>()

async function sessionShown(page: Page): Promise<string> {
  const names = sessions.get(page) ?? new Set()
  sessions.set(page, names)
  for (const { name } of await openIn(page)) names.add(name)
  const [shown = ""] = await page.getByTestId("session-name").allTextContents()
  return String([...names].indexOf(shown) + 1)
}

async function changedElsewhere(page: Page): Promise<ReadonlyArray<string>> {
  const told: string[] = []
  for (const { session } of (await openIn(page)).slice(0, -1)) {
    const { runbookOnDisk } = await answered<{
      readonly runbookOnDisk?: { readonly _tag: string }
    }>(page, "GetSession", { session })
    if (runbookOnDisk !== undefined) told.push(runbookOnDisk._tag)
  }
  return told
}

/** What the engine says of the session on the page, or nothing on the start screen. */
async function heldIn(page: Page) {
  const shown = (await openIn(page)).at(-1)
  if (shown === undefined) return undefined
  const session = { session: shown.session }
  return {
    session: await answered<{
      readonly path: string
      readonly trust: { readonly trusted: boolean; readonly hash: string }
      readonly blocks: ReadonlyArray<{
        readonly class: string
        readonly block: string
        readonly status?: { readonly _tag: string }
      }>
      readonly runbookOnDisk?: { readonly _tag: string }
      readonly reloadHeld?: { readonly _tag: string }
      readonly reloadsOnSave?: true
    }>(page, "GetSession", session),
    document: await answered<{ readonly hash: string; readonly tree: unknown }>(
      page,
      "GetDocument",
      session,
    ),
  }
}

/**
 * How far the text moved since the last call, where the page is at the same heading, step or end as
 * then. At the top it moves with the notices in the page.
 */
function movedOnPage(place: string) {
  const pane = document.querySelector(".app-main")
  const bar = document.querySelector(".page-bar")?.getBoundingClientRect().bottom ?? 0
  const was: unknown = Reflect.get(globalThis, "walkSaw")
  const { at, line, top, wide } = (was ?? {}) as {
    at?: string
    line?: Element
    top?: number
    wide?: number
  }
  const now = [...(pane?.querySelectorAll(".runbook-page p") ?? [])].find(
    (each) => each.getClientRects().length > 0 && each.getBoundingClientRect().top >= bar,
  )
  Object.assign(globalThis, {
    walkSaw: now && {
      at: place,
      line: now,
      top: now.getBoundingClientRect().top,
      wide: innerWidth,
    },
  })
  if (line === undefined || top === undefined) return 0
  return place !== at || place === "the top" || wide !== innerWidth
    ? 0
    : line.getBoundingClientRect().top - top
}

export const reloadReading: Reading<ReloadLook> = {
  look: async ({ app, page, home, loads }) => {
    // Asked first, so the page is read after the app has seen a save.
    const elsewhere = await changedElsewhere(page)
    const look = {
      elsewhere,
      ...(await page.evaluate(seenOnPage, REST)),
      session: await sessionShown(page),
      loads: String(loads()),
      ran: linesOf(path.join(home, "ran.txt")),
      dialogs: String(await dialogsOf(app)),
    }
    if (!isDeepStrictEqual(await changedElsewhere(page), elsewhere))
      throw new Error("Another session changed meanwhile.")
    return look
  },
  rules: {
    text: async ({ page }, { drafts }) => {
      const held = draftsIn(JSON.stringify((await heldIn(page))?.document.tree ?? ""))
      return isDeepStrictEqual(held, drafts) ? undefined : `the engine holds ${held.join(", ")}`
    },
    notice: async ({ page }, { drafts, notices }) => {
      const session = (await heldIn(page))?.session
      if (session === undefined) return undefined
      const now = stateOf(session.path, drafts, session.reloadsOnSave)
      const said = session.runbookOnDisk?._tag
      if (said !== now) return `the file is ${now ?? "as shown"}, and the engine says ${said}`
      const due = now === "Gone" || session.reloadHeld === undefined ? now : "Held"
      const told = notices.filter((each) => !each.startsWith("Resumed "))
      return told.find((each) => due === undefined || !each.startsWith(NOTICES[due]))
    },
    drawn: async (world, seen) => {
      const before = seenBefore(world, seen)
      const shown = [...namesIn(seen), ...(before === undefined ? [TRUST] : namesIn(before))]
      const gone = (await world.drawn()).filter((name) => !shown.includes(name))
      return gone.length === 0 ? undefined : `drew ${gone.join(", ")}`
    },
    trust: async ({ page }, { asksForTrust }) => {
      const held = await heldIn(page)
      if (held === undefined) return undefined
      const { trust } = held.session
      return trust.trusted === asksForTrust || trust.hash !== held.document.hash
        ? JSON.stringify(trust)
        : undefined
    },
    runs: async ({ page }, { steps }) => {
      const held = ((await heldIn(page))?.session.blocks ?? [])
        .filter((each) => each.class === "task")
        .map(({ block, status }) => `${block}: ${status?._tag}`)
      return isDeepStrictEqual(held, steps) ? undefined : held.join(", ")
    },
    still: async (world, seen) => {
      const moved = await world.page.evaluate(movedOnPage, seen.place)
      const before = seenBefore(world, seen)
      // A step's own lines, above the text in view, move it as they come and go.
      const grew =
        seen.place === "between" &&
        !isDeepStrictEqual([seen.ran, seen.scriptChange], [before?.ran, before?.scriptChange])
      return grew || Math.abs(moved) <= 1 ? undefined : `moved ${moved} px`
    },
    box: async ({ page }) =>
      page.evaluate(() => {
        const notice = document.querySelector('[data-notice="file"]')
        const box = notice?.getBoundingClientRect()
        const pane = document.querySelector(".app-main")?.getBoundingClientRect()
        if (notice === null || box === undefined || pane === undefined) return undefined
        const find = document.querySelector(".find-bar")?.getBoundingClientRect()
        const under = find === undefined ? pane.top : find.top
        const header =
          document.querySelector(".app-header")?.getBoundingClientRect().bottom ?? Infinity
        const buttons = [...notice.querySelectorAll(":scope button")]
          .filter((each) => each.closest("li") === null)
          .map((each) => each.getBoundingClientRect())
        const fits =
          box.top >= header &&
          box.left >= 0 &&
          box.right <= innerWidth &&
          box.bottom <= under &&
          (find === undefined || find.bottom <= pane.top) &&
          buttons.every((each) => each.top >= box.top && each.bottom <= box.bottom)
        return fits && box.height <= innerHeight / 3
          ? undefined
          : JSON.stringify({ header, box, find })
      }),
  },
}
