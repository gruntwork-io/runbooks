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
  DropdownMenuTrigger,
} = await import("./dropdown-menu.tsx")
const { openerLeft, openersOf } = await import("./openers.ts")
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
