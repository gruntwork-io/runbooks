import { afterAll, afterEach, describe, expect, it } from "bun:test"
import type { EngineClient } from "@runbooks/core/protocol"
import { installDom } from "../testDom.ts"
import type { PanelAsked, PanelStands } from "./open.ts"
import type { ContentsRow } from "./rows.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { makeWindowCommands, WindowCommandsContext } = await import("../palette/windowCommands.ts")
const { onMac } = await import("../palette/shortcut.ts")
const { OpensContents, HeaderContentsButton, useContentsShortcut } =
  await import("./contentsButtons.tsx")
afterEach(cleanup)

const CHAPTER: ContentsRow = {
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
}
const STEP: ContentsRow = {
  kind: "step",
  key: "step-1",
  index: 1,
  name: "Alpha",
  sign: "notDone",
  why: undefined,
  next: false,
  outside: true,
  heading: undefined,
}

function Shortcut({ commands }: { readonly commands: ReturnType<typeof makeWindowCommands> }) {
  useContentsShortcut(commands)
  return null
}

function open(stands: PanelStands | undefined = "away") {
  const commands = makeWindowCommands({} as EngineClient)
  const asked: Array<string> = []
  const publish = (rows: ReadonlyArray<ContentsRow> | undefined, next = stands) => {
    commands.publish(
      "contents",
      rows === undefined ? undefined : { rows, here: () => undefined, onMoved: () => () => {} },
    )
    commands.publish(
      "contentsPanel",
      rows === undefined || next === undefined
        ? undefined
        : {
            stands: next,
            open: (by: PanelAsked) => asked.push(`open by ${by}`),
            close: (by: PanelAsked) => asked.push(`close by ${by}`),
          },
    )
  }
  publish([STEP])
  render(
    <WindowCommandsContext value={commands}>
      <input aria-label="Field" />
      <OpensContents place="bar">
        <button type="button">Bar</button>
      </OpensContents>
      <HeaderContentsButton />
      <Shortcut commands={commands} />
    </WindowCommandsContext>,
  )
  return {
    commands,
    asked,
    publish: (...next: Parameters<typeof publish>) => act(() => publish(...next)),
  }
}

const shortcut = (more: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "b",
    ...(onMac() ? { metaKey: true } : { ctrlKey: true }),
    ...more,
  })
const headerButton = () => screen.queryByRole("button", { name: "Contents" })

describe("what opens the contents", () => {
  it("opens it with a button and never closes it, and opens or closes it with ⌘B and the palette", async () => {
    const user = userEvent.setup()
    const { commands, asked, publish } = open()
    for (const [stands, by] of [
      ["away", "open by key"],
      ["over", "close by key"],
      ["beside", "close by key"],
    ] as const) {
      publish([STEP], stands)
      await user.click(screen.getByRole("button", { name: "Bar" }))
      await user.click(headerButton()!)
      shortcut()
      commands.run("showContents")
      expect(asked.splice(0)).toEqual(["open by press", "open by press", by, by])
    }
  })

  it.each([
    ["a dialog", <div role="dialog" key="d" />],
    ["a menu", <div role="menu" key="m" />],
    ["the palette", <div role="dialog" key="p" data-state="open" />],
  ])("does nothing with ⌘B under %s", (_, over) => {
    const { asked } = open()
    render(over)
    shortcut()
    expect(asked).toEqual([])
  })

  it("counts a held ⌘B once, and holds its repeats from the list and the field", () => {
    const { asked } = open()
    screen.getByRole("textbox", { name: "Field" }).focus()
    shortcut()
    for (let held = 0; held < 4; held++) expect(shortcut({ repeat: true })).toBe(false)
    // ⌘ came up first: the "b" still down is typed nowhere.
    const typed = { key: "b", repeat: true, ctrlKey: false }
    expect(fireEvent.keyDown(document.activeElement!, typed)).toBe(false)
    expect(asked).toEqual(["open by key"])
  })

  it("is nothing without a list: no button in the count's place, no ⌘B and no command", () => {
    const { commands, asked, publish } = open()
    const command = () =>
      commands.commands(commands.now()).find((each) => each.id === "showContents")
    expect(command()).toMatchObject({ label: "Show Contents" })
    publish(undefined)
    expect(headerButton()).toBeNull()
    expect(command()).toBeUndefined()
    shortcut()
    expect(commands.run("showContents")).toBe(false)
    expect(asked).toEqual([])
  })

  it("stands where the count would be only without chapters", () => {
    const { publish } = open()
    expect(headerButton()).not.toBeNull()
    publish([CHAPTER, STEP])
    expect(headerButton()).toBeNull()
  })
})
