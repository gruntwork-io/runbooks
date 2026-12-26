import fs from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { ElectronApplication, Page } from "@playwright/test"
import type { SavedSessions, SessionView } from "@runbooks/core/protocol"
import { readFromMain } from "../main-process.ts"
import { type First, REST, stepBegins } from "./drawn.ts"
import type { WalkPage } from "./page.ts"
import { ask, ranIn, sessionShown } from "./readings.ts"
import type { SessionsLook } from "./sessions.entry.ts"
import type { Reading, World } from "./walk.ts"

/** Runs in the page, so it names nothing outside itself. It looks once the page is at rest. */
async function seenOnPage(rest: typeof REST) {
  const dom: WalkPage = Reflect.get(globalThis, "walkPage")
  const first: First = Reflect.get(globalThis, "walkFirst")
  const { all, one, text, idOf } = dom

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

  const read = () => {
    const body = one(".runbook-body")
    const count = one('[data-testid="runbook-progress-count"] .sr-only')
    const { words, element, top } = dom.placeOf()
    const steps = dom.steps()
    return {
      element,
      top,
      statuses: steps.map((step) => `${idOf(step)} ${step.dataset["status"]}`),
      moving: dom.moving(top),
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
        notice: dom.notices(),
        alerts: all("[role=alert]").map(text),
        chapter: text(one(".page-position")) || "none",
        place: words,
        focus: dom.focusOf(),
        steps: steps.map(dom.stepLine),
        waits: dom.waits(),
        logs: steps.flatMap((step) =>
          all("[data-log-line]", step).map((line) => `${idOf(step)}: ${text(line)}`),
        ),
        heard: dom.heard(),
        open: dom.open(),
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

  const { element, top, seen, statuses } = await dom.atRest(rest, read, (now) => [
    now.seen,
    now.moving,
  ])
  dom.keep(element, top, seen.place)
  return { seen, statuses, first, misfits: dom.misfits() }
}

const inMain = (app: ElectronApplication) =>
  readFromMain(
    app,
    ({ app: electronApp, Menu }) => ({
      recent:
        Menu.getApplicationMenu()
          ?.items.find(({ label }) => label === "File")
          ?.submenu?.items.find(({ label }) => label === "Open Recent")
          ?.submenu?.items.filter(({ enabled }) => enabled)
          .map(({ label }) => label) ?? [],
      userData: electronApp.getPath("userData"),
    }),
    undefined,
  )

const filesUnder = (folder: string) =>
  fs.existsSync(folder)
    ? fs
        .readdirSync(folder, { recursive: true, withFileTypes: true })
        .map((each) => path.join(each.parentPath, each.name) + (each.isDirectory() ? path.sep : ""))
    : []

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
        block.class === "task" || block.class === "form"
          ? [`${block.block} ${block.status._tag}`]
          : [],
      ),
    },
  }
}

const MADE_NAME = /^[a-z]+-[a-z]+$/u

function numbered(
  { sessions }: World,
  seen: ReadonlyArray<{ id: string; name: string; createdAt: string }>,
) {
  for (const { id, name } of seen.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const at = sessions.findIndex((each) => each.id === id)
    if (at !== -1 && MADE_NAME.test(name)) continue
    sessions.splice(at === -1 ? sessions.length : at, 1, { id, name })
  }
}

/** Ids, made names, times and the folders the runbooks and sessions are in differ by run. */
function toldAnew({ sessions, folder }: World, dirs: string, line: string): string {
  const anew = sessions.reduce((told, { id, name }, at) => {
    const unnamed = told.replaceAll(id, `session ${at + 1}`)
    // A name that somebody gave is told as it is.
    if (!MADE_NAME.test(name)) return unnamed
    // One name can end another.
    return unnamed.replace(new RegExp(`(?<![\\w-])${name}(?![\\w-])`, "gu"), `name ${at + 1}`)
  }, line)
  return anew
    .replaceAll(`${path.dirname(folder)}${path.sep}`, "")
    .replaceAll(`${dirs}${path.sep}`, "")
    .replace(/just now|\b[1-3] minutes? ago/gu, "some time ago")
}

interface Read {
  readonly look: SessionsLook
  readonly shown: Awaited<ReturnType<typeof held>>["shown"]
  readonly statuses: ReadonlyArray<string>
  readonly first: First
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
    const { app, page, folder, home, loads } = world
    const before = await held(page)
    const { seen, statuses, first, misfits } = await page.evaluate(seenOnPage, REST)
    const { recent, userData } = await inMain(app)
    const ran = ranIn(home).toSorted()
    if (!isDeepStrictEqual(await held(page), before))
      throw new Error("The engine moved on meanwhile.")
    numbered(world, before.sessions)
    const dirs = path.join(userData, "v1", "sessions", "dirs")
    const anew = (line: string) => toldAnew(world, dirs, line)
    const number = (name: string) =>
      name === "none" ? name : String(world.sessions.findIndex((each) => each.name === name) + 1)
    const look: SessionsLook = {
      loads: String(loads()),
      session: number(seen.session),
      title: anew(seen.title),
      count: seen.count,
      trust: seen.trust,
      notice: seen.notice.map(anew),
      alerts: seen.alerts.map(anew),
      chapter: seen.chapter,
      place: seen.place,
      focus: seen.focus,
      steps: seen.steps,
      waits: seen.waits,
      logs: seen.logs.map(anew),
      files: [...filesUnder(path.dirname(folder)), ...filesUnder(dirs)].map(anew).toSorted(),
      heard: seen.heard.map(anew),
      open: seen.open,
      dialog: seen.dialog.map(anew),
      startScreen: seen.startScreen.map(anew),
      openRecent: recent.map((label) => number(/\(([^()]*)\)$/u.exec(label)?.[1] ?? label)),
      ran,
    }
    reads.set(world, { look, shown: before.shown, statuses, first, misfits })
    return look
  },
  rules: {
    engine: async (world) => {
      const { look, shown, statuses } = readIn(world)
      const page = {
        session: look.session,
        trusted: look.trust === "none" ? undefined : look.trust === "not asked",
        steps: statuses,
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
    first: async (world) => {
      const { look, first } = readIn(world)
      if (look.session === "none") return undefined
      if (first.early.length > 0) return `${first.early.join(" and ")} could be seen too early`
      return first.held ? undefined : "the page was never held back"
    },
  },
}
