import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { Settings } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { App } = await import("../app.tsx")
const { AgentAccess } = await import("../agentAccess/agentAccess.tsx")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { onMac } = await import("../palette/shortcut.ts")

// Radix keeps a closing menu on the page until its animation ends, which jsdom never runs.
const computed = getComputedStyle
Reflect.set(globalThis, "getComputedStyle", (element: Element) => {
  const style = computed(element)
  return new Proxy(style, {
    get: (target, key) => (key === "animationName" ? "none" : Reflect.get(target, key)),
  })
})
afterAll(() => void Reflect.set(globalThis, "getComputedStyle", computed))

const media = window.matchMedia
let width = 1280
const resized = new Set<() => void>()
/** A window whose media queries answer by `width`. */
const windowOfWidth = () =>
  Reflect.set(window, "matchMedia", (query: string) => {
    const [, sign, pixels] = /\(width (>=|<) (\d+)px\)/.exec(query) ?? []
    return {
      get matches() {
        if (sign === undefined) return false
        return sign === "<" ? width < Number(pixels) : width >= Number(pixels)
      },
      addEventListener: (_: string, listener: () => void) => resized.add(listener),
      removeEventListener: (_: string, listener: () => void) => resized.delete(listener),
    }
  })
const resize = (next: number) =>
  act(async () => {
    width = next
    for (const changed of resized) changed()
  })

const scopes: Scope.Closeable[] = []
const later = (millis = 40) =>
  act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, millis)
    })
  })
const leave = async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
}
afterEach(async () => {
  await leave()
  window.sessionStorage.clear()
  Reflect.set(window, "matchMedia", media)
  resized.clear()
})

const HASH = `sha256:${"0".repeat(64)}`
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const heading = (value: string) => ({
  type: "heading",
  depth: 2,
  children: [{ type: "text", value }],
})
const chapter = (index: number, title: string) => ({
  _tag: "Configured",
  index,
  tag: "Example",
  block: "Example",
  class: "display",
  span: SPAN,
  title,
  props: { title },
  step: false,
  effects: [],
  page: { noun: "chapter" },
})
const step = (index: number, id: string, title: string) => ({
  _tag: "Configured",
  index,
  tag: "Example",
  block: "Example",
  class: "task",
  id,
  title,
  span: SPAN,
  props: { id, title, command: "true" },
  step: true,
  effects: ["process"],
})

const CHAPTERS = {
  hash: HASH,
  tree: {
    type: "root",
    children: [
      {
        type: "block",
        index: 0,
        children: [heading("Look around"), { type: "block", index: 1 }],
      },
      { type: "block", index: 2, children: [heading("Roll back"), heading("Hand over")] },
    ],
  },
  blocks: [chapter(0, "Plan"), step(1, "first", "First step"), chapter(2, "Ship")],
  warnings: [],
}

const SHORT = {
  hash: HASH,
  tree: { type: "root", children: [heading("Look around"), heading("Roll back")] },
  blocks: [],
  warnings: [],
}

const FIRST_VIEW = {
  block: "first",
  tag: "Example",
  class: "task",
  status: { _tag: "Idle" },
  actions: [],
  outputs: {},
}

const FOLDER = "/work/s-1/generated"
const FILES = {
  folder: FOLDER,
  files: [{ path: "a.txt", size: 1, content: { _tag: "Text", text: "a" } }],
}

interface Given {
  readonly document?: typeof CHAPTERS | typeof SHORT
  readonly settings?: Partial<Settings>
  readonly generated?: unknown
  readonly change?: unknown
  /** Holds back the read of the session until it resolves. */
  readonly read?: Promise<void>
}

async function opened(given: Given = {}) {
  windowOfWidth()
  const document = given.document ?? CHAPTERS
  const settings = { ...SETTINGS, ...given.settings }
  const session = "s-1"
  const summary = {
    session,
    name: "brave-badger",
    path: "/work/deploy/runbook.mdx",
    blocks: 0,
    openedBy: "person",
  }
  const view = (changes: object) => ({
    settings: { ...settings, ...changes },
    file: "/home/settings.json",
    problems: [],
  })
  const main = fakeMain(
    (tag, payload) => {
      switch (tag) {
        case "ListSessions":
          return [summary]
        case "ListSavedSessions":
          return { sessions: [], more: false }
        case "GetDocument":
          return document
        case "GetSettings":
          return view({})
        case "GetSession":
          return (given.read ?? Promise.resolve()).then(() => ({
            ...summary,
            blocks: document === CHAPTERS ? [FIRST_VIEW] : [],
            trust: { trusted: true, hash: HASH },
            shown: [],
            warnings: [],
          }))
        case "GetBlock":
          return FIRST_VIEW
        case "GetGeneratedFiles":
          return given.generated ?? { folder: FOLDER, files: [] }
        case "GetRepositories":
          return []
        case "ChangeSettings":
          return (
            given.change ?? {
              _tag: "Changed",
              settings: view((payload as { changes: object }).changes),
            }
          )
        case "GetAgentAccess":
          return { agent: null, listener: null }
        default:
          return undefined
      }
    },
    new Set([
      "Events",
      "WatchSettings",
      "WatchAgentListener",
      "WatchWindowCommands",
      "WatchLoginPath",
    ]),
  )
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
  const commands = makeWindowCommands(engine)
  const agents = agentAccessOf(engine)
  const user = userEvent.setup()
  const rendered = render(
    <>
      <App engine={engine} commands={commands} version="0.31.0" />
      <AgentAccess control={agents} foot={commands.contentsFoot} />
    </>,
  )
  await waitFor(() => expect(globalThis.document.querySelector("article.runbook")).not.toBeNull())
  await later()
  const changes = () =>
    main.asked.flatMap(({ tag, payload }) =>
      tag === "ChangeSettings" ? [(payload as { changes: unknown }).changes] : [],
    )
  return { user, commands, main, changes, unmount: rendered.unmount }
}

const panel = () => screen.queryByRole("navigation", { name: "Contents" })
const thePanel = () => screen.getByRole("navigation", { name: "Contents" })
const menu = () => screen.queryByRole("menu", { name: "Contents" })
const barButton = () =>
  globalThis.document.querySelector<HTMLElement>('.page-bar [data-contents="bar"]')
const count = () => screen.getByTestId("runbook-progress-count")
const filesButton = () => globalThis.document.querySelector<HTMLElement>(".header-files")!
const split = () => globalThis.document.querySelector<HTMLElement>(".files-split")!
const columns = () => globalThis.document.querySelector<HTMLElement>(".app-columns")!
const active = () => globalThis.document.activeElement as HTMLElement
const rows = () => [...thePanel().querySelectorAll<HTMLElement>("[data-key]")]
const row = (name: string) =>
  within(thePanel()).getByRole("button", { name: new RegExp(`^${name}`) })
const marked = () => rows().find((each) => each.getAttribute("aria-current") === "location")
const commandB = () =>
  act(async () => {
    fireEvent.keyDown(active(), {
      key: "b",
      code: "KeyB",
      ...(onMac() ? { metaKey: true } : { ctrlKey: true }),
    })
    fireEvent.keyUp(active(), { key: "b", code: "KeyB" })
  })

describe("when the panel shows", () => {
  it.each([
    { wide: 1249, files: false, shows: false },
    { wide: 1249, files: true, shows: false },
    { wide: 1250, files: false, shows: true },
    { wide: 1250, files: true, shows: false },
    { wide: 1599, files: false, shows: true },
    { wide: 1599, files: true, shows: false },
    { wide: 1600, files: false, shows: true },
    { wide: 1600, files: true, shows: true },
  ])("at $wide px with Files open: $files, shows: $shows", async ({ wide, files, shows }) => {
    width = wide
    const { user } = await opened()
    if (files) await user.click(filesButton())
    await later()
    expect(panel() !== null).toBe(shows)
    expect(columns().dataset.contents).toBe(shows ? "shown" : "hidden")
    // Under 1250 px the files cover the runbook, so the bar isn't on screen.
    expect(barButton() === null).toBe(shows)
  })

  it("is wanted from the start with chapters and not without, each kind remembered apart", async () => {
    width = 1280
    const first = await opened({ document: SHORT })
    expect(panel()).toBeNull()
    await first.user.click(screen.getByRole("button", { name: "Contents" }))
    await later()
    expect(panel()).not.toBeNull()
    expect(menu()).toBeNull()
    expect(first.changes()).toEqual([{ contentsWithoutChapters: true }])
    await leave()

    const second = await opened()
    await second.user.click(within(thePanel()).getByRole("button", { name: "Hide contents" }))
    await later()
    expect(panel()).toBeNull()
    expect(second.changes()).toEqual([{ contentsWithChapters: false }])
    await leave()

    await opened({ settings: { contentsWithChapters: false, contentsWithoutChapters: true } })
    expect(panel()).toBeNull()
    await leave()
    await opened({
      document: SHORT,
      settings: { contentsWithChapters: false, contentsWithoutChapters: true },
    })
    expect(panel()).not.toBeNull()
  })

  it("keeps a choice that couldn't be saved until the window is loaded again", async () => {
    width = 1280
    const { user, commands } = await opened({
      change: { _tag: "ReadOnly", problem: { _tag: "Newer", version: 2 } },
    })
    await user.click(within(thePanel()).getByRole("button", { name: "Hide contents" }))
    await later()
    expect(panel()).toBeNull()
    expect(commands.contentsChoice.get()).toEqual({ contentsWithChapters: false })
    await leave()
    await opened()
    expect(panel()).not.toBeNull()
  })
})

describe("Files and the panel", () => {
  it("leaves Files closed for a session that has files as it opens, and takes turns after", async () => {
    width = 1280
    const { user } = await opened({ generated: FILES })
    expect(panel()).not.toBeNull()
    expect(split().dataset.files).toBe("hidden")
    expect(filesButton().querySelector(".header-files-badge")?.textContent).toBe("1")
    await resize(1700)
    await later()
    expect(split().dataset.files).toBe("hidden")
    await user.click(filesButton())
    expect(panel()).not.toBeNull()
    await resize(1599)
    expect(panel()).toBeNull()
    expect(split().dataset.files).toBe("shown")
    await user.click(filesButton())
    expect(panel()).not.toBeNull()
  })

  it.each([
    { name: "the panel isn't wanted", wide: 1280, settings: { contentsWithChapters: false } },
    { name: "there is room for both", wide: 1600, settings: {} },
  ])("opens Files as before where $name", async ({ wide, settings }) => {
    width = wide
    await opened({ generated: FILES, settings })
    expect(split().dataset.files).toBe("shown")
  })

  it("leaves Files as it was across a reload of the window", async () => {
    width = 1280
    const first = await opened({ generated: FILES })
    await first.user.click(filesButton())
    expect(panel()).toBeNull()
    act(() => void window.dispatchEvent(new window.Event("pagehide")))
    await leave()

    const second = await opened({ generated: FILES })
    expect(split().dataset.files).toBe("shown")
    expect(panel()).toBeNull()
    await second.user.click(filesButton())
    act(() => void window.dispatchEvent(new window.Event("pagehide")))
    await leave()

    await opened({ generated: FILES })
    expect(split().dataset.files).toBe("hidden")
    expect(panel()).not.toBeNull()
  })
})

describe("opening and closing it", () => {
  it("opens from each control onto the row the reader is at, and ⌘B gives the focus back", async () => {
    width = 1280
    const { user, commands } = await opened()
    expect(active()).toBe(globalThis.document.body)
    expect(count().getAttribute("aria-label")).toBe("0 of 1 step done. Hide contents")
    expect(count().getAttribute("aria-expanded")).toBe("true")
    expect(count().getAttribute("aria-haspopup")).toBeNull()
    const palette = () => commands.commands(commands.now()).find(({ id }) => id === "showContents")
    expect(palette()).toMatchObject({ label: "Hide Contents" })

    act(() => screen.getByRole("button", { name: "Next chapter: Ship" }).focus())
    const before = active()
    await commandB()
    expect(panel()).toBeNull()
    expect(active()).toBe(before)
    expect(palette()).toMatchObject({ label: "Show Contents" })
    await commandB()
    expect(panel()).not.toBeNull()
    expect(active().dataset.key).toBeDefined()
    expect(rows()).toContain(active())
    await commandB()
    expect(panel()).toBeNull()
    expect(active()).toBe(before)

    // The count: opened by a button, so there is no place to go back to.
    await user.click(count())
    expect(rows()).toContain(active())
    await commandB()
    expect(active()).toBe(barButton()!)

    await user.click(barButton()!)
    expect(rows()).toContain(active())
    expect(menu()).toBeNull()
    await user.click(within(thePanel()).getByRole("button", { name: "Hide contents" }))
    expect(active()).toBe(barButton()!)

    act(() => count().focus())
    await user.keyboard("{Enter}")
    expect(panel()).not.toBeNull()
    act(() => count().focus())
    await user.keyboard("{ArrowDown}")
    expect(panel()).not.toBeNull()
    await user.keyboard("{Enter}")
    expect(panel()).toBeNull()
    await user.keyboard("{ArrowDown}")
    expect(panel()).not.toBeNull()
  })

  it("forgets where the focus was once it leaves the list", async () => {
    width = 1280
    await opened()
    await commandB()
    act(() => filesButton().focus())
    const before = active()
    await commandB()
    expect(rows()).toContain(active())
    expect(before).toBe(filesButton())
    act(() => count().focus())
    act(() => rows()[0]!.focus())
    await commandB()
    expect(active()).toBe(barButton()!)
  })

  it("gives the focus to Contents when it folds, and takes it to the count when it is back", async () => {
    width = 1280
    const { user } = await opened()
    act(() => row("Roll back").focus())
    await resize(1100)
    await later()
    expect(panel()).toBeNull()
    expect(active()).toBe(barButton()!)
    await resize(1280)
    await later()
    expect(panel()).not.toBeNull()
    expect(active()).toBe(count())

    await resize(1100)
    await user.click(barButton()!)
    expect(menu()).not.toBeNull()
    await resize(1280)
    await later()
    expect(menu()).toBeNull()
    expect(active()).toBe(count())
  })

  it("opens the menu under 1250 px and with Files open under 1600 px", async () => {
    width = 1440
    const { user } = await opened()
    await user.click(filesButton())
    await user.click(barButton()!)
    expect(menu()).not.toBeNull()
    expect(panel()).toBeNull()
    expect(barButton()!.getAttribute("aria-haspopup")).toBe("menu")
  })
})

describe("the panel's rows", () => {
  it("is one Tab stop, moves with the arrows, Home, End and typing, and Esc does nothing", async () => {
    width = 1280
    const { user } = await opened()
    const names = rows().map((each) => each.textContent)
    expect(names.length).toBeGreaterThan(4)
    const stops = () => rows().filter((each) => each.tabIndex === 0)
    expect(stops()).toHaveLength(1)
    act(() => stops()[0]!.focus())
    await user.keyboard("{Home}")
    expect(active()).toBe(rows()[0]!)
    await user.keyboard("{ArrowUp}")
    expect(active()).toBe(rows()[0]!)
    await user.keyboard("{ArrowDown}{ArrowDown}")
    expect(active()).toBe(rows()[2]!)
    expect(stops()).toEqual([rows()[2]!])
    await user.keyboard("{End}")
    expect(active()).toBe(rows().at(-1)!)
    await user.keyboard("roll")
    expect(active()).toBe(row("Roll back"))
    await user.keyboard("{Escape}")
    expect(panel()).not.toBeNull()
    expect(active()).toBe(row("Roll back"))
    await user.keyboard("{Tab}")
    expect(thePanel().contains(active())).toBe(false)
  })

  it("goes to a row that is pressed, marks it, and stays", async () => {
    width = 1280
    const { user } = await opened()
    await user.click(row("Hand over"))
    await later()
    expect(panel()).not.toBeNull()
    expect(active().textContent).toBe("Hand over")
    expect(marked()?.textContent).toBe("Hand over")
    expect(row("Chapter 2: Ship").getAttribute("aria-current")).toBe("page")
    // The row the focus left is the one the reader is at again.
    expect(rows().find((each) => each.tabIndex === 0)).toBe(marked()!)
  })

  it("opened with ⌘B while the session opens, shows its rows at once and takes the focus", async () => {
    width = 1280
    const read = Promise.withResolvers<void>()
    await opened({ settings: { contentsWithChapters: false }, read: read.promise })
    const column = () => globalThis.document.querySelector(".runbook-column")!
    expect(column().hasAttribute("data-opening")).toBe(true)
    await commandB()
    expect(column().hasAttribute("data-opening")).toBe(false)
    expect(active()).toBe(rows()[0]!)
    read.resolve()
    await later()
    expect(active()).toBe(rows()[0]!)
  })

  it("shows no row while the session opens, and keeps its place", async () => {
    width = 1280
    const held = Promise.withResolvers<void>()
    await opened({ read: held.promise })
    const list = () => thePanel().querySelector(".contents-list")!
    expect(list().hasAttribute("data-opening")).toBe(true)
    expect(rows()).toEqual([])
    expect(columns().dataset.contents).toBe("shown")
    held.resolve()
    await later()
    expect(list().hasAttribute("data-opening")).toBe(false)
    expect(rows().length).toBeGreaterThan(0)
  })
})

describe("the AI agent notice", () => {
  it("stands at the panel's foot while the panel shows, and in the corner otherwise", async () => {
    width = 1280
    const { user, main } = await opened({ settings: { agentAccess: true } })
    main.stream("WatchSettings", [
      { settings: { ...SETTINGS, agentAccess: true }, file: "/s.json", problems: [] },
    ])
    const notice = () => screen.getByTestId("agent-indicator")
    await waitFor(() => expect(notice()).toBeDefined())
    expect(thePanel().contains(notice())).toBe(true)
    await user.click(within(thePanel()).getByRole("button", { name: "Hide contents" }))
    expect(notice().classList.contains("fixed")).toBe(true)
  })
})
