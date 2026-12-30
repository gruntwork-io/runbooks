import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { ReactNode } from "react"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { useRef, useState } = await import("react")
const { flushSync } = await import("react-dom")
const { AppModal } = await import("./app-modal.tsx")
const { DialogTitle } = await import("./dialog.tsx")
const { CommandDialog } = await import("./command.tsx")
const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } =
  await import("./dropdown-menu.tsx")
const { Popover, PopoverContent, PopoverTrigger } = await import("./popover.tsx")
const { KEEPS_FOCUS, OVER_OTHERS, setOpeners } = await import("./openers.ts")
afterEach(cleanup)

const BACKDROP = "modal-backdrop"

function Page({ onFocusBack }: { readonly onFocusBack?: () => void }) {
  const [open, setOpen] = useState(false)
  const elsewhere = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <button type="button" ref={elsewhere}>
        Elsewhere
      </button>
      <AppModal
        open={open}
        onClose={() => setOpen(false)}
        backdrop={BACKDROP}
        aria-describedby={undefined}
        showCloseButton={false}
        {...(onFocusBack === undefined ? {} : { onFocusBack })}
      >
        <DialogTitle>Settings</DialogTitle>
        <button type="button">First</button>
        {/* As the palette's Find in page… does: it closes the dialog, then the find bar takes focus. */}
        <button
          type="button"
          onClick={() => {
            flushSync(() => setOpen(false))
            elsewhere.current?.focus()
          }}
        >
          Go elsewhere
        </button>
        <button type="button">Last</button>
      </AppModal>
    </>
  )
}

function Asking({ onEscape }: { readonly onEscape: () => void }) {
  const [open, setOpen] = useState(true)
  return (
    <AppModal
      open={open}
      onClose={() => setOpen(false)}
      aria-describedby={undefined}
      onEscapeKeyDown={onEscape}
    >
      <DialogTitle>Settings</DialogTitle>
      <input aria-label="Name" />
    </AppModal>
  )
}

const button = (name: string) => screen.getByRole("button", { name })
const dialog = () => screen.queryByRole("dialog", { name: "Settings" })
/** Past Radix's focus on close, a timer after the dialog goes. */
const settle = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      }),
  )

async function opened(page = <Page />) {
  render(page)
  const user = userEvent.setup()
  await user.click(button("Open"))
  expect(dialog()).not.toBeNull()
  return user
}

describe("the window's dialog", () => {
  it("says it is modal, adds no <style>, and draws its backdrop in the portal, over the window", async () => {
    const styles = document.querySelectorAll("style").length
    render(<Page />)
    expect(screen.queryByTestId(BACKDROP)).toBeNull()
    await userEvent.setup().click(button("Open"))
    expect(dialog()?.getAttribute("aria-modal")).toBe("true")
    const backdrop = screen.getByTestId(BACKDROP)
    expect(backdrop.parentElement).toBe(document.body)
    expect(dialog()?.parentElement).toBe(document.body)
    expect(backdrop.compareDocumentPosition(dialog()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(backdrop.className).toContain("fixed inset-0")
    expect(document.querySelectorAll("style").length).toBe(styles)
  })

  it("closes on Escape, and gives focus back to what had it as it opened", async () => {
    const user = await opened()
    expect(dialog()?.contains(document.activeElement)).toBe(true)
    await user.keyboard("{Escape}")
    expect(dialog()).toBeNull()
    expect(screen.queryByTestId(BACKDROP)).toBeNull()
    await settle()
    expect(document.activeElement).toBe(button("Open"))
  })

  it("stays open on the Escape of an unfinished composition, which its caller isn't told of, and closes on the next", () => {
    let told = 0
    render(<Asking onEscape={() => told++} />)
    const name = screen.getByRole("textbox", { name: "Name" })
    fireEvent.keyDown(name, { key: "Escape", isComposing: true })
    expect(dialog()).not.toBeNull()
    expect(told).toBe(0)
    fireEvent.keyDown(name, { key: "Escape" })
    expect(dialog()).toBeNull()
    expect(told).toBe(1)
  })

  it("closes on a click on its backdrop, not in it, with focus back on its opener", async () => {
    const user = await opened()
    await user.click(button("First"))
    expect(dialog()).not.toBeNull()
    await user.click(screen.getByTestId(BACKDROP))
    expect(dialog()).toBeNull()
    expect(fireEvent.mouseDown(button("Elsewhere"), { detail: 2 })).toBe(false)
    await settle()
    expect(document.activeElement).toBe(button("Open"))
  })

  it("stays through the second press of a double click beside it and a key's press in it after, and closes on a press of its own", async () => {
    const user = await opened()
    await settle()
    const backdrop = screen.getByTestId(BACKDROP)
    const { pointerDown, mouseDown, mouseUp, click } = fireEvent
    for (const send of [pointerDown, mouseDown, mouseUp, click])
      send(backdrop, { button: 0, detail: 2 })
    click(button("First"), { detail: 0 })
    await settle()
    expect(dialog()).not.toBeNull()
    await user.click(backdrop)
    expect(dialog()).toBeNull()
  })

  it.each([
    ["a right press", { button: 2 }],
    ["a middle press", { button: 1 }],
    ["a press with Ctrl", { button: 0, ctrlKey: true }],
  ])("stays open on %s beside it, with the focus in it", async (_, press) => {
    const user = await opened()
    await settle()
    const backdrop = screen.getByTestId(BACKDROP)
    fireEvent.pointerDown(backdrop, press)
    expect(fireEvent.mouseDown(backdrop, { ...press, detail: 1 })).toBe(false)
    fireEvent.pointerUp(backdrop, press)
    fireEvent.mouseUp(backdrop, { ...press, detail: 1 })
    fireEvent.click(button("First"), { detail: 0 })
    await settle()
    expect(dialog()?.contains(document.activeElement)).toBe(true)
    await user.click(backdrop)
    expect(dialog()).toBeNull()
  })

  it("takes Tab from its last control to its first, and Shift+Tab back", async () => {
    const user = await opened()
    act(() => button("Last").focus())
    await user.tab()
    expect(document.activeElement).toBe(button("First"))
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(button("Last"))
  })

  it("closes when focus leaves it for the page, and gives it back to its opener", async () => {
    await opened()
    act(() => button("Elsewhere").focus())
    expect(dialog()).toBeNull()
    await settle()
    expect(document.activeElement).toBe(button("Open"))
  })

  it("leaves focus where a control in it put it once it had closed it", async () => {
    const user = await opened()
    await user.click(button("Go elsewhere"))
    expect(dialog()).toBeNull()
    await settle()
    expect(document.activeElement).toBe(button("Elsewhere"))
  })

  it("closes when another dialog takes focus, and leaves focus there", async () => {
    await opened()
    const other = document.body.appendChild(document.createElement("div"))
    other.setAttribute("role", "alertdialog")
    const input = other.appendChild(document.createElement("input"))
    try {
      act(() => input.focus())
      expect(dialog()).toBeNull()
      await settle()
      expect(document.activeElement).toBe(input)
    } finally {
      other.remove()
    }
  })

  it.each(["dialog", "alertdialog"])(
    "stays open below a dialog that opens over others, when a %s of one takes focus",
    async (role) => {
      await opened()
      const other = document.body.appendChild(document.createElement("div"))
      other.setAttribute("role", role)
      for (const [name, value] of Object.entries(OVER_OTHERS)) other.setAttribute(name, value)
      const input = other.appendChild(document.createElement("input"))
      try {
        act(() => input.focus())
        fireEvent.pointerDown(input)
        await settle()
        expect(dialog()).not.toBeNull()
        expect(document.activeElement).toBe(input)
      } finally {
        other.remove()
      }
    },
  )

  it.each([
    ["a menu", { role: "menu" }],
    ["what says that it keeps it", KEEPS_FOCUS],
  ])("closes when %s takes focus, and leaves focus there", async (_, attributes) => {
    await opened(
      <>
        <Page />
        <div {...attributes}>
          <input aria-label="Taker" />
        </div>
      </>,
    )
    const taker = screen.getByLabelText("Taker")
    act(() => taker.focus())
    expect(dialog()).toBeNull()
    await settle()
    expect(document.activeElement).toBe(taker)
  })

  it("gives focus back as onFocusBack says, in place of its opener", async () => {
    let backs = 0
    const user = await opened(<Page onFocusBack={() => backs++} />)
    await user.keyboard("{Escape}")
    await settle()
    expect(backs).toBe(1)
    expect(document.activeElement).not.toBe(button("Open"))
  })
})

/** An animation as it closes keeps it on the page, as the fade does. */
function Fading({ anew = false }: { readonly anew?: boolean }) {
  const [shown, setShown] = useState({ open: false, openings: 0, fades: true })
  const again = (fades: boolean) => setShown({ open: true, openings: shown.openings + 1, fades })
  return (
    <>
      <button type="button" onClick={() => again(true)}>
        Open
      </button>
      <AppModal
        key={anew ? shown.openings : 0}
        open={shown.open}
        onClose={() => setShown({ ...shown, open: false })}
        backdrop={BACKDROP}
        aria-describedby={undefined}
        showCloseButton={false}
        style={{ animationName: shown.open ? "enter" : shown.fades ? "exit" : "none" }}
      >
        <DialogTitle>Settings</DialogTitle>
        <button type="button" onClick={() => again(false)}>
          Again
        </button>
      </AppModal>
    </>
  )
}

describe("a dialog opened again while the last one fades out", () => {
  it.each([
    ["the same dialog", false],
    ["a new one in its place, as the palette is", true],
  ])("gives the focus back to what the first was opened from: %s", async (_, anew) => {
    const user = await opened(<Fading anew={anew} />)
    const closing = dialog()!
    await user.keyboard("{Escape}")
    expect(closing.getAttribute("data-state")).toBe("closed")
    expect(closing.contains(document.activeElement)).toBe(true)
    // As ⌘K does: the focus stays in the closing dialog until the next one takes it.
    act(() => within(closing).getByRole("button", { name: "Again", hidden: true }).click())
    await settle()
    await user.keyboard("{Escape}")
    await settle()
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(button("Open"))
  })
})

describe("a dialog's backdrop while the dialog fades out", () => {
  const computed = getComputedStyle
  beforeEach(() =>
    Reflect.set(globalThis, "getComputedStyle", (element: Element) => {
      const style = computed(element)
      if (element.getAttribute("data-testid") !== BACKDROP) return style
      return new Proxy(style, {
        get: (target, key) => {
          if (key !== "animationName") return Reflect.get(target, key)
          const state = element.getAttribute("data-state")
          return state === null ? "none" : state === "closed" ? "exit" : "enter"
        },
      })
    }),
  )
  afterEach(() => Reflect.set(globalThis, "getComputedStyle", computed))

  const durations = (element: Element) =>
    [...element.classList].filter((name) => name.startsWith("duration-"))

  it("lies under the dialog when that is opened again before it has gone", async () => {
    const user = await opened(<Fading />)
    const closing = dialog()!
    await user.keyboard("{Escape}")
    act(() => within(closing).getByRole("button", { name: "Again", hidden: true }).click())
    const backdrop = screen.getByTestId(BACKDROP)
    expect(backdrop.compareDocumentPosition(dialog()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })

  it("fades as long as the dialog does, takes no press meanwhile, and then goes", async () => {
    const user = await opened(<Fading />)
    await user.keyboard("{Escape}")
    const backdrop = screen.getByTestId(BACKDROP)
    expect(backdrop.getAttribute("data-state")).toBe("closed")
    expect(backdrop.classList).toContain("data-[state=closed]:animate-out")
    expect(backdrop.classList).toContain("data-[state=closed]:fade-out-0")
    expect(backdrop.classList).toContain("data-[state=closed]:pointer-events-none")
    expect(durations(backdrop)).toEqual(durations(dialog()!))
    const end = new Event("animationend")
    Object.defineProperty(end, "animationName", { value: "exit" })
    act(() => void backdrop.dispatchEvent(end))
    expect(screen.queryByTestId(BACKDROP)).toBeNull()
  })
})

function Stacked({ underStays = false }: { readonly underStays?: boolean }) {
  const [shown, setShown] = useState<ReadonlyArray<string>>([])
  const show = (name: string) => setShown((all) => [...all, name])
  const close = (name: string) => setShown((all) => all.filter((each) => each !== name))
  return (
    <>
      <button type="button" onClick={() => show("First")}>
        Open
      </button>
      {["First", "Second", "Third"].map((name, at, names) => (
        <AppModal
          key={name}
          open={shown.includes(name)}
          onClose={() => {
            if (!underStays || shown.at(-1) === name) close(name)
          }}
          aria-describedby={undefined}
          showCloseButton={false}
        >
          <DialogTitle>{name}</DialogTitle>
          <button type="button" onClick={() => show(names[at + 1]!)}>
            {`Over ${name}`}
          </button>
        </AppModal>
      ))}
    </>
  )
}

describe("a dialog opened over another", () => {
  const over = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(button(`Over ${name}`))
    await settle()
  }

  it.each(["Second", "Third"])(
    "gives the focus to what the first was opened from, once the ones under the %s have closed",
    async (top) => {
      render(<Stacked />)
      const user = userEvent.setup()
      await user.click(button("Open"))
      await over(user, "First")
      if (top === "Third") await over(user, "Second")
      expect(screen.getAllByRole("dialog")).toHaveLength(1)
      await user.keyboard("{Escape}")
      await settle()
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(document.activeElement).toBe(button("Open"))
    },
  )

  it("gives the focus back into the one under it, where it was, when that one stays open", async () => {
    render(<Stacked underStays />)
    const user = userEvent.setup()
    await user.click(button("Open"))
    await over(user, "First")
    await user.keyboard("{Escape}")
    await settle()
    expect(document.activeElement?.textContent).toBe("Over First")
  })
})

const HOLDERS = {
  "a menu": (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger>Holder</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Inside</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ),
  "a popover": (
    <Popover>
      <PopoverTrigger>Holder</PopoverTrigger>
      <PopoverContent>
        <input aria-label="Inside" />
      </PopoverContent>
    </Popover>
  ),
}

function Over({ holder }: { readonly holder: ReactNode }) {
  const [shown, setShown] = useState<ReadonlyArray<string>>([])
  const close = (name: string) => setShown((all) => all.filter((each) => each !== name))
  return (
    <div onKeyDown={({ key }) => key === "F2" && setShown((all) => [...all, "Top"])}>
      <button type="button" onClick={() => setShown(["Under"])}>
        Open
      </button>
      {holder}
      {["Under", "Top"].map((name) => (
        <AppModal
          key={name}
          open={shown.includes(name)}
          onClose={() => close(name)}
          aria-describedby={undefined}
          showCloseButton={false}
        >
          <DialogTitle>{name}</DialogTitle>
          {name === "Under" ? holder : <button type="button">In it</button>}
        </AppModal>
      ))}
    </div>
  )
}

describe("a dialog opened over what closes with it", () => {
  const holderIn = (box: Element) =>
    [...box.querySelectorAll("button")].find((each) => each.textContent === "Holder")!
  const topOpenedAndClosed = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.keyboard("{F2}")
    await settle()
    expect(screen.getByRole("dialog", { name: "Top" }).contains(document.activeElement)).toBe(true)
    await user.keyboard("{Escape}")
    await settle()
    expect(screen.queryByRole("dialog", { name: "Top" })).toBeNull()
  }

  it.each(Object.entries(HOLDERS))("gives the focus to the button of %s", async (_, holder) => {
    render(<Over holder={holder} />)
    const user = userEvent.setup()
    await user.click(button("Holder"))
    act(() => (screen.queryByRole("menuitem") ?? screen.getByLabelText("Inside")).focus())
    await topOpenedAndClosed(user)
    expect(document.activeElement).toBe(button("Holder"))
  })

  it.each(Object.entries(HOLDERS))(
    "gives the focus to what the dialog that held the button of %s was opened from, as that dialog has closed too",
    async (_, holder) => {
      render(<Over holder={holder} />)
      const user = userEvent.setup()
      await user.click(button("Open"))
      await user.click(holderIn(screen.getByRole("dialog", { name: "Under" })))
      act(() => (screen.queryByRole("menuitem") ?? screen.getByLabelText("Inside")).focus())
      await topOpenedAndClosed(user)
      expect(screen.queryByRole("dialog", { name: "Under" })).toBeNull()
      expect(document.activeElement).toBe(button("Open"))
    },
  )

  it("gives the focus to what a box without a button of its own says", async () => {
    function Box() {
      const [shown, setShown] = useState(true)
      return shown ? (
        <div
          ref={(box) => {
            if (box) setOpeners(box, () => [button("Open")])
          }}
        >
          <input aria-label="Inside" onBlur={() => setShown(false)} />
        </div>
      ) : null
    }
    render(<Over holder={<Box />} />)
    act(() => screen.getByLabelText("Inside").focus())
    await topOpenedAndClosed(userEvent.setup())
    expect(document.activeElement).toBe(button("Open"))
  })
})

describe("a key held as a dialog moves the focus", () => {
  const repeat = (on: Element) => fireEvent.keyDown(on, { key: "Enter", repeat: true })

  it("does nothing in the dialog it opened, nor on what the focus goes back to", async () => {
    fireEvent.keyDown(document.body, { key: "Enter" })
    expect(repeat(document.body)).toBe(true)
    const user = await opened()
    expect(repeat(document.activeElement!)).toBe(false)
    await user.keyboard("{Escape}")
    await settle()
    expect(document.activeElement).toBe(button("Open"))
    expect(repeat(button("Open"))).toBe(false)
  })
})

describe("a dialog's scroll box", () => {
  const BOX = '[data-slot="dialog-body"]'
  const shown = (props: {
    readonly ownLayout?: boolean
    readonly bodyClassName?: string
    readonly footer?: React.ReactNode
  }) => {
    render(
      <AppModal onClose={() => {}} aria-describedby={undefined} {...props}>
        <DialogTitle>Settings</DialogTitle>
        <button type="button">First</button>
      </AppModal>,
    )
    return screen.getByRole("dialog")
  }

  it("holds the content, with the close button after it, outside it and last in the Tab order", async () => {
    const content = shown({ bodyClassName: "flex" })
    const box = content.querySelector(BOX)
    const close = button("Close")
    expect(box?.contains(button("First"))).toBe(true)
    expect(box?.contains(close)).toBe(false)
    expect(content.lastElementChild).toBe(close)
    expect(box?.getAttribute("tabindex")).toBe("-1")
    expect(box?.classList.contains("flex")).toBe(true)

    const user = userEvent.setup()
    await settle()
    expect(document.activeElement).toBe(button("First"))
    await user.tab()
    expect(document.activeElement).toBe(close)
  })

  it("leaves a footer under it, between the content and the close button in the Tab order", async () => {
    const content = shown({ footer: <button type="button">Done</button> })
    const box = content.querySelector(BOX)!
    expect(box.contains(button("Done"))).toBe(false)
    expect(box.nextElementSibling?.contains(button("Done"))).toBe(true)

    const user = userEvent.setup()
    await settle()
    await user.tab()
    expect(document.activeElement).toBe(button("Done"))
    await user.tab()
    expect(document.activeElement).toBe(button("Close"))
  })

  it("draws nothing under it in a dialog with no footer", () => {
    expect(shown({}).querySelector(BOX)?.nextElementSibling).toBeNull()
  })

  it("is left out of a dialog that lays itself out", () => {
    const content = shown({ ownLayout: true })
    expect(content.querySelector(BOX)).toBeNull()
    expect(button("First").parentElement).toBe(content)
  })

  it("is left out of the palette", () => {
    render(<CommandDialog onClose={() => {}}>rows</CommandDialog>)
    expect(screen.getByRole("dialog").querySelector(BOX)).toBeNull()
  })
})

function OnTop() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <button type="button">Elsewhere</button>
      <AppModal
        overOthers
        open={open}
        onClose={() => setOpen(false)}
        backdrop={BACKDROP}
        aria-describedby={undefined}
        showCloseButton={false}
      >
        <DialogTitle>Settings</DialogTitle>
        <button type="button">First</button>
      </AppModal>
    </>
  )
}

describe("a dialog that opens over others", () => {
  it("is not closed by a click beside it or focus sent elsewhere, only by Escape", async () => {
    const user = await opened(<OnTop />)
    act(() => button("First").focus())
    await user.click(screen.getByTestId(BACKDROP))
    act(() => screen.getByRole("button", { name: "Elsewhere", hidden: true }).focus())
    await settle()
    expect(dialog()).not.toBeNull()
    expect(document.activeElement).toBe(button("First"))
    await user.keyboard("{Escape}")
    await settle()
    expect(dialog()).toBeNull()
  })
})
