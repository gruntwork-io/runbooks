import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { StepButton } = await import("./step-button.tsx")
afterEach(cleanup)

/** As a browser does: each keydown nobody prevents clicks what has the focus. */
const enter = (repeat: boolean) => {
  const on = document.activeElement ?? document.body
  if (fireEvent.keyDown(on, { key: "Enter", repeat })) fireEvent.click(on)
}
const holdEnter = () => {
  for (let turn = 0; turn < 8; turn++) enter(turn > 0)
}

type Given = Partial<Omit<Parameters<typeof StepButton>[0], "onPress">>
const drawn = (first: Given = {}) => {
  const pressed: string[] = []
  const at = (given: Given) => (
    <StepButton {...given} onPress={() => void pressed.push("press")}>
      Run
    </StepButton>
  )
  const { rerender } = render(at(first))
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Run" })
  button.focus()
  return { button, pressed, becomes: (given: Given) => rerender(at(given)) }
}

describe("a step's button", () => {
  it("keeps the focus and sends nothing while it is unavailable, and says so without disabled", () => {
    const { button, pressed, becomes } = drawn()
    becomes({ unavailable: true })
    fireEvent.click(button)
    expect(pressed).toEqual([])
    expect([button.getAttribute("aria-disabled"), button.disabled]).toEqual(["true", false])
    expect(document.activeElement).toBe(button)
    becomes({})
    expect(button.hasAttribute("aria-disabled")).toBe(false)
  })

  it("takes a held Enter as one press, and the next press as another", () => {
    const { pressed } = drawn()
    holdEnter()
    expect(pressed).toHaveLength(1)
    enter(false)
    expect(pressed).toHaveLength(2)
  })

  it("takes no press from an Enter that went down while it was unavailable and is still held", () => {
    const { pressed, becomes } = drawn({ unavailable: true })
    enter(false)
    becomes({})
    enter(true)
    enter(true)
    expect(pressed).toEqual([])
    enter(false)
    expect(pressed).toHaveLength(1)
  })

  it("takes a double click as one press", () => {
    const { button, pressed } = drawn()
    for (const detail of [1, 2]) {
      fireEvent.mouseDown(button, { detail })
      fireEvent.click(button, { detail })
    }
    expect(pressed).toHaveLength(1)
  })

  const FILLED = [
    "bg-muted",
    "border-border",
    "hover:bg-muted",
    "hover:text-muted-foreground",
    "text-muted-foreground",
  ]
  const UNFILLED = [
    "bg-transparent",
    "border-border",
    "dark:bg-transparent",
    "dark:border-input",
    "dark:hover:bg-transparent",
    "hover:bg-transparent",
    "hover:text-muted-foreground",
    "text-muted-foreground",
  ]
  it.each([
    ["default", FILLED],
    ["destructive", FILLED],
    ["outline", UNFILLED],
  ] as const)(
    "has only muted colours, unfaded, on an unavailable %s button",
    (variant, colours) => {
      const names = drawn({ variant, unavailable: true }).button.className.split(" ")
      const colour = /^(?:dark:|hover:)*(?:bg|border|text)-(?!sm$)/
      expect(names.filter((name) => colour.test(name)).sort()).toEqual([...colours])
      expect(names.filter((name) => name.includes("opacity"))).toEqual(["disabled:opacity-50"])
    },
  )
})
