import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { RefObject } from "react"
import { installDom } from "./test-dom.ts"

// The kit's menu, in a jsdom page (test-dom.ts), as the window's menus use
// it: not modal, opened from its trigger, fading out as it closes.
const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { createRef } = await import("react")
const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } =
  await import("./dropdown-menu.tsx")
afterEach(cleanup)

// The kit's menus fade out (tw-animate-css's animate-out), and Radix keeps
// a closing menu on the page until its animation ends, which jsdom never
// runs: here the menu's content animates as a browser's would, and the
// animation never ends.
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
