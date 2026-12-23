import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { RefObject } from "react"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { createRef } = await import("react")
const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } =
  await import("./dropdown-menu.tsx")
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

  it("gives its caller's ref the menu's content", async () => {
    const contentRef = createRef<HTMLDivElement>()
    render(<Menu chosen={[]} contentRef={contentRef} />)
    await userEvent.setup().click(trigger())
    expect(contentRef.current).toBe(screen.getByRole("menu"))
  })
})
