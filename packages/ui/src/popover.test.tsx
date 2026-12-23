import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { Popover, PopoverContent, PopoverTrigger } = await import("./popover.tsx")
afterEach(cleanup)

function Pick({ onEscape }: { onEscape?: (event: KeyboardEvent) => void }) {
  return (
    <section data-testid="holder">
      <Popover>
        <PopoverTrigger asChild>
          <button type="button">Choose</button>
        </PopoverTrigger>
        <PopoverContent className="w-[350px] p-0" align="start" onEscapeKeyDown={onEscape}>
          <p>Options</p>
        </PopoverContent>
      </Popover>
    </section>
  )
}

describe("the kit's popover", () => {
  it("opens from its trigger, outside the box that holds it, with the classes it was given, and closes with Escape", async () => {
    const user = userEvent.setup()
    render(<Pick />)
    expect(screen.queryByText("Options")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Choose" }))
    const content = screen.getByText("Options").parentElement
    expect(screen.getByTestId("holder").contains(content)).toBe(false)
    expect(content?.className).toContain("w-[350px]")
    expect(content?.className).toContain("p-0")
    await user.keyboard("{Escape}")
    expect(screen.queryByText("Options")).toBeNull()
  })

  it("leaves a closing list no animation when its caller asks for none", () => {
    render(
      <Popover open>
        <PopoverContent className="data-[state=closed]:animate-none">Options</PopoverContent>
      </Popover>,
    )
    const classes = screen.getByText("Options").className.split(" ")
    expect(classes).toContain("data-[state=closed]:animate-none")
    expect(classes).not.toContain("data-[state=closed]:animate-out")
  })

  const escape = async (held: { isComposing?: boolean }, onEscape: (e: KeyboardEvent) => void) => {
    const user = userEvent.setup()
    render(<Pick onEscape={onEscape} />)
    await user.click(screen.getByRole("button", { name: "Choose" }))
    act(() => {
      fireEvent.keyDown(screen.getByText("Options"), { key: "Escape", ...held })
    })
  }

  it("stays open on an Escape that drops an unfinished composition, which the caller isn't told of", async () => {
    let told = 0
    await escape({ isComposing: true }, () => told++)
    expect(screen.queryByText("Options")).not.toBeNull()
    expect(told).toBe(0)
  })

  it("tells the caller of a plain Escape, and closes", async () => {
    let told = 0
    await escape({}, () => told++)
    expect(screen.queryByText("Options")).toBeNull()
    expect(told).toBe(1)
  })

  it("stays open when the caller prevents a plain Escape", async () => {
    await escape({}, (event) => event.preventDefault())
    expect(screen.queryByText("Options")).not.toBeNull()
  })

  it("leaves the page's scroll alone: it is not modal, which a CSP that refuses its style element would break", async () => {
    const user = userEvent.setup()
    render(<Pick />)
    await user.click(screen.getByRole("button", { name: "Choose" }))
    expect(document.body.style.pointerEvents).not.toBe("none")
    expect(document.querySelector("style[data-radix-scroll-lock]")).toBeNull()
  })
})
