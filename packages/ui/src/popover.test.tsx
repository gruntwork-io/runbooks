import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { Popover, PopoverContent, PopoverTrigger } = await import("./popover.tsx")
const { COVER } = await import("./press-cover.tsx")
const { useState } = await import("react")
afterEach(cleanup)

const computed = getComputedStyle
afterEach(() => Reflect.set(globalThis, "getComputedStyle", computed))

// Radix keeps a closing list on the page until its animation ends, which jsdom never runs.
function fades(): void {
  Reflect.set(globalThis, "getComputedStyle", (element: Element) => {
    const style = computed(element)
    if (!(element instanceof HTMLElement) || element.dataset["slot"] !== "popover-content")
      return style
    return new Proxy(style, {
      get: (target, key) =>
        key === "animationName"
          ? element.dataset["state"] === "closed"
            ? "exit"
            : "enter"
          : Reflect.get(target, key),
    })
  })
}

const later = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 0)
      }),
  )

function List({ pressCover = false }: { readonly pressCover?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger>Choose</PopoverTrigger>
        <PopoverContent {...(pressCover ? { pressCover } : {})}>
          <button type="button">A row</button>
        </PopoverContent>
      </Popover>
      <input aria-label="Field" />
    </>
  )
}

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

describe("a press beside the kit's popover that has a cover", () => {
  const cover = () => document.querySelector(COVER)
  const trigger = () => screen.getByRole("button", { name: "Choose" })
  const list = () => document.querySelector('[data-slot="popover-content"]')
  const expanded = () => trigger().getAttribute("aria-expanded")

  async function opened(pressCover = true) {
    render(<List pressCover={pressCover} />)
    await userEvent.click(trigger())
    await later()
  }
  const under = () =>
    Boolean(cover()!.compareDocumentPosition(list()!) & Node.DOCUMENT_POSITION_FOLLOWING)
  const press = (pointerType: "mouse" | "touch") => {
    fireEvent.pointerDown(cover()!, { button: 0, buttons: 1, pointerType })
  }
  const release = () => {
    fireEvent.pointerUp(cover()!)
    fireEvent.mouseUp(cover()!, { detail: 1 })
    fireEvent.click(cover()!, { detail: 1 })
  }
  const fadeEnds = () => {
    const ended = new Event("animationend", { bubbles: true })
    Reflect.set(ended, "animationName", "exit")
    act(() => void list()!.dispatchEvent(ended))
  }

  it("closes the list, which lies over the cover, and gives the focus to its button", async () => {
    await opened()
    expect(under()).toBe(true)
    press("mouse")
    expect(expanded()).toBe("false")
    expect(fireEvent.mouseDown(cover()!, { detail: 1 })).toBe(false)
    expect(cover()).not.toBeNull()
    release()
    expect(cover()).toBeNull()
    await later()
    expect(document.activeElement).toBe(trigger())
  })

  it("closes the list on a tap, which sends no click to what is under the finger", async () => {
    await opened()
    press("touch")
    expect(expanded()).toBe("false")
    expect(fireEvent.touchEnd(cover()!)).toBe(false)
  })

  it("gives the focus to the button when the list fades out after the press is over", async () => {
    fades()
    await opened()
    press("mouse")
    release()
    await later()
    fadeEnds()
    await later()
    expect(list()).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it("leaves the focus with a field pressed while the list faded out", async () => {
    fades()
    await opened()
    press("mouse")
    release()
    await later()
    const field = screen.getByRole("textbox", { name: "Field" })
    fireEvent.pointerDown(field, { button: 0 })
    act(() => field.focus())
    fireEvent.click(field, { detail: 1 })
    await later()
    fadeEnds()
    await later()
    expect(list()).toBeNull()
    expect(document.activeElement).toBe(field)
  })

  it("has its cover under a list that opens again while it fades out", async () => {
    fades()
    await opened()
    const first = list()
    await userEvent.keyboard("{Escape}")
    await userEvent.click(trigger())
    expect(list()).toBe(first)
    expect(under()).toBe(true)
  })

  it("lies on nothing under a list that asks for no cover", async () => {
    await opened(false)
    expect(expanded()).toBe("true")
    expect(cover()).toBeNull()
  })
})

describe("a double click beside the kit's popover that has no cover", () => {
  it("leaves it open, also at the next key's click", async () => {
    render(<List />)
    await userEvent.click(screen.getByRole("button", { name: "Choose" }))
    await later()
    const field = screen.getByRole("textbox", { name: "Field" })
    fireEvent.pointerDown(field, { button: 0 })
    fireEvent.mouseDown(field, { detail: 2 })
    fireEvent.click(field, { detail: 2 })
    fireEvent.click(field, { detail: 0 })
    await later()
    expect(screen.queryByRole("button", { name: "A row" })).not.toBeNull()
  })
})
