import { afterAll, afterEach, describe, expect, it } from "bun:test"
import type { EngineClient } from "@runbooks/core/protocol"
import { installDom } from "../testDom.ts"
import type { ContentsRow } from "./rows.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { makeWindowCommands, WindowCommandsContext } = await import("../palette/windowCommands.ts")
const { ContentsPanel } = await import("./contentsPanel.tsx")
const { ignoreRepeatedClicks } = await import("@runbooks/ui/repeated-clicks")
quickTimers()
afterEach(cleanup)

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
const [ZULU, ALPHA] = [step(0, "Zulu"), step(1, "Alpha")]
const [BRAVO, CHARLIE] = [step(2, "Bravo"), step(3, "Charlie")]

function open() {
  const commands = makeWindowCommands({} as EngineClient, [])
  const publish = (rows: ReadonlyArray<ContentsRow>) =>
    act(() => commands.publish("contents", { rows, here: () => "step-2", onMoved: () => () => {} }))
  publish([ALPHA, BRAVO, CHARLIE])
  render(
    <WindowCommandsContext value={commands}>
      <ContentsPanel
        commands={commands}
        over={false}
        onHide={() => {}}
        onGoneWithFocus={() => {}}
      />
    </WindowCommandsContext>,
  )
  act(() => screen.getByRole("button", { name: "Bravo, not done" }).focus())
  return publish
}

const focused = () => document.activeElement?.getAttribute("aria-label")

describe("the focus in the contents", () => {
  it("stays on its row while rows come and go, or goes to the nearest one above", async () => {
    const publish = open()
    publish([ZULU, ALPHA, BRAVO, CHARLIE])
    expect(focused()).toBe("Bravo, not done")
    publish([ZULU, ALPHA, CHARLIE])
    expect(focused()).toBe("Alpha, not done")
    await userEvent.setup().keyboard("{ArrowDown}")
    expect(focused()).toBe("Charlie, not done")
    publish([BRAVO])
    expect(focused()).toBe("Bravo, not done")
    publish([CHARLIE, ZULU, ALPHA, BRAVO])
    publish([CHARLIE, ZULU])
    expect(focused()).toBe("Zulu, not done")
  })

  it("goes to the nearest row above after the rest of a double click beside the rows, and nowhere after a press there", () => {
    const publish = open()
    const heading = screen.getByRole("heading", { name: "Contents" })
    ignoreRepeatedClicks()
    fireEvent.pointerDown(heading)
    fireEvent.mouseDown(heading, { detail: 2 })
    publish([ALPHA, CHARLIE])
    expect(focused()).toBe("Alpha, not done")
    fireEvent.pointerDown(heading)
    fireEvent.mouseDown(heading, { detail: 1 })
    act(() => (document.activeElement as HTMLElement).blur())
    publish([CHARLIE])
    expect(focused()).toBe(null)
  })

  it("goes to the title that is typed, or to the next with that letter, and Space alone presses the row", async () => {
    const publish = open()
    publish([step(4, "Set up"), step(5, "Ship it"), step(6, "Ship now")])
    const user = userEvent.setup()
    const pause = () =>
      act(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1050)
          }),
      )
    act(() => screen.getByRole("button", { name: "Set up, not done" }).focus())
    await user.keyboard("s")
    expect(focused()).toBe("Ship it, not done")
    await user.keyboard("s")
    expect(focused()).toBe("Ship now, not done")
    await pause()
    await user.keyboard("ship n")
    expect(focused()).toBe("Ship now, not done")
    await pause()
    expect(fireEvent.keyDown(document.activeElement!, { key: " " })).toBe(true)
    await user.keyboard("s")
    expect(focused()).toBe("Set up, not done")
  })

  it("goes to the new rows of a runbook that was read again", () => {
    open()([step(7, "Delta")])
    expect(document.querySelectorAll("[data-key]")).toHaveLength(1)
    expect(focused()).toBe("Delta, not done")
  })
})
