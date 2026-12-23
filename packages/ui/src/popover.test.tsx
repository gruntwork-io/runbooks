import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { Popover, PopoverContent, PopoverTrigger } = await import("./popover.tsx")
afterEach(cleanup)

function Pick() {
  return (
    <section data-testid="holder">
      <Popover>
        <PopoverTrigger asChild>
          <button type="button">Choose</button>
        </PopoverTrigger>
        <PopoverContent className="w-[350px] p-0" align="start">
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

  it("leaves the page's scroll alone: it is not modal, which a CSP that refuses its style element would break", async () => {
    const user = userEvent.setup()
    render(<Pick />)
    await user.click(screen.getByRole("button", { name: "Choose" }))
    expect(document.body.style.pointerEvents).not.toBe("none")
    expect(document.querySelector("style[data-radix-scroll-lock]")).toBeNull()
  })
})
