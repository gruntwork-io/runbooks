import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { EngineClient } from "@runbooks/core/protocol"
import { installDom } from "../testDom.ts"
import type { ContentsRow } from "./rows.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { makeWindowCommands, WindowCommandsContext } = await import("../palette/windowCommands.ts")
const { onMac } = await import("../palette/shortcut.ts")
const { ContentsMenu, ContentsShortcut, HeaderContentsButton } = await import("./contentsMenu.tsx")

// Radix keeps a closing menu on the page until its animation ends, which jsdom never runs.
const computed = getComputedStyle
beforeEach(() =>
  Reflect.set(globalThis, "getComputedStyle", (element: Element) => {
    const style = computed(element)
    return new Proxy(style, {
      get: (target, key) => (key === "animationName" ? "none" : Reflect.get(target, key)),
    })
  }),
)
afterEach(async () => {
  cleanup()
  // A menu unmounted while open gives the focus back a tick later.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 10)
  })
  Reflect.set(globalThis, "getComputedStyle", computed)
})

const step = (index: number, name: string): ContentsRow => ({
  kind: "step",
  key: `step-${index}`,
  index,
  name,
  sign: "notDone",
  why: undefined,
  next: false,
  outside: true,
  heading: undefined,
})

const ROWS = [step(1, "Alpha"), step(2, "Bravo"), step(3, "Charlie")]

function open({ rows = ROWS as ReadonlyArray<ContentsRow>, button = true } = {}) {
  const commands = makeWindowCommands({} as EngineClient, [])
  const landed: Array<unknown> = []
  commands.publish("navigation", {
    pages: undefined,
    showHidden: (target) => {
      landed.push(target)
      return false
    },
  })
  const publish = (next: ReadonlyArray<ContentsRow> | undefined) =>
    commands.publish(
      "contents",
      next === undefined ? undefined : { rows: next, here: () => "step-2", onMoved: NO_MOVES },
    )
  publish(rows)
  render(
    <WindowCommandsContext value={commands}>
      <input aria-label="Field" />
      {button ? (
        <ContentsMenu place="header">
          <button type="button">Count</button>
        </ContentsMenu>
      ) : null}
      <button type="button" className="header-menu">
        Menu
      </button>
      <ContentsShortcut />
    </WindowCommandsContext>,
  )
  return { commands, landed, publish: (next: typeof rows) => act(() => publish(next)) }
}

const settled = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 50)
      }),
  )

const shortcut = (more: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "b",
    ...(onMac() ? { metaKey: true } : { ctrlKey: true }),
    ...more,
  })

const menu = () => screen.queryByRole("menu", { name: "Contents" })
const focused = () => document.activeElement?.getAttribute("aria-label")
const field = () => screen.getByRole("textbox", { name: "Field" })
const count = () => screen.getByRole("button", { name: "Count" })

async function pressShortcut() {
  shortcut()
  await settled()
}

const NO_MOVES = () => () => {}

describe("the contents list as a menu", () => {
  it("opens from a field with ⌘B on the row the reader is at, and gives the field back", async () => {
    open()
    field().focus()
    await pressShortcut()
    expect(focused()).toBe("Bravo, not done")
    expect(count().getAttribute("aria-expanded")).toBe("true")
    await pressShortcut()
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(field())
    await pressShortcut()
    await userEvent.setup().keyboard("{Escape}")
    await settled()
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(field())
  })

  it("gives the focus to its button when it was opened by it, or nothing had the focus", async () => {
    const user = userEvent.setup()
    open()
    await user.click(count())
    expect(focused()).toBe("Bravo, not done")
    await user.keyboard("{Escape}")
    await settled()
    expect(document.activeElement).toBe(count())
    count().blur()
    await pressShortcut()
    await user.keyboard("{Escape}")
    await settled()
    expect(document.activeElement).toBe(count())
  })

  it("opens over the Menu when no button of its own is drawn, and gives the Menu back", async () => {
    const { commands } = open({ button: false })
    await pressShortcut()
    expect(commands.contentsMenu.get().place).toBe("menu")
    expect(menu()).not.toBeNull()
    await pressShortcut()
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Menu" }))
  })

  it.each([
    ["a dialog", <div role="dialog" key="d" />],
    ["another menu", <div role="menu" key="m" />],
    ["the palette", <div role="dialog" key="p" data-state="open" />],
  ])("doesn't open over %s", async (_, over) => {
    open()
    render(over)
    await pressShortcut()
    expect(menu()).toBeNull()
  })

  it("counts a held ⌘B once, and holds its repeats from the list and the field", async () => {
    open()
    field().focus()
    await pressShortcut()
    for (let held = 0; held < 4; held++) expect(shortcut({ repeat: true })).toBe(false)
    expect(menu()).not.toBeNull()
    // ⌘ came up first: the "b" still down is not typed into the list.
    expect(
      fireEvent.keyDown(document.activeElement!, { key: "b", repeat: true, ctrlKey: false }),
    ).toBe(false)
    await settled()
    expect(focused()).toBe("Bravo, not done")
  })

  it.each(["Enter", " "])(
    "doesn't choose with the %j that opened it, while it is held",
    async (key) => {
      const { landed } = open()
      act(() => count().focus())
      fireEvent.keyDown(count(), { key })
      await settled()
      expect(focused()).toBe("Bravo, not done")
      for (let held = 0; held < 4; held++)
        fireEvent.keyDown(document.activeElement!, { key, repeat: true })
      await settled()
      expect(menu()).not.toBeNull()
      expect(landed).toEqual([])
      fireEvent.keyDown(document.activeElement!, { key })
      await settled()
      expect(menu()).toBeNull()
      expect(landed).toEqual([2])
    },
  )

  it("goes where a row says once it has closed, and leaves the focus there", async () => {
    const user = userEvent.setup()
    const { landed } = open()
    field().focus()
    await pressShortcut()
    await user.click(within(menu()!).getByRole("menuitem", { name: "Charlie, not done" }))
    await settled()
    expect(menu()).toBeNull()
    expect(landed).toEqual([3])
    expect(document.activeElement).not.toBe(field())
  })

  it("keeps the focus on its row while rows come and go, or on the nearest one above", async () => {
    const { publish } = open()
    await pressShortcut()
    publish([step(0, "Zulu"), ...ROWS])
    expect(focused()).toBe("Bravo, not done")
    publish([ROWS[0]!, ROWS[2]!])
    expect(focused()).toBe("Alpha, not done")
    await userEvent.setup().keyboard("{ArrowDown}")
    expect(focused()).toBe("Charlie, not done")
    publish([ROWS[1]!])
    expect(focused()).toBe("Bravo, not done")
  })

  it("goes to the ends of the list with Home and End, and to a chapter or a step as its title is typed", async () => {
    const plan: ContentsRow = {
      kind: "chapter",
      key: "chapter-0",
      page: 0,
      noun: "Part",
      name: "Plan",
      done: 0,
      total: 1,
      failed: 0,
      cantRun: 0,
      current: true,
    }
    open({ rows: [plan, ...ROWS] })
    await pressShortcut()
    const user = userEvent.setup()
    await user.keyboard("{Home}")
    expect(focused()).toStartWith("Part 1: Plan")
    await user.keyboard("{End}")
    expect(focused()).toBe("Charlie, not done")
    await user.keyboard("pl")
    await settled()
    expect(focused()).toStartWith("Part 1: Plan")
    await user.keyboard("{Escape}")
    await pressShortcut()
    await user.keyboard("char")
    await settled()
    expect(focused()).toBe("Charlie, not done")
  })

  it("shows the new rows of a runbook that was read again", async () => {
    const { publish } = open()
    await pressShortcut()
    publish([step(7, "Delta")])
    expect(within(menu()!).getAllByRole("menuitem")).toHaveLength(1)
    expect(focused()).toBe("Delta, not done")
  })

  it("is nothing without a list: ⌘B does nothing and no button stands in the count's place", async () => {
    const { commands } = open({ button: false })
    act(() => commands.publish("contents", undefined))
    await pressShortcut()
    expect(menu()).toBeNull()
    expect(commands.contentsMenu.get().place).toBeUndefined()
  })

  it("stands where the count would be only without chapters", async () => {
    const commands = makeWindowCommands({} as EngineClient, [])
    render(
      <WindowCommandsContext value={commands}>
        <HeaderContentsButton />
      </WindowCommandsContext>,
    )
    const publish = (rows: ReadonlyArray<ContentsRow>) =>
      act(() => commands.publish("contents", { rows, here: () => undefined, onMoved: NO_MOVES }))
    expect(screen.queryByRole("button", { name: "Contents" })).toBeNull()
    publish(ROWS)
    const button = screen.getByRole("button", { name: "Contents" })
    expect(button.getAttribute("aria-expanded")).toBe("false")
    publish([
      {
        kind: "chapter",
        key: "chapter-0",
        page: 0,
        noun: "part",
        name: "One",
        done: 0,
        total: 0,
        failed: 0,
        cantRun: 0,
        current: true,
      },
      ...ROWS,
    ])
    expect(screen.queryByRole("button", { name: "Contents" })).toBeNull()
  })

  it("is in the palette as Show Contents while there is a list", async () => {
    const commands = makeWindowCommands({} as EngineClient)
    const found = () =>
      commands.commands(commands.now()).find((command) => command.id === "showContents")
    render(<input aria-label="Field" />)
    expect(found()).toBeUndefined()
    commands.publish("contents", { rows: ROWS, here: () => undefined, onMoved: NO_MOVES })
    expect(found()).toMatchObject({ label: "Show Contents" })
    commands.run("showContents")
    expect(commands.contentsMenu.get().place).toBe("menu")
  })
})
