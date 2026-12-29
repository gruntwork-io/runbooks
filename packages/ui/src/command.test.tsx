import { afterAll, describe, expect, it } from "bun:test"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, createEvent, fireEvent, render, screen } = await import("@testing-library/react")
const { CommandItem, CommandList, CommandRoot } = await import("./command.tsx")

describe("the shared list's highlighted row", () => {
  it("has a 2 px bar of the ring's colour at its start, which no other row draws", () => {
    render(
      <CommandRoot>
        <CommandList>
          <CommandItem value="one">One</CommandItem>
          <CommandItem value="two">Two</CommandItem>
        </CommandList>
      </CommandRoot>,
    )
    const [first, second] = screen.getAllByRole("option")
    expect([first?.dataset["selected"], second?.dataset["selected"]]).toEqual(["true", "false"])
    const bar = first!.className.split(" ").filter((name) => name.includes("before:"))
    expect(bar.sort()).toEqual(
      ["absolute", "bg-ring", "inset-y-1", "left-0", "w-0.5"].map(
        (utility) => `data-[selected=true]:before:${utility}`,
      ),
    )
    cleanup()
  })
})

function pointerMove(element: Element, movementX: number) {
  const event = createEvent.pointerMove(element, { pointerType: "mouse" })
  Object.defineProperties(event, { movementX: { value: movementX }, movementY: { value: 0 } })
  fireEvent(element, event)
}

describe("the shared list's pointer", () => {
  it("takes the highlight only when it moves, and tells the caller of each event", () => {
    let told = 0
    render(
      <CommandRoot>
        <CommandList onPointerMoveCapture={() => told++}>
          <CommandItem value="one">One</CommandItem>
          <CommandItem value="two">Two</CommandItem>
        </CommandList>
      </CommandRoot>,
    )
    const second = screen.getByRole("option", { name: "Two" })
    fireEvent.wheel(second)
    fireEvent.pointerEnter(second)
    fireEvent.mouseEnter(second)
    pointerMove(second, 0)
    expect([second.dataset["selected"], told]).toEqual(["false", 1])
    pointerMove(second, 1)
    expect([second.dataset["selected"], told]).toEqual(["true", 2])
    cleanup()
  })
})
