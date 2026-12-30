import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { Settings } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"
import { withCanRun } from "../test-utils/canRun.ts"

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
const { tellJumped } = await import("../jumps.ts")
const { coverRunbook } = await import("../find/opening.ts")
type User = ReturnType<typeof userEvent.setup>
quickTimers()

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

const ONE_CHAPTER = {
  ...CHAPTERS,
  tree: { type: "root", children: CHAPTERS.tree.children.slice(0, 1) },
  blocks: CHAPTERS.blocks.slice(0, 2),
}

const SHORT = {
  hash: HASH,
  tree: { type: "root", children: [heading("Look around"), heading("Roll back")] },
  blocks: [],
  warnings: [],
}

const FIRST_VIEW = withCanRun({
  block: "first",
  tag: "Example",
  class: "task",
  status: { _tag: "Idle" },
  actions: [],
  outputs: {},
})

const FOLDER = "/work/s-1/generated"
const FILES = {
  folder: FOLDER,
  files: [{ path: "a.txt", size: 1, content: { _tag: "Text", text: "a" } }],
}

const HIDABLE = {
  ...CHAPTERS,
  tree: {
    type: "root",
    children: [
      CHAPTERS.tree.children[0],
      {
        type: "block",
        index: 2,
        children: [
          heading("Roll back"),
          { type: "block", index: 3, children: [heading("Only on the left")] },
        ],
      },
    ],
  },
  blocks: [
    ...CHAPTERS.blocks,
    { ...step(3, "left", "Left"), class: "display", step: false, effects: [] },
  ],
}

const NO_LIST = { ...SHORT, tree: { type: "root", children: [heading("Alone")] } }

interface Given {
  readonly document?: {
    readonly hash: string
    readonly tree: object
    readonly blocks: ReadonlyArray<object>
  }
  readonly settings?: Partial<Settings>
  readonly generated?: unknown
  readonly change?: unknown
  /** Holds back the read of the session until it resolves. */
  readonly read?: Promise<void>
  /** What the engine answers for the step as the test changes it. */
  readonly view?: () => object
  readonly shown?: ReadonlyArray<object>
}

async function opened(given: Given = {}) {
  windowOfWidth()
  let document = given.document ?? CHAPTERS
  const settings = { ...SETTINGS, ...given.settings }
  const session = "00000000-0000-7000-8000-000000000001"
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
            blocks: document === CHAPTERS || given.view !== undefined ? [FIRST_VIEW] : [],
            trust: { trusted: true, hash: HASH },
            shown: given.shown ?? [],
            warnings: [],
          }))
        case "ResetSession":
          return {
            _tag: "Opened",
            session: {
              ...summary,
              blocks: [FIRST_VIEW],
              trust: { trusted: true, hash: HASH },
              shown: [],
              warnings: [],
            },
          }
        case "GetBlock":
          return given.view?.() ?? FIRST_VIEW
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
  await waitFor(() => expect(globalThis.document.querySelector("main article")).not.toBeNull())
  await later()
  const changes = () =>
    main.asked.flatMap(({ tag, payload }) =>
      tag === "ChangeSettings" ? [(payload as { changes: unknown }).changes] : [],
    )
  let sequence = 0
  const tell = async (event: object) => {
    const at = "2026-12-23T12:00:00.000Z"
    main.stream("Events", [{ session, sequence: sequence++, at, event }])
    await later()
  }
  const readAgain = async (next: typeof document) => {
    document = next
    await tell({ _tag: "DocumentChanged", hash: HASH })
  }
  return { user, commands, main, changes, tell, readAgain, unmount: rendered.unmount }
}

const panel = () => screen.queryByRole("navigation", { name: "Contents" })
const thePanel = () => screen.getByRole("navigation", { name: "Contents" })
const barButton = () => globalThis.document.querySelector<HTMLElement>('nav [data-contents="bar"]')
const icon = () => globalThis.document.querySelector<HTMLElement>('[aria-label="Show contents"]')
const hide = () => within(thePanel()).getByRole("button", { name: "Hide contents" })
const isOver = () => panel()?.hasAttribute("data-over") === true
const count = () => screen.getByTestId("runbook-progress-count")
const filesButton = () =>
  screen.getByText("Files", { selector: "button > span" }).closest("button")!
const split = () => screen.getByTestId("files-split")
const inFiles = () => within(screen.getByRole("complementary", { name: "Files" }))
const filesContents = () => inFiles().getByRole("button", { name: "Contents" })
const columns = () => screen.getByTestId("app-columns")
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
    expect(first.changes()).toEqual([{ contentsWithoutChapters: true }])
    await leave()

    const second = await opened()
    await second.user.click(within(thePanel()).getByRole("button", { name: "Hide contents" }))
    await later()
    expect(panel()).toBeNull()
    expect(second.changes()).toEqual([{ contentsWithChapters: false }])
    await leave()

    await opened({ document: ONE_CHAPTER })
    expect(panel()).toBeNull()
    expect(icon()).not.toBeNull()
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

  it("goes by the choice for the runbook as it was read again", async () => {
    width = 1280
    const { user, changes, readAgain } = await opened({ document: ONE_CHAPTER })
    expect(panel()).toBeNull()
    await readAgain(CHAPTERS)
    expect(panel()).not.toBeNull()
    expect(rows().map(({ dataset }) => dataset["kind"])).toContain("chapter")
    await user.click(hide())
    expect(changes()).toEqual([{ contentsWithChapters: false }])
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
    act(() => commands.chooseContents({ contentsWithoutChapters: true }))
    expect(panel()).toBeNull()
    await leave()
    await opened()
    expect(panel()).not.toBeNull()
  })
})

describe("the icon in the panel's place", () => {
  it("stands first in the runbook's column while the panel is away and there is a list", async () => {
    width = 1280
    const { user } = await opened({ document: SHORT })
    expect(panel()).toBeNull()
    expect(columns().hasAttribute("data-listed")).toBe(true)
    expect(icon()!.parentElement!.firstElementChild).toBe(icon()!)
    expect(icon()!.parentElement).toBe(screen.getByRole("main").parentElement)
    expect(icon()!.getAttribute("aria-label")).toBe("Show contents")
    expect(icon()!.title).toBe(`Show contents (${onMac() ? "⌘" : "Ctrl+"}B)`)
    await user.click(icon()!)
    expect(isOver()).toBe(false)
    expect(panel()).not.toBeNull()
    expect(icon()).toBeNull()
  })

  it("has none without a list, nor room for one", async () => {
    width = 1280
    await opened({ document: NO_LIST })
    expect(columns().hasAttribute("data-listed")).toBe(false)
    expect(icon()).toBeNull()
  })

  it("puts no arrow on the count and the bar's button, and the panel's own sign on the count", async () => {
    width = 1100
    await opened()
    const signs = (button: HTMLElement) =>
      [...button.querySelectorAll("svg")].map((sign) =>
        sign.classList.contains("lucide-panel-left"),
      )
    expect(signs(count())).toEqual([true])
    expect(count().hasAttribute("aria-haspopup")).toBe(false)
    expect(count().hasAttribute("aria-expanded")).toBe(false)
    expect(count().getAttribute("aria-label")).toBe("0 of 1 step done. Show contents")
    expect(signs(barButton()!)).toEqual([false])
    expect(barButton()!.hasAttribute("aria-haspopup")).toBe(false)
    expect(barButton()!.hasAttribute("aria-expanded")).toBe(false)
  })

  it("says in a tooltip what a press on each button does, with the keys only where they do the same", async () => {
    width = 1100
    const { user } = await opened()
    const keys = `(${onMac() ? "⌘" : "Ctrl+"}B)`
    const says = async (button: HTMLElement, tip: string) => {
      await user.hover(button)
      expect((await screen.findByRole("tooltip")).textContent).toBe(tip)
      await user.keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
    }
    await user.click(filesButton())
    const buttons = [count, () => barButton()!, filesContents]
    for (const button of buttons) await says(button(), `Show contents ${keys}`)
    for (const button of buttons) {
      if (panel() === null) await commandB()
      expect(hide().title).toBe(`Hide contents ${keys}`)
      await says(button(), "Go to contents")
    }
  })
})

describe("Files and the panel", () => {
  it("leaves Files closed for a session that has files as it opens, and takes turns after", async () => {
    width = 1280
    const { user } = await opened({ generated: FILES })
    expect(panel()).not.toBeNull()
    expect(split().dataset.files).toBe("hidden")
    expect(filesButton().querySelector("[data-tone]")?.textContent).toBe("1")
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

  it("opens Files for a file made while the focus is in the panel, which folds to its icon", async () => {
    width = 1280
    let status: object = { _tag: "Idle" }
    const given: { view: () => object; generated?: unknown } = {
      view: () => ({ ...FIRST_VIEW, status }),
    }
    const { tell } = await opened(given)
    act(() => row("Roll back").focus())
    given.generated = FILES
    status = { _tag: "Running" }
    await tell({ _tag: "BlockStatusChanged", block: "first", status })
    expect(split().dataset.files).toBe("shown")
    expect(panel()).toBeNull()
    expect(active()).toBe(icon()!)
  })

  it.each([
    { name: "the panel isn't wanted", wide: 1280, settings: { contentsWithChapters: false } },
    { name: "there is room for both", wide: 1600, settings: {} },
    {
      name: "there is no list",
      wide: 1280,
      settings: { contentsWithoutChapters: true },
      document: NO_LIST,
    },
  ])("opens Files as before where $name", async ({ wide, settings, document = CHAPTERS }) => {
    width = wide
    await opened({ document, generated: FILES, settings })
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

  const reload = async (given: Given = {}) => {
    act(() => void window.dispatchEvent(new window.Event("pagehide")))
    await leave()
    return opened({ generated: FILES, ...given })
  }

  it("leaves a narrow window's Files or runbook, and the contents over it, across a reload", async () => {
    width = 1100
    const first = await opened({ generated: FILES })
    await first.user.click(filesButton())

    const second = await reload()
    expect(split().dataset.narrow).toBe("files")
    expect(panel()).toBeNull()
    await second.user.click(count())

    const third = await reload()
    expect(split().dataset.narrow).toBe("files")
    expect(isOver()).toBe(true)
    expect(rows()).toContain(active())
    await third.user.click(hide())
    await third.user.click(screen.getByRole("button", { name: "Back to runbook" }))
    await commandB()

    await reload()
    expect(split().dataset.narrow).toBe("runbook")
    expect(isOver()).toBe(true)
    expect(rows()).toContain(active())
  })

  it("opens nothing over the page, and saves nothing, where a reload finds room", async () => {
    width = 1100
    const unwanted = { settings: { contentsWithChapters: false } }
    await opened({ generated: FILES, ...unwanted })
    await commandB()
    expect(isOver()).toBe(true)

    width = 1700
    const { changes } = await reload(unwanted)
    expect(panel()).toBeNull()
    expect(changes()).toEqual([])
  })
})

describe("the Contents button over Files", () => {
  it("stands after Back to runbook, opens the contents over Files and takes a choice back to the runbook", async () => {
    width = 1100
    const { user } = await opened()
    await user.click(filesButton())
    const back = inFiles().getByRole("button", { name: "Back to runbook" })
    const title = inFiles().getByRole("heading", { name: "Files" })
    const button = filesContents()
    const [first, second] = inFiles().getAllByRole("button")
    expect(first).toBe(back)
    expect(second).toBe(button)
    expect(button.compareDocumentPosition(title)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(button.querySelector("svg")).not.toBeNull()
    expect(button.hasAttribute("data-find-ignore")).toBe(true)

    await user.click(button)
    expect(isOver()).toBe(true)
    expect(rows()).toContain(active())
    expect(split().dataset.narrow).toBe("files")
    await user.keyboard("{Escape}")
    expect(panel()).toBeNull()
    expect(active()).toBe(button)

    await user.click(button)
    await user.click(row("Hand over"))
    expect(panel()).toBeNull()
    expect(split().dataset.narrow).toBe("runbook")
    expect(active().textContent).toBe("Hand over")
    expect(inFiles().queryByRole("button", { name: "Contents" })).toBeNull()
  })

  it.each([
    { where: "before Files covers the runbook", at: 1100, document: CHAPTERS, press: false },
    { where: "over a runbook with no contents", at: 1100, document: NO_LIST, press: true },
    { where: "with Files beside the runbook", at: 1440, document: CHAPTERS, press: true },
  ])("isn't in the page $where", async ({ at, document, press }) => {
    width = at
    const { user } = await opened({ document })
    if (press) {
      await user.click(filesButton())
      const { files, narrow } = split().dataset
      expect([files, narrow]).toContainEqual(expect.stringMatching(/^(shown|files)$/))
    }
    expect(inFiles().queryByRole("button", { name: "Contents" })).toBeNull()
  })

  it("takes the focus as the panel closes, where nothing had it as the panel opened", async () => {
    Object.defineProperty(window.Element.prototype, "checkVisibility", {
      configurable: true,
      value(this: Element) {
        const inSplit = this.closest('[data-testid="files-split"]') !== null
        return !inSplit || this.closest("aside") !== null || split().dataset.narrow !== "files"
      },
    })
    onTestFinished(() => void Reflect.deleteProperty(window.Element.prototype, "checkVisibility"))
    width = 1100
    const { user } = await opened()
    await user.click(filesButton())
    act(() => active().blur())
    await commandB()
    await user.keyboard("{Escape}")
    expect(active()).toBe(filesContents())
  })
})

describe("opening and closing it", () => {
  it("opens from each control onto the row the reader is at, and ⌘B gives the focus back", async () => {
    width = 1280
    const { user, commands } = await opened()
    expect(active()).toBe(globalThis.document.body)
    expect(count().getAttribute("aria-label")).toBe("0 of 1 step done. Go to contents")
    expect(count().hasAttribute("aria-expanded")).toBe(false)
    expect(count().hasAttribute("aria-haspopup")).toBe(false)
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
    expect(active()).toBe(icon()!)

    for (const button of [barButton, icon]) {
      const pressed = button()!
      const heard: Array<EventTarget | null> = []
      const hear = ({ target }: FocusEvent) => void heard.push(target)
      act(() => active().blur())
      globalThis.document.addEventListener("focusin", hear)
      await user.click(pressed)
      globalThis.document.removeEventListener("focusin", hear)
      expect(heard.map((each) => (each === pressed ? "button" : each === active()))).toEqual([
        "button",
        true,
      ])
      expect(rows()).toContain(active())
      expect(isOver()).toBe(false)
      expect(button()).toBeNull()
      await user.click(hide())
      expect(panel()).toBeNull()
      expect(active()).toBe(icon()!)
    }

    act(() => count().focus())
    await user.keyboard("{Enter}")
    expect(panel()).not.toBeNull()
    expect(rows()).toContain(active())
  })

  it("leaves the focus on the page as it folds, in a session started again", async () => {
    width = 1280
    const { commands } = await opened()
    const before = globalThis.document.querySelector("main article")
    act(() => commands.sessions.resetSession())
    await waitFor(() => {
      const now = globalThis.document.querySelector("main article")
      expect(now !== null && now !== before).toBe(true)
    })
    await later()
    expect(panel()).not.toBeNull()
    act(() => screen.getByRole("button", { name: "Next chapter: Ship" }).focus())
    const focused = active()
    await commandB()
    expect(panel()).toBeNull()
    expect(active()).toBe(focused)
  })

  it("goes into the panel with the count, however often, and never closes it", async () => {
    width = 1280
    const { user, changes } = await opened()
    const first = panel()
    for (const press of [
      () => user.click(count()),
      () => user.click(count()),
      async () => {
        act(() => count().focus())
        await user.keyboard("{Enter}")
      },
    ]) {
      act(() => rows().at(-1)!.focus())
      await press()
      expect(panel()).toBe(first)
      expect(active()).toBe(marked() ?? rows()[0]!)
    }
    expect(changes()).toEqual([])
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
    expect(active()).toBe(icon()!)
  })

  it("holds back the repeats of a key that opened it, went into it or was down as it folded", async () => {
    width = 1280
    await opened({ settings: { contentsWithChapters: false } })
    const repeats = () => fireEvent.keyDown(active(), { key: "Enter", repeat: true })
    const letGo = () => void fireEvent.keyDown(globalThis.document.body, { key: "x" })
    for (const change of [
      async () => fireEvent.click(icon()!),
      async () => fireEvent.click(count()),
      () => resize(1100),
    ]) {
      letGo()
      expect(repeats()).toBe(true)
      await change()
      expect(repeats()).toBe(false)
    }
    expect(active()).toBe(icon()!)
  })

  it("takes the focus to a row as it is back, where there is no count", async () => {
    width = 1100
    await opened({ document: SHORT, settings: { contentsWithoutChapters: true } })
    act(() => icon()!.focus())
    await resize(1280)
    expect(isOver()).toBe(false)
    expect(rows()).toContain(active())
  })

  const click = (target: Element, detail: number) => {
    fireEvent.pointerDown(target)
    const moves = fireEvent.mouseDown(target, { detail })
    fireEvent.click(target, { detail })
    return moves
  }

  it.each([1100, 1280])(
    "opens once for a double click on the header's Contents at %i px, and hears the next click",
    async (wide) => {
      width = wide
      await opened({ document: SHORT })
      const contents = screen.getByRole("button", { name: "Contents" })
      expect(click(contents, 1)).toBe(true)
      const at = active()
      for (const detail of [2, 3]) expect(click(contents, detail)).toBe(false)
      expect(panel()).not.toBeNull()
      expect(active()).toBe(at)
      expect(click(row("Roll back"), 1)).toBe(true)
      expect(active()).toBe(screen.getByRole("heading", { name: "Roll back" }))
    },
  )

  it("does one thing for a double or triple click, and hears the next click and every key", async () => {
    width = 1100
    const { user } = await opened()
    for (const opener of [icon, barButton, count]) {
      for (const under of [() => rows().at(-1)!, hide, count, split]) {
        expect(click(opener()!, 1)).toBe(true)
        const at = active()
        expect(rows()).toContain(at)
        for (const detail of [2, 3]) expect(click(under(), detail)).toBe(false)
        expect(isOver()).toBe(true)
        expect(active()).toBe(at)
        click(count(), 1)
        expect(click(count(), 2)).toBe(false)
        const title = within(thePanel()).getByRole("heading", { name: "Contents" })
        for (const detail of [1, 2]) expect(click(title, detail)).toBe(true)
        expect(click(hide(), 1)).toBe(true)
        expect(panel()).toBeNull()
      }
    }

    await user.click(barButton()!)
    click(hide(), 1)
    for (const detail of [2, 3]) expect(click(barButton()!, detail)).toBe(false)
    expect(panel()).toBeNull()
    expect(active()).toBe(barButton()!)
    act(() => icon()!.focus())
    await user.keyboard("{Enter}")
    expect(isOver()).toBe(true)
    act(() => row("Chapter 2: Ship").focus())
    await user.keyboard("{Enter}")
    expect(panel()).toBeNull()
    const before = screen.getByRole("button", { name: "Previous chapter: Plan" })
    click(count(), 1)
    click(row("Hand over"), 1)
    expect(click(before, 2)).toBe(false)
    expect(before.isConnected).toBe(true)
    expect(active()).toBe(screen.getByRole("heading", { name: "Hand over" }))
    expect(click(before, 1)).toBe(true)
    expect(before.isConnected && !before.hasAttribute("disabled")).toBe(false)
  })

  it("keeps account of the focus through the rest of a double click", async () => {
    width = 1100
    const { user } = await opened()
    await user.click(barButton()!)
    fireEvent.click(hide(), { detail: 1 })
    fireEvent.pointerDown(barButton()!)
    fireEvent.mouseDown(barButton()!, { detail: 2 })
    expect(active()).toBe(barButton()!)
    await resize(1280)
    await later()
    expect(panel()).not.toBeNull()
    expect(active()).toBe(count())
  })

  it("gives the focus to the icon when it folds, and takes it to the count when it is back", async () => {
    width = 1280
    const { user } = await opened()
    act(() => row("Roll back").focus())
    await resize(1100)
    await later()
    expect(panel()).toBeNull()
    expect(active()).toBe(icon()!)
    await resize(1280)
    await later()
    expect(panel()).not.toBeNull()
    expect(active()).toBe(count())

    await resize(1100)
    act(() => barButton()!.focus())
    await resize(1280)
    await later()
    expect(active()).toBe(count())
    await user.click(row("Hand over"))
    const place = active()
    await resize(1100)
    await resize(1280)
    expect(active()).toBe(place)

    await resize(1600)
    await user.click(filesButton())
    await user.click(row("Hand over"))
    const beside = active()
    await resize(1599)
    await resize(1600)
    expect(active()).toBe(beside)
  })
})

describe("the page beside it", () => {
  it("keeps what was used last at its height as the panel comes and goes beside Files", async () => {
    width = 1700
    const { user } = await opened()
    await user.click(filesButton())
    await user.click(row("Hand over"))
    const place = active()
    const main = screen.getByRole("main")
    main.scrollTop = 400
    fireEvent.scroll(main)
    main.getBoundingClientRect = () => DOMRect.fromRect({ y: 100, height: 600 })
    place.getBoundingClientRect = () => {
      const wrapped = columns().dataset.contents === "shown" ? 900 : 700
      return DOMRect.fromRect({ y: wrapped - main.scrollTop, height: 20 })
    }
    const before = place.getBoundingClientRect().top
    await user.click(hide())
    expect(main.scrollTop).toBe(200)
    expect(place.getBoundingClientRect().top).toBe(before)
    await commandB()
    expect(place.getBoundingClientRect().top).toBe(before)
  })
})

describe("over the page", () => {
  /** Two windows with no room beside the runbook: a narrow one, and one with Files open. */
  const ROOMLESS = [
    { where: "under 1250 px", wide: 1100, files: "hidden" },
    { where: "with Files open under 1600 px", wide: 1440, files: "shown" },
  ]
  const roomless = async ({ wide, files }: (typeof ROOMLESS)[number], given: Given = {}) => {
    width = wide
    const window = await opened(given)
    if (files === "shown") await window.user.click(filesButton())
    expect(panel()).toBeNull()
    return window
  }
  const next = () => screen.getByRole("button", { name: /^Next chapter/ })

  it.each(ROOMLESS)(
    "opens $where from every control, on the row, and saves nothing",
    async (at) => {
      const { user, commands, changes } = await roomless(at)
      const palette = () =>
        commands.commands(commands.now()).find(({ id }) => id === "showContents")
      for (const press of [
        () => user.click(count()),
        () => user.click(barButton()!),
        () => user.click(icon()!),
        commandB,
        async () => act(() => commands.now().toggleContents()),
      ]) {
        expect(icon()!.hidden).toBe(false)
        expect(palette()).toMatchObject({ label: "Show Contents" })
        await press()
        expect(isOver()).toBe(true)
        expect(rows()).toContain(active())
        expect(icon()!.hidden).toBe(true)
        expect(barButton()).not.toBeNull()
        expect(columns().dataset.contents).toBe("hidden")
        expect(count().getAttribute("aria-label")).toBe("0 of 1 step done. Go to contents")
        expect(palette()).toMatchObject({ label: "Show Contents" })
        await user.click(hide())
        expect(panel()).toBeNull()
        expect(split().dataset.files).toBe(at.files)
      }
      expect(changes()).toEqual([])
    },
  )

  it.each(ROOMLESS)("goes $where once a chapter, a heading or a step is chosen", async (at) => {
    const { user, changes } = await roomless(at)
    for (const [name, place] of [
      ["Hand over", () => screen.getByRole("heading", { name: "Hand over" })],
      ["Chapter 1: Plan", () => screen.getByTestId("page-start")],
      ["First step", () => globalThis.document.getElementById("runbook-block-first")],
    ] as const) {
      await commandB()
      await user.click(row(name))
      expect(panel()).toBeNull()
      expect(active()).toBe(place() as HTMLElement)
      expect(split().dataset.files).toBe(at.files)
    }
    expect(changes()).toEqual([])
  })

  it("gives the focus back to where it was, however it is closed", async () => {
    const { user } = await roomless(ROOMLESS[0]!)
    const closes = [
      () => user.keyboard("{Escape}"),
      commandB,
      () => user.click(hide()),
      async () => {
        await user.click(within(thePanel()).getByRole("heading", { name: "Contents" }))
        expect(active()).toBe(globalThis.document.body)
        await user.keyboard("{Escape}")
      },
    ]
    for (const opens of [
      { from: next, open: commandB },
      { from: () => icon()!, open: () => user.click(icon()!) },
      { from: count, open: () => user.click(count()) },
    ])
      for (const close of closes) {
        act(() => opens.from().focus())
        await opens.open()
        expect(rows()).toContain(active())
        await close()
        expect(panel()).toBeNull()
        expect(active()).toBe(opens.from())
      }
    act(() => active().blur())
    await commandB()
    await user.keyboard("{Escape}")
    expect(active()).toBe(icon()!)
  })

  it("gives the focus to the bar's button, the count or the Menu where the ways before it aren't drawn", async () => {
    const { user } = await roomless(ROOMLESS[0]!)
    let gone = icon()!
    for (const way of [
      () => barButton()!,
      count,
      () => screen.getByRole("button", { name: "Menu" }),
    ]) {
      gone.style.display = "none"
      act(() => active().blur())
      await commandB()
      expect(isOver()).toBe(true)
      await user.keyboard("{Escape}")
      expect(active()).toBe(way())
      gone = way()
    }
  })

  it("closes on a press beside it, which does what it presses, and stays on one on the count or the bar's button", async () => {
    const { user, tell } = await roomless(ROOMLESS[0]!)
    await commandB()
    const first = panel()
    for (const button of [count, () => barButton()!]) {
      await user.click(button())
      expect(panel()).toBe(first)
      expect(rows()).toContain(active())
    }
    act(() => barButton()!.focus())
    expect(panel()).toBeNull()
    expect(active()).toBe(barButton()!)

    await commandB()
    await user.click(next())
    expect(panel()).toBeNull()
    expect(screen.queryByRole("button", { name: "Previous chapter: Plan" })).not.toBeNull()

    await user.click(count())
    await tell({ _tag: "ReloadHeldChanged", held: { _tag: "Running", blocks: ["first"] } })
    const held = () => globalThis.document.querySelector('[data-notice="file"]')
    expect(held()).not.toBeNull()
    await user.click(filesButton())
    expect(panel()).toBeNull()
    expect(split().dataset.narrow).toBe("files")
    await tell({ _tag: "ReloadHeldChanged" })
    expect(held()).toBeNull()
    expect(split().dataset.narrow).toBe("files")
    await user.click(count())
    expect(isOver()).toBe(true)
    await user.click(row("Hand over"))
    expect(panel()).toBeNull()
    expect(split().dataset.narrow).toBe("runbook")
  })

  it("closes on a press where nothing takes the focus, and as the runbook has no list any more", async () => {
    const { user, commands } = await roomless(ROOMLESS[0]!)
    await commandB()
    await user.click(screen.getByRole("main"))
    expect(panel()).toBeNull()
    expect(active()).toBe(globalThis.document.body)

    await commandB()
    expect(isOver()).toBe(true)
    act(() => commands.publish("contents", undefined))
    expect(panel()).toBeNull()
    expect(icon()).toBeNull()
  })

  it("closes as the focus leaves it, and not as another app comes to the front", async () => {
    const { user, commands } = await roomless(ROOMLESS[0]!)
    act(() => next().focus())
    await commandB()
    const at = active()
    act(() => {
      fireEvent.blur(at)
      fireEvent.blur(window)
      fireEvent.focus(window)
      fireEvent.focusIn(at)
    })
    expect(isOver()).toBe(true)

    await user.tab()
    expect(panel()).toBeNull()
    expect(active()).toBe(barButton()!)
    await user.keyboard("{Enter}")
    expect(isOver()).toBe(true)
    await user.tab({ shift: true })
    expect(active()).toBe(hide())
    expect(isOver()).toBe(true)
    await user.tab({ shift: true })
    expect(panel()).toBeNull()
    expect(active()).not.toBe(globalThis.document.body)

    await commandB()
    act(() => commands.published.get().nextStep!.run(true))
    expect(panel()).toBeNull()
    expect(active().id).toBe("runbook-block-first")
  })

  it("closes as an embedded page takes the focus", async () => {
    await roomless(ROOMLESS[0]!)
    await commandB()
    const page = globalThis.document.createElement("webview")
    screen.getByRole("main").append(page)
    // The embedded page raises no focusin here, and jsdom's focus() would.
    Object.defineProperty(globalThis.document, "activeElement", {
      configurable: true,
      get: () => page,
    })
    try {
      act(() => void fireEvent.blur(window))
    } finally {
      Reflect.deleteProperty(globalThis.document, "activeElement")
    }
    expect(panel()).toBeNull()
    expect(active()).toBe(globalThis.document.body)
  })

  it.each([
    { by: "the Files button", cover: (user: User) => user.click(filesButton()) },
    { by: "Find", cover: async () => act(() => coverRunbook(true)) },
  ])("marks the step gone to while $by has Files over the runbook", async ({ cover }) => {
    Object.defineProperty(window.Element.prototype, "checkVisibility", {
      configurable: true,
      value(this: Element) {
        return this.closest("main") === null || split().dataset.narrow !== "files"
      },
    })
    onTestFinished(() => void Reflect.deleteProperty(window.Element.prototype, "checkVisibility"))
    const { user } = await roomless(ROOMLESS[0]!)
    act(() => tellJumped(globalThis.document.getElementById("runbook-block-first")!))
    await cover(user)
    expect(split().dataset.narrow).toBe("files")
    await commandB()
    await later()
    expect(marked()).toBe(row("First step"))
    expect(active()).toBe(row("First step"))
  })

  it("stands beside the page once there is room and it is wanted, with the focus on its row", async () => {
    const { user, changes } = await roomless(ROOMLESS[1]!)
    await user.click(count())
    act(() => row("Hand over").focus())
    const [first, at] = [panel(), active()]
    await resize(1600)
    expect(panel()).toBe(first)
    expect(isOver()).toBe(false)
    expect(columns().dataset.contents).toBe("shown")
    expect(active()).toBe(at)
    await user.keyboard("{Escape}")
    expect(panel()).toBe(first)
    await resize(1440)
    expect(panel()).toBeNull()
    expect(active()).toBe(icon()!)

    await user.click(icon()!)
    await user.click(filesButton())
    expect(isOver()).toBe(false)
    expect(panel()).not.toBeNull()
    expect(changes()).toEqual([])
  })

  it("closes once there is room and it isn't wanted, and stays away", async () => {
    const { user, changes } = await roomless(ROOMLESS[1]!, {
      settings: { contentsWithChapters: false },
    })
    await user.click(count())
    await resize(1600)
    expect(panel()).toBeNull()
    expect(active()).toBe(icon()!)
    await resize(1440)
    expect(panel()).toBeNull()
    expect(changes()).toEqual([])
  })

  it("gives the focus back to where it was once Find has closed too", async () => {
    const { user } = await roomless(ROOMLESS[0]!)
    act(() => next().focus())
    await commandB()
    await user.keyboard(onMac() ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}")
    expect(panel()).toBeNull()
    expect(active()).toBe(screen.getByRole("textbox", { name: "Find in runbook" }))
    await user.keyboard("{Escape}")
    expect(active()).toBe(next())
  })
})

describe("the focus once Find or a dialog has been over the panel", () => {
  const withKey = (key: string) => (onMac() ? `{Meta>}${key}{/Meta}` : `{Control>}${key}{/Control}`)

  it("goes to Find's field as Find goes on to a match, and the panel closes, but not without a match", async () => {
    width = 1200
    const { user, commands } = await opened()
    const field = () => screen.getByRole("textbox", { name: "Find in runbook" })
    const counted = () => screen.getByTestId("find-status").textContent
    for (const [words, closes] of [
      ["nowhere", false],
      ["o", true],
    ] as const) {
      await user.keyboard(withKey("f"))
      await user.clear(field())
      await user.type(field(), words)
      await commandB()
      expect(isOver()).toBe(true)
      expect(rows()).toContain(active())
      const [, of] = /^1 of (\d+)/.exec(counted()) ?? []
      act(() => void commands.run("findNext"))
      if (closes) expect(counted()).toStartWith(`2 of ${of}`)
      expect(panel() === null).toBe(closes)
      if (closes) expect(active()).toBe(field())
      else await commandB()
    }
  })

  it("opens on the row of the text Find went to by itself, once Find has closed", async () => {
    width = 1100
    const { user } = await opened()
    await commandB()
    await user.click(row("Hand over"))
    await user.keyboard(withKey("f"))
    await user.type(screen.getByRole("textbox", { name: "Find in runbook" }), "Roll back")
    await later(400)
    await user.keyboard("{Escape}")
    await commandB()
    expect(active()).toBe(row("Roll back"))
  })

  it("goes to the heading of Files as Find closes, where Find has drawn the Contents button anew", async () => {
    Object.defineProperty(window.Element.prototype, "checkVisibility", {
      configurable: true,
      value(this: Element) {
        return this.closest("main") === null || split().dataset.narrow !== "files"
      },
    })
    onTestFinished(() => void Reflect.deleteProperty(window.Element.prototype, "checkVisibility"))
    width = 1100
    const { user } = await opened()
    await user.click(filesButton())
    await user.click(filesContents())
    await user.keyboard("{Escape}")
    const button = filesContents()
    await user.keyboard(withKey("f"))
    const field = screen.getByRole("textbox", { name: "Find in runbook" })
    await user.type(field, "Hand over")
    await waitFor(() => expect(split().dataset.narrow).toBe("runbook"))
    await user.type(field, " nowhere")
    await waitFor(() => expect(split().dataset.narrow).toBe("files"))
    expect(filesContents()).not.toBe(button)
    await user.keyboard("{Escape}")
    await waitFor(() => expect(active()).toBe(inFiles().getByRole("heading", { name: "Files" })))
  })

  it("leaves the panel's rows out of what Find counts", async () => {
    width = 1280
    const { user } = await opened()
    expect(row("Hand over")).toBeDefined()
    await user.keyboard(withKey("f"))
    await user.type(screen.getByRole("textbox", { name: "Find in runbook" }), "Hand over")
    expect(screen.getByTestId("find-status").textContent).toBe("1 of 1 · Ship")
  })

  it.each([
    { button: "count of steps", document: CHAPTERS, name: "0 of 1 step done. Show contents" },
    { button: "Contents, in a runbook without steps", document: SHORT, name: "Contents" },
  ])(
    "goes to the header's $button as a dialog closes and the panel has gone",
    async ({ document, name }) => {
      width = 1280
      const { user } = await opened({ document })
      if (panel() === null) await commandB()
      rows()[0]!.focus()
      await user.keyboard(withKey("k"))
      expect(screen.getByRole("dialog").contains(active())).toBe(true)
      await resize(1200)
      expect(panel()).toBeNull()
      await user.keyboard("{Escape}")
      await later()
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(active().dataset["contents"]).toBe("header")
      expect(active().getAttribute("aria-label")).toBe(name)
    },
  )

  it("goes back to the row as a dialog closes and the panel is still there", async () => {
    width = 1280
    const { user } = await opened()
    const last = rows().at(-1)!
    last.focus()
    await user.keyboard(withKey("k"))
    await user.keyboard("{Escape}")
    await later()
    expect(active()).toBe(last)
  })
})

describe("the flash", () => {
  const flashed: Array<string> = []
  const { animate } = Element.prototype
  beforeEach(() => {
    flashed.length = 0
    Element.prototype.animate = function flashes(this: Element) {
      flashed.push(this.getAttribute("aria-label") ?? this.tagName)
      return {} as Animation
    }
  })
  afterEach(() => void Reflect.set(Element.prototype, "animate", animate))

  it("marks the icon as the panel folds by itself, and the panel as the count goes into it", async () => {
    width = 1280
    const { user } = await opened()
    await user.click(count())
    expect(flashed.splice(0)).toEqual(["Contents"])
    await user.click(hide())
    await user.click(count())
    expect(flashed.splice(0)).toEqual([])
    await user.click(filesButton())
    expect(flashed.splice(0)).toEqual(["Show contents"])
    await user.click(icon()!)
    await user.click(hide())
    expect(flashed.splice(0)).toEqual([])
    await user.click(filesButton())
    expect(flashed.splice(0)).toEqual([])
    await resize(1200)
    expect(flashed.splice(0)).toEqual(["Show contents"])
    await commandB()
    expect(flashed.splice(0)).toEqual([])
    await user.click(barButton()!)
    expect(flashed.splice(0)).toEqual(["Contents"])
  })
})

describe("the panel's rows", () => {
  it("is one Tab stop, moves with the arrows, Home, End and typing, and Esc does nothing", async () => {
    width = 1280
    const { user } = await opened()
    const names = rows().map((each) => each.textContent)
    expect(names.length).toBeGreaterThan(4)
    const stops = () => rows().flatMap((each) => (each.tabIndex === 0 ? [each.textContent] : []))
    expect(stops()).toEqual([marked()!.textContent])
    act(() => marked()!.focus())
    await user.keyboard("{Home}")
    expect(active()).toBe(rows()[0]!)
    await user.keyboard("{ArrowUp}")
    expect(active()).toBe(rows()[0]!)
    await user.keyboard("{ArrowDown}{ArrowDown}")
    expect(active()).toBe(rows()[2]!)
    expect(stops()).toEqual([names[2]!])
    await user.keyboard("{ArrowUp}")
    expect(active()).toBe(rows()[1]!)
    await user.keyboard("{End}")
    expect(active()).toBe(rows().at(-1)!)
    await user.keyboard("roll")
    expect(active()).toBe(row("Roll back"))
    await user.keyboard("{Escape}")
    expect(panel()).not.toBeNull()
    expect(active()).toBe(row("Roll back"))
    await user.keyboard("{Tab}")
    expect(thePanel().contains(active())).toBe(false)
    expect(stops()).toEqual([marked()!.textContent])
  })

  it("comes after the header and before the notice above the page as Tab goes through the window", async () => {
    width = 1440
    const { user, tell } = await opened()
    await tell({ _tag: "RunbookOnDiskChanged", runbookOnDisk: { _tag: "Changed", hash: HASH } })
    const notice = within(screen.getByRole("region", { name: "Runbook changed" }))
    act(() => screen.getByRole("button", { name: "Menu" }).focus())
    await user.tab()
    expect(active()).toBe(hide())
    await user.tab()
    expect(rows()).toContain(active())
    await user.tab()
    expect(active()).toBe(notice.getByRole("button", { name: "Reload" }))
    await user.tab()
    expect(active()).toBe(notice.getByRole("button", { name: "Dismiss" }))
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
    await commandB()
    await commandB()
    expect(active()).toBe(row("Hand over"))
  })

  it("keeps up with a step and a part while it is open, and the focus on its row or the one above", async () => {
    width = 1280
    let status: object = { _tag: "Idle" }
    const [part, hidden] = [{ index: 3 }, { index: 3, hidden: true }]
    const { tell } = await opened({
      document: HIDABLE,
      shown: [hidden],
      view: () => ({ ...FIRST_VIEW, status }),
    })
    const tells = async (next: object) => {
      status = next
      await tell({ _tag: "BlockStatusChanged", block: "first", status })
    }
    await tells({ _tag: "Running" })
    const last = rows().at(-1)!
    act(() => last.focus())
    expect(active()).toBe(last)
    expect(row("First step").getAttribute("aria-label")).toStartWith("First step, running")
    expect(thePanel().textContent).not.toContain("Only on the left")

    await tells({ _tag: "Done", outcome: "success" })
    await tell({ _tag: "ShownChanged", shown: part })
    expect(row("First step").getAttribute("aria-label")).toStartWith("First step, done")
    expect(active()).toBe(last)

    act(() => row("Only on the left").focus())
    await tell({ _tag: "ShownChanged", shown: hidden })
    expect(thePanel().textContent).not.toContain("Only on the left")
    expect(active()).toBe(last)
  })

  it("marks a row of the same chapter, and scrolls to it, but not under the focus or the pointer", async () => {
    width = 1280
    await opened()
    const list = within(thePanel()).getByTestId("contents-list")
    const size = (box: HTMLElement, sizes: Record<string, number>) => {
      for (const [name, value] of Object.entries(sizes))
        Object.defineProperty(box, name, { configurable: true, value })
    }
    size(list, { clientHeight: 60 })
    for (const [at, each] of rows().entries()) size(each, { offsetTop: at * 30, offsetHeight: 30 })
    fireEvent.click(row("Hand over"))
    await later()
    expect(list.scrollTop).toBe(rows().length * 30 - 60)

    const goTo = async (name: string) => {
      list.scrollTop = 0
      act(() => tellJumped(screen.getByRole("heading", { name })))
      await later()
      expect(marked()?.textContent).toBe(name)
    }
    act(() => rows()[0]!.focus())
    await goTo("Roll back")
    expect(list.scrollTop).toBe(0)
    act(() => active().blur())
    fireEvent.pointerEnter(list)
    await goTo("Hand over")
    expect(list.scrollTop).toBe(0)
    fireEvent.pointerLeave(list)
    await goTo("Roll back")
    expect(list.scrollTop).toBeGreaterThan(0)
  })

  it("opened with ⌘B while the session opens, shows its rows at once and takes the focus", async () => {
    width = 1280
    const read = Promise.withResolvers<void>()
    await opened({ settings: { contentsWithChapters: false }, read: read.promise })
    const column = () => screen.getByRole("main").parentElement!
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
    const list = () => within(thePanel()).getByTestId("contents-list")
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
    await resize(1100)
    await user.click(count())
    expect(isOver()).toBe(true)
    expect(thePanel().contains(notice())).toBe(true)
    await user.click(hide())
    expect(notice().classList.contains("fixed")).toBe(true)
  })

  const notice = () => screen.getByTestId("agent-indicator")
  async function withNotice() {
    const { main } = await opened({ settings: { agentAccess: true } })
    main.stream("WatchSettings", [
      { settings: { ...SETTINGS, agentAccess: true }, file: "/s.json", problems: [] },
    ])
    await waitFor(() => expect(notice()).toBeDefined())
  }
  const onNotice = (name: string) => within(notice()).getByRole("button", { name })
  const focusOn = (element: HTMLElement) => act(async () => element.focus())

  it.each(["AI agent access is on", "Turn off AI agent access"])(
    "keeps the focus on '%s' as the notice leaves the panel's foot and comes back",
    async (name) => {
      width = 1280
      await withNotice()
      await focusOn(onNotice(name))
      await resize(1100)
      expect(panel()).toBeNull()
      expect(active()).toBe(onNotice(name))
      await resize(1280)
      expect(thePanel().contains(notice())).toBe(true)
      expect(active()).toBe(onNotice(name))
    },
  )

  it("takes no focus that is elsewhere as it moves", async () => {
    width = 1280
    await withNotice()
    await focusOn(filesButton())
    await resize(1100)
    expect(active()).toBe(filesButton())
    await resize(1280)
    expect(active()).toBe(filesButton())
  })

  it("gives the focus to the panel's row where ⌘B opens the panel over the page", async () => {
    width = 1100
    await withNotice()
    await focusOn(onNotice("Turn off AI agent access"))
    await commandB()
    expect(thePanel().contains(notice())).toBe(true)
    expect(rows()).toContain(active())
  })

  it("leaves the focus on the way back where Escape closes the panel over the page", async () => {
    width = 1100
    await withNotice()
    const user = userEvent.setup()
    await user.click(count())
    await focusOn(onNotice("Turn off AI agent access"))
    await user.keyboard("{Escape}")
    expect(panel()).toBeNull()
    expect(active()).toBe(count())
  })
})
