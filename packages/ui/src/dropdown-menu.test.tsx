import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { RefObject } from "react"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, createEvent, fireEvent, render, screen } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { createRef } = await import("react")
const {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuRadioRow,
  DropdownMenuRadioButton,
  DropdownMenuTrigger,
} = await import("./dropdown-menu.tsx")
const { openerLeft, openersOf } = await import("./openers.ts")
const { COVER } = await import("./press-cover.tsx")
afterEach(cleanup)

// Radix keeps a closing menu on the page until its animation ends, which jsdom never runs.
const computed = getComputedStyle
beforeEach(() =>
  Reflect.set(globalThis, "getComputedStyle", (element: Element) => {
    const style = computed(element)
    if (!(element instanceof HTMLElement) || !element.hasAttribute("data-radix-menu-content"))
      return style
    return new Proxy(style, {
      get: (target, key) =>
        key === "animationName"
          ? element.dataset["state"] === "closed"
            ? "exit"
            : "enter"
          : Reflect.get(target, key),
    })
  }),
)
afterEach(() => Reflect.set(globalThis, "getComputedStyle", computed))

function Menu({
  chosen,
  outside = () => {},
  contentRef,
}: {
  readonly chosen: string[]
  readonly outside?: (target: EventTarget | null) => void
  readonly contentRef?: RefObject<HTMLDivElement | null>
}) {
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button type="button">Download</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          onPointerDownOutside={(event) => outside(event.target)}
          {...(contentRef === undefined ? {} : { ref: contentRef })}
        >
          <DropdownMenuItem onSelect={() => chosen.push("raw")}>Raw</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => chosen.push("json")}>Structured</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <button type="button">Elsewhere</button>
    </>
  )
}

const trigger = () => screen.getByRole("button", { name: "Download" })
const expanded = () => trigger().getAttribute("aria-expanded")
const fading = () => document.querySelector('[data-radix-menu-content][data-state="closed"]')
const fadeEnds = (menu: Element) => {
  const end = new Event("animationend")
  Object.defineProperty(end, "animationName", { value: "exit" })
  act(() => void menu.dispatchEvent(end))
}

describe("the kit's menu", () => {
  it("opens again at once from its trigger while it fades out from a choice", async () => {
    const chosen: string[] = []
    render(<Menu chosen={chosen} />)
    const user = userEvent.setup()
    await user.click(trigger())
    await user.click(screen.getByRole("menuitem", { name: "Raw" }))
    expect(chosen).toEqual(["raw"])
    expect(fading()).not.toBeNull()
    await user.click(trigger())
    expect(expanded()).toBe("true")
    await user.click(screen.getByRole("menuitem", { name: "Structured" }))
    expect(chosen).toEqual(["raw", "json"])
  })

  it("stays open from its trigger pressed once its fade has ended, before the focus it gives back reaches the trigger", async () => {
    const chosen: string[] = []
    render(<Menu chosen={chosen} />)
    const user = userEvent.setup()
    await user.click(trigger())
    await user.click(screen.getByRole("menuitem", { name: "Raw" }))
    const faded = fading()
    expect(faded).not.toBeNull()
    if (faded !== null) fadeEnds(faded)
    expect(fading()).toBeNull()
    expect(document.activeElement).not.toBe(trigger())
    fireEvent.pointerDown(trigger(), { button: 0, ctrlKey: false, pointerType: "mouse" })
    expect(expanded()).toBe("true")
    await act(
      () =>
        new Promise((settled) => {
          setTimeout(settled, 20)
        }),
    )
    expect(document.activeElement).toBe(trigger())
    expect(expanded()).toBe("true")
    await user.click(screen.getByRole("menuitem", { name: "Structured" }))
    expect(chosen).toEqual(["raw", "json"])
  })

  it("still closes from its trigger, and opens again while it fades out", async () => {
    render(<Menu chosen={[]} />)
    const user = userEvent.setup()
    await user.click(trigger())
    await user.click(trigger())
    expect(expanded()).toBe("false")
    expect(fading()).not.toBeNull()
    await user.click(trigger())
    expect(expanded()).toBe("true")
  })

  it("closes on a click anywhere else, on the page as on a button, and tells its caller", async () => {
    const outside: (EventTarget | null)[] = []
    render(<Menu chosen={[]} outside={(target) => outside.push(target)} />)
    const user = userEvent.setup()
    for (const elsewhere of [document.body, screen.getByRole("button", { name: "Elsewhere" })]) {
      await user.click(trigger())
      expect(expanded()).toBe("true")
      await user.click(elsewhere)
      expect(expanded()).toBe("false")
    }
    expect(outside).toContain(document.body)
    expect(outside).toContain(screen.getByRole("button", { name: "Elsewhere" }))
  })

  it("knows its trigger when the caller names the menu itself", async () => {
    render(
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger>Download</DropdownMenuTrigger>
        <DropdownMenuContent aria-label="Formats" aria-labelledby={undefined}>
          <DropdownMenuItem>Raw</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    )
    const user = userEvent.setup()
    await user.click(trigger())
    expect(screen.queryByRole("menu", { name: "Formats" })).not.toBeNull()
    await user.click(trigger())
    expect(expanded()).toBe("false")
    await user.click(trigger())
    expect(expanded()).toBe("true")
  })

  it("gives its trigger as what to focus, for what was in it while it fades out", async () => {
    render(<Menu chosen={[]} />)
    const user = userEvent.setup()
    await user.click(trigger())
    const row = screen.getByRole("menuitem", { name: "Raw" })
    await user.click(row)
    expect(fading()).not.toBeNull()
    expect(openerLeft(openersOf(row))).toBe(trigger())
  })

  it("gives its caller's ref the menu's content", async () => {
    const contentRef = createRef<HTMLDivElement>()
    render(<Menu chosen={[]} contentRef={contentRef} />)
    await userEvent.setup().click(trigger())
    expect(contentRef.current).toBe(screen.getByRole("menu"))
  })
})

function Rows({
  chosen,
  open,
  heard = () => {},
}: {
  readonly chosen: string[]
  readonly open?: boolean
  readonly heard?: (from: string) => void
}) {
  return (
    <DropdownMenu modal={false} {...(open === undefined ? {} : { open })}>
      <DropdownMenuTrigger onKeyDown={() => heard("trigger")}>Download</DropdownMenuTrigger>
      <DropdownMenuContent
        onKeyDown={() => heard("content")}
        onEscapeKeyDown={() => heard("escape")}
        onCloseAutoFocus={() => heard("closed")}
      >
        <DropdownMenuItem onSelect={() => chosen.push("plain")}>Plain</DropdownMenuItem>
        <DropdownMenuCheckboxItem checked={false} onCheckedChange={() => chosen.push("box")}>
          Box
        </DropdownMenuCheckboxItem>
        <DropdownMenuRadioGroup value="" onValueChange={() => chosen.push("radio")}>
          <DropdownMenuRadioItem value="radio">Radio</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const later = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      }),
  )
const repeat = (key: string) => fireEvent.keyDown(document.activeElement!, { key, repeat: true })

describe("a press beside the kit's menu", () => {
  const cover = () => document.querySelector(COVER)
  const drawn = () => document.querySelector("[data-radix-menu-content]")!
  const opened = async () => {
    render(<Menu chosen={[]} />)
    await userEvent.click(trigger())
    await later()
  }
  const pressCover = () => {
    fireEvent.pointerDown(cover()!, { button: 0, buttons: 1 })
    return fireEvent.mouseDown(cover()!, { detail: 1 })
  }

  it("lies on something over the window, which stays until the press is over", async () => {
    await opened()
    expect(pressCover()).toBe(false)
    expect(expanded()).toBe("false")
    fadeEnds(drawn())
    expect(cover()).not.toBeNull()
    fireEvent.pointerUp(cover()!)
    fireEvent.mouseUp(cover()!, { detail: 1 })
    fireEvent.click(cover()!, { detail: 1 })
    expect(cover()).toBeNull()
    await later()
    expect(document.activeElement).toBe(trigger())
  })

  it("lets nothing stay over the window when its click, or its end, is never heard", async () => {
    for (const end of [
      () => fireEvent.pointerUp(cover()!),
      () => fireEvent.pointerCancel(cover()!),
      () => fireEvent.pointerMove(cover()!, { buttons: 0 }),
    ]) {
      await opened()
      pressCover()
      fireEvent.pointerMove(cover()!, { buttons: 1 })
      expect(cover()).not.toBeNull()
      end()
      await later()
      expect(cover()).toBeNull()
      cleanup()
    }
  })

  it("costs no press when it is held while another menu opens and is released over that one", async () => {
    render(
      <>
        {["First", "Second"].map((name) => (
          <DropdownMenu key={name} modal={false}>
            <DropdownMenuTrigger>{name}</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Row</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ))}
      </>,
    )
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "First" }))
    await later()
    pressCover()
    act(() => screen.getByRole("button", { name: "Second" }).focus())
    await user.keyboard("{Enter}")
    await later()
    const covers = () => document.querySelectorAll(COVER)
    expect(covers().length).toBe(2)
    fireEvent.pointerUp([...covers()].at(-1)!)
    await later()
    expect(covers().length).toBe(1)
  })

  it("asks for no menu of the system, and ends a tap before its click", async () => {
    await opened()
    expect(fireEvent.contextMenu(cover()!)).toBe(false)
    expect(fireEvent.touchEnd(cover()!)).toBe(false)
  })

  it("holds back its second click", async () => {
    await opened()
    pressCover()
    fireEvent.click(cover()!, { detail: 1 })
    let pressed = 0
    screen.getByRole("button", { name: "Elsewhere" }).addEventListener("click", () => pressed++)
    const press = (detail: number) => {
      const button = screen.getByRole("button", { name: "Elsewhere" })
      for (const send of [fireEvent.mouseDown, fireEvent.mouseUp, fireEvent.click])
        send(button, { detail })
    }
    press(2)
    expect(pressed).toBe(0)
    press(1)
    expect(pressed).toBe(1)
  })

  it("leaves the focus with what took it while the menu faded out", async () => {
    await opened()
    pressCover()
    fireEvent.click(cover()!, { detail: 1 })
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" })
    act(() => elsewhere.focus())
    fadeEnds(drawn())
    await later()
    expect(document.activeElement).toBe(elsewhere)
  })

  it("finds nothing over the window once a key or a choice has closed the menu, or its owner has gone", async () => {
    await opened()
    await userEvent.keyboard("{Escape}")
    expect(fading()).not.toBeNull()
    expect(cover()).toBeNull()
    cleanup()
    await opened()
    await userEvent.click(screen.getByRole("menuitem", { name: "Raw" }))
    expect(cover()).toBeNull()
    cleanup()
    await opened()
    expect(cover()).not.toBeNull()
    cleanup()
    expect(cover()).toBeNull()
  })

  it("finds it under the menu, also when that opens again while it fades out", async () => {
    await opened()
    const menu = drawn()
    const under = () =>
      Boolean(cover()!.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(under()).toBe(true)
    await userEvent.keyboard("{Escape}")
    await userEvent.click(trigger())
    expect(expanded()).toBe("true")
    expect(drawn()).toBe(menu)
    expect(under()).toBe(true)
  })

  it("closes a menu that its caller opens and closes", async () => {
    const asked: Array<boolean> = []
    const shown = (open: boolean) => (
      <DropdownMenu modal={false} open={open} onOpenChange={(next) => asked.push(next)}>
        <DropdownMenuTrigger>Download</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Raw</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    )
    const { rerender } = render(shown(false))
    expect(cover()).toBeNull()
    rerender(shown(true))
    await later()
    pressCover()
    expect(asked).toEqual([false])
    fireEvent.click(cover()!, { detail: 1 })
    rerender(shown(false))
    expect(cover()).toBeNull()
  })
})

describe("a key held down on the kit's menu", () => {
  // A new press ends the guard an earlier test left on the window.
  beforeEach(() => void fireEvent.keyDown(document.body, { key: "a" }))

  it.each(["Enter", " "])("chooses nothing in the menu it opens (%j)", async (key) => {
    const chosen: string[] = []
    render(<Rows chosen={chosen} />)
    act(() => trigger().focus())
    await userEvent.setup().keyboard(`{${key}>}`)
    await later()
    expect(repeat(key)).toBe(false)
    expect(chosen).toEqual([])
    expect(expanded()).toBe("true")
  })

  it.each([
    ["menuitem", "Plain", "plain"],
    ["menuitemcheckbox", "Box", "box"],
    ["menuitemradio", "Radio", "radio"],
  ])(
    "chooses a %s once, while the menu fades and once the focus is back on its trigger",
    async (role, name, choice) => {
      const chosen: string[] = []
      render(<Rows chosen={chosen} />)
      const user = userEvent.setup()
      await user.click(trigger())
      act(() => screen.getByRole(role, { name }).focus())
      await user.keyboard("{Enter>}")
      const faded = fading()!
      expect(repeat("Enter")).toBe(false)
      expect(chosen).toEqual([choice])
      fadeEnds(faded)
      await later()
      expect(document.activeElement).toBe(trigger())
      expect(repeat("Enter")).toBe(false)
      expect(expanded()).toBe("false")
      expect(chosen).toEqual([choice])
    },
  )

  it.each(["Enter", " "])("chooses nothing while it fades out (%j)", async (key) => {
    const chosen: string[] = []
    render(<Rows chosen={chosen} />)
    const user = userEvent.setup()
    await user.click(trigger())
    const row = screen.getByRole("menuitem", { name: "Plain" })
    act(() => row.focus())
    await user.keyboard("{Escape}")
    expect(fading()).not.toBeNull()
    expect(fireEvent.keyDown(row, { key })).toBe(false)
    expect(chosen).toEqual([])
  })

  it("moves on through the rows when it is an arrow", async () => {
    render(<Rows chosen={[]} />)
    act(() => trigger().focus())
    await userEvent.setup().keyboard("{ArrowDown>}")
    await later()
    for (const name of ["Box", "Radio"]) {
      repeat("ArrowDown")
      await later()
      expect(document.activeElement?.textContent).toBe(name)
    }
  })

  it("is heard by nothing else once Escape has closed the menu", async () => {
    const heard: string[] = []
    render(<Rows chosen={[]} heard={(from) => heard.push(from)} />)
    const user = userEvent.setup()
    await user.click(trigger())
    await user.keyboard("{Escape>}")
    expect(expanded()).toBe("false")
    const escapes = () => heard.filter((from) => from === "escape").length
    expect(repeat("Escape")).toBe(false)
    expect(escapes()).toBe(1)
  })

  it("does not reach the trigger of a menu that its caller closed", async () => {
    const heard: string[] = []
    const hear = (from: string) => heard.push(from)
    const { rerender } = render(<Rows chosen={[]} heard={hear} open />)
    rerender(<Rows chosen={[]} heard={hear} open={false} />)
    fadeEnds(fading()!)
    await later()
    expect(document.activeElement).toBe(trigger())
    repeat("Enter")
    expect(heard).toEqual(["closed"])
  })

  it("leaves its caller's own handlers running", async () => {
    const heard: string[] = []
    render(<Rows chosen={[]} heard={(from) => heard.push(from)} />)
    const user = userEvent.setup()
    act(() => trigger().focus())
    await user.keyboard("{Enter}")
    await later()
    await user.keyboard("{Escape}")
    fadeEnds(fading()!)
    await later()
    expect(new Set(heard)).toEqual(new Set(["trigger", "content", "escape", "closed"]))
  })
})

function pointerMove(element: Element, movementX: number) {
  const event = createEvent.pointerMove(element, { pointerType: "mouse" })
  Object.defineProperties(event, { movementX: { value: movementX }, movementY: { value: 0 } })
  fireEvent(element, event)
}

describe("the kit's menu under a still pointer", () => {
  it("leaves the keys their row until the pointer moves, and tells the caller of each event", async () => {
    let told = 0
    render(
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger>Download</DropdownMenuTrigger>
        <DropdownMenuContent onPointerMoveCapture={() => told++}>
          <DropdownMenuItem>Raw</DropdownMenuItem>
          <DropdownMenuItem>Structured</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    )
    const user = userEvent.setup()
    screen.getByRole("button", { name: "Download" }).focus()
    await user.keyboard("{Enter}")
    const raw = screen.getByRole("menuitem", { name: "Raw" })
    const structured = screen.getByRole("menuitem", { name: "Structured" })
    act(() => raw.focus())
    pointerMove(structured, 0)
    expect([document.activeElement === raw, told]).toEqual([true, 1])
    pointerMove(structured, 1)
    expect([document.activeElement === structured, told]).toEqual([true, 2])
  })
})

describe("the kit's menu as the pointer leaves a row", () => {
  const rows = [
    ["menuitem", "Plain", "plain"],
    ["menuitemcheckbox", "Box", "box"],
    ["menuitemradio", "Radio", "radio"],
    ["menuitemradio", "Dark", "dark"],
  ] as const
  const leave = (name: string) =>
    fireEvent.pointerLeave(screen.getByText(name), { pointerType: "mouse" })

  async function opened(chosen: string[], left: string[] = []) {
    const hear = (name: string) => () => left.push(name)
    render(
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger>Download</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onPointerLeave={hear("Plain")} onSelect={() => chosen.push("plain")}>
            Plain
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem
            onPointerLeave={hear("Box")}
            onCheckedChange={() => chosen.push("box")}
          >
            Box
          </DropdownMenuCheckboxItem>
          <DropdownMenuRadioGroup value="" onValueChange={(value) => chosen.push(value)}>
            <DropdownMenuRadioItem value="radio" onPointerLeave={hear("Radio")}>
              Radio
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuRadioRow value="" onValueChange={(value) => chosen.push(value)}>
            <DropdownMenuRadioButton value="dark" onPointerLeave={hear("Dark")}>
              Dark
            </DropdownMenuRadioButton>
          </DropdownMenuRadioRow>
          <DropdownMenuItem disabled>Off</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    )
    const user = userEvent.setup()
    await user.click(trigger())
    return user
  }

  it.each(rows)(
    "leaves a %s named %s the focus as it leaves another, so Enter chooses it",
    async (role, name, choice) => {
      const chosen: string[] = []
      const user = await opened(chosen)
      const row = screen.getByRole(role, { name })
      act(() => row.focus())
      for (const other of [...rows.map(([, each]) => each), "Off"]) if (other !== name) leave(other)
      expect(document.activeElement).toBe(row)
      await user.keyboard("{Enter}")
      expect(chosen).toEqual([choice])
    },
  )

  it.each(rows)("takes the focus from the %s named %s that it leaves", async (role, name) => {
    const left: string[] = []
    await opened([], left)
    act(() => screen.getByRole(role, { name }).focus())
    leave(name)
    expect(document.activeElement).toBe(screen.getByRole("menu"))
    expect(left).toEqual([name])
  })
})
