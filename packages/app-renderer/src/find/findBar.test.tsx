import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { useState } from "react"
import { partIn } from "../test-utils/parts.ts"
import { installDom } from "../testDom.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { FIND_BAR_WAITS, FindBar } = await import("./findBar.tsx")
const { bindFindShortcuts, find, findInPage, onFindCommand, takeFindCommands } =
  await import("./commands.ts")
const { FIND_ACTIVE_HIGHLIGHT, FIND_MATCH_HIGHLIGHT } = await import("./matches.ts")
quickTimers()
const { userEvent } = await import("@testing-library/user-event")
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
afterEach(async () => {
  // jsdom fires select()'s event as a task: let it run while there is a window, not after the last test.
  await new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
  cleanup()
})

class FakeHighlight extends Set<Range> {
  priority = 0
}
let registry: Map<string, FakeHighlight>
const scrolled: Element[] = []
const ownScrollIntoView = Element.prototype.scrollIntoView

beforeEach(() => {
  registry = new Map()
  Reflect.set(CSS, "highlights", registry)
  Reflect.set(globalThis, "Highlight", FakeHighlight)
  scrolled.length = 0
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this)
  }
})

afterEach(() => {
  Reflect.deleteProperty(CSS, "highlights")
  Reflect.deleteProperty(globalThis, "Highlight")
  Element.prototype.scrollIntoView = ownScrollIntoView
})

const ask = (action: "open" | "next" | "previous") =>
  act(async () => {
    find(action)
  })

function renderPage() {
  return render(
    <>
      <button type="button">Run</button>
      <p>alpha one</p>
      <p>alpha two</p>
      <FindBar />
    </>,
  )
}

const input = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Find in runbook" })
// Not a role query: those leave out what a modal hides, which is the failure tested.
const barDrawn = () => document.querySelector('[role="search"]') !== null
const count = () => screen.getByTestId("find-status")
const status = () => count().textContent
const activeText = () => [...(registry.get(FIND_ACTIVE_HIGHLIGHT) ?? [])].map((r) => r.toString())
const type = (text: string) => fireEvent.change(input(), { target: { value: text } })

describe("the find bar", () => {
  it("is not drawn until Find… opens it, with focus in its input", async () => {
    renderPage()
    expect(barDrawn()).toBe(false)
    await ask("open")
    expect(barDrawn()).toBe(true)
    expect(document.activeElement).toBe(input())
  })

  it("counts the matches in the page, not in the bar itself, and paints them", async () => {
    renderPage()
    await ask("open")
    type("alpha")
    expect(status()).toBe("1 of 2")
    expect(registry.get(FIND_MATCH_HIGHLIGHT)?.size).toBe(2)
    expect(activeText()).toEqual(["alpha"])

    type("of")
    expect(status()).toBe(
      "Not found in this runbook. Some parts aren't searched, such as closed logs and form fields.",
    )
    expect(registry.get(FIND_MATCH_HIGHLIGHT)?.size).toBe(0)

    type(" ")
    expect(status()).toBe("")
  })

  it("steps with Enter and Shift+Enter, round from the last to the first, with focus kept in the input", async () => {
    renderPage()
    await ask("open")
    type("alpha")

    fireEvent.keyDown(input(), { key: "Enter" })
    expect(status()).toBe("2 of 2")
    expect(scrolled.at(-1)).toBe(screen.getByText("alpha two"))
    expect(document.activeElement).toBe(input())

    fireEvent.keyDown(input(), { key: "Enter" })
    expect(status()).toBe("1 of 2")
    expect(scrolled.at(-1)).toBe(screen.getByText("alpha one"))

    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true })
    expect(status()).toBe("2 of 2")
    expect(document.activeElement).toBe(input())
  })

  it("steps with Find Next and Find Previous and with its buttons, which leave focus in the input", async () => {
    renderPage()
    await ask("open")
    type("alpha")

    await ask("next")
    expect(status()).toBe("2 of 2")
    await ask("next")
    expect(status()).toBe("1 of 2")
    await ask("previous")
    expect(status()).toBe("2 of 2")

    for (const name of ["Previous match", "Next match", "Close find bar"]) {
      expect(fireEvent.mouseDown(screen.getByRole("button", { name }))).toBe(false)
    }
    fireEvent.click(screen.getByRole("button", { name: "Previous match" }))
    expect(status()).toBe("1 of 2")
    fireEvent.click(screen.getByRole("button", { name: "Next match" }))
    expect(status()).toBe("2 of 2")
    expect(activeText()).toEqual(["alpha"])
  })

  it("has its step buttons off while nothing matches", async () => {
    renderPage()
    await ask("open")
    type("zzz")
    expect(status()).toBe(
      "Not found in this runbook. Some parts aren't searched, such as closed logs and form fields.",
    )
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Next match" }).disabled).toBe(
      true,
    )
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Previous match" }).disabled).toBe(
      true,
    )
  })

  it.each([
    ["a Mac", "Macintosh; Intel Mac OS X", "⇧↵", "↵"],
    ["another platform", "X11; Linux x86_64", "Shift+Enter", "Enter"],
  ])("names its buttons' keys as %s has them", async (_, agent, previous, next) => {
    const own = navigator.userAgent
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: agent })
    try {
      renderPage()
      await act(async () => {
        findInPage()
      })
      const titleOf = (name: string) => screen.getByRole("button", { name }).title
      expect(titleOf("Previous match")).toBe(`Previous match (${previous})`)
      expect(titleOf("Next match")).toBe(`Next match (${next})`)
      expect(titleOf("Close find bar")).toBe("Close (Esc)")
    } finally {
      Object.defineProperty(navigator, "userAgent", { configurable: true, value: own })
    }
  })

  it("has the second sentence of no match as the count's tooltip, for a row too narrow to draw it", async () => {
    renderPage()
    await ask("open")
    const second = "Some parts aren't searched, such as closed logs and form fields."
    const counted = count
    type("zzz")
    expect(counted().textContent).toBe(`Not found in this runbook. ${second}`)
    expect(counted().title).toBe(second)
    expect(partIn(counted(), "find-none-more")?.textContent).toBe(`. ${second}`)
    type("alpha")
    expect(counted().title).toBe("")
  })

  it("counts again as the page changes, on the current match, without scrolling", async () => {
    renderPage()
    await ask("open")
    type("alpha")
    fireEvent.keyDown(input(), { key: "Enter" })
    expect(status()).toBe("2 of 2")
    await act(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(resolve)
        }),
    )
    const scrolls = scrolled.length

    const p = document.createElement("p")
    p.textContent = "alpha three"
    const from = performance.now()
    document.body.prepend(p)
    try {
      await waitFor(() => expect(status()).toBe("3 of 3"))
      expect(performance.now() - from).toBeLessThan(300)
      expect([...registry.get(FIND_ACTIVE_HIGHLIGHT)!]).toEqual([
        [...registry.get(FIND_MATCH_HIGHLIGHT)!][2]!,
      ])
      expect(scrolled.length).toBe(scrolls)
    } finally {
      p.remove()
    }
  })

  it("closes on Escape, taking the highlights away and putting the focus on the match", async () => {
    renderPage()
    const run = screen.getByRole("button", { name: "Run" })
    run.focus()
    await ask("open")
    type("alpha")

    fireEvent.keyDown(input(), { key: "Escape" })

    expect(barDrawn()).toBe(false)
    expect(registry.size).toBe(0)
    expect(document.activeElement).toBe(screen.getByText("alpha one"))
  })

  it.each([
    ["nothing matches", "zzz"],
    ["the field is empty", ""],
  ])("gives the focus back where it was when %s", async (_, text) => {
    renderPage()
    const run = screen.getByRole("button", { name: "Run" })
    run.focus()
    await ask("open")
    type("alpha")
    type(text)

    fireEvent.keyDown(input(), { key: "Escape" })

    expect(barDrawn()).toBe(false)
    expect(document.activeElement).toBe(run)
  })

  it("closes with its close button", async () => {
    renderPage()
    await ask("open")
    type("alpha")
    fireEvent.click(screen.getByRole("button", { name: "Close find bar" }))
    expect(barDrawn()).toBe(false)
    expect(registry.size).toBe(0)
    expect(document.activeElement).toBe(screen.getByText("alpha one"))
  })

  it("opens again on the last query, selected, and searches it again", async () => {
    renderPage()
    await ask("open")
    type("alpha")
    fireEvent.keyDown(input(), { key: "Escape" })

    await ask("open")

    expect(input().value).toBe("alpha")
    expect(document.activeElement).toBe(input())
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 5])
    expect(status()).toBe("1 of 2")
    expect(registry.get(FIND_MATCH_HIGHLIGHT)?.size).toBe(2)
  })

  it("opens on Find Next while closed, and takes focus again on Find… while open", async () => {
    renderPage()
    await ask("next")
    expect(document.activeElement).toBe(input())
    screen.getByRole("button", { name: "Run" }).focus()
    await ask("open")
    expect(document.activeElement).toBe(input())
  })

  it("opens on the palette's text and searches it, which replaces the query while open, and keeps it without one", async () => {
    renderPage()
    await act(async () => {
      findInPage("alpha")
    })
    expect(input().value).toBe("alpha")
    expect(document.activeElement).toBe(input())
    expect(status()).toBe("1 of 2")

    await act(async () => {
      findInPage("two")
    })
    expect(input().value).toBe("two")
    expect(status()).toBe("1 of 1")

    await act(async () => {
      findInPage()
    })
    expect(input().value).toBe("two")
  })

  it("counts matches without the Highlight API", async () => {
    Reflect.deleteProperty(CSS, "highlights")
    renderPage()
    await ask("open")
    type("alpha")
    expect(status()).toBe("1 of 2")
    fireEvent.keyDown(input(), { key: "Enter" })
    expect(status()).toBe("2 of 2")
    fireEvent.keyDown(input(), { key: "Escape" })
    expect(barDrawn()).toBe(false)
  })
})

describe("where closing the find bar leaves the focus", () => {
  function renderPlaces() {
    return render(
      <>
        <button type="button">Before</button>
        <h2>heading words</h2>
        <ul>
          <li>item words</li>
        </ul>
        <p data-testid="middle">
          <a href="#first">first</a>
          <button type="button" disabled>
            off
          </button>
          <button type="button" tabIndex={-1}>
            skipped
          </button>
          middle words <a href="#last">last link</a> tail
        </p>
        <p data-testid="off">
          <button type="button" disabled>
            disabled words
          </button>
        </p>
        <pre data-testid="code">
          <code>
            <span>code words</span>
          </code>
        </pre>
        <p tabIndex={0}>owned words</p>
        <FindBar />
      </>,
    )
  }

  async function closeOn(text: string): Promise<HTMLElement> {
    await ask("open")
    type(text)
    fireEvent.keyDown(input(), { key: "Escape" })
    return document.activeElement as HTMLElement
  }

  const button = (name: string) => screen.getByRole("button", { name })
  const link = (name: string) => screen.getByRole("link", { name })
  const tab = (init: KeyboardEventInit = {}) =>
    fireEvent.keyDown(document.activeElement!, { key: "Tab", ...init })

  it("goes to the control that holds the match, else the smallest text block around it", async () => {
    renderPlaces()
    expect(await closeOn("last link")).toBe(link("last link"))
    expect(await closeOn("Before")).toBe(button("Before"))
    expect(await closeOn("heading words")).toBe(screen.getByRole("heading"))
    expect(await closeOn("item words")).toBe(screen.getByRole("listitem"))
    expect(await closeOn("code words")).toBe(screen.getByTestId("code"))
    expect(await closeOn("link tail")).toBe(screen.getByTestId("middle"))
  })

  it("goes to the text block around a control that is off", async () => {
    renderPlaces()
    expect(await closeOn("disabled words")).toBe(screen.getByTestId("off"))
  })

  it("goes to the current match, not the first", async () => {
    renderPage()
    await ask("open")
    type("alpha")
    fireEvent.keyDown(input(), { key: "Enter" })
    fireEvent.keyDown(input(), { key: "Escape" })
    expect(document.activeElement).toBe(screen.getByText("alpha two"))
  })

  it("lends a text block its tabindex until the focus leaves, and leaves an element its own", async () => {
    renderPlaces()
    const item = await closeOn("item words")
    expect(item.getAttribute("tabindex")).toBe("-1")
    fireEvent.blur(item)
    expect(item.getAttribute("tabindex")).toBe("-1")
    button("Before").focus()
    expect(item.hasAttribute("tabindex")).toBe(false)

    const owned = await closeOn("owned words")
    expect(owned).toBe(screen.getByText("owned words"))
    button("Before").focus()
    expect(owned.getAttribute("tabindex")).toBe("0")
  })

  it("lends the tabindex again when nothing matches after a close on a text block", async () => {
    renderPlaces()
    const item = await closeOn("item words")
    expect(await closeOn("zzz")).toBe(item)
    button("Before").focus()
    expect(item.hasAttribute("tabindex")).toBe(false)
  })

  it("tabs from the match, past the controls before it in the same block", async () => {
    renderPlaces()
    await closeOn("middle words")
    expect(tab()).toBe(true)
    expect(document.activeElement).toBe(link("first"))

    await closeOn("middle words")
    expect(tab({ shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(link("first"))
  })

  it("leaves Tab to the browser with a modifier, once another took it, and with no control before the match", async () => {
    renderPlaces()
    const middle = await closeOn("middle words")
    for (const key of ["ctrlKey", "altKey", "metaKey"]) expect(tab({ [key]: true })).toBe(true)
    expect(document.activeElement).toBe(middle)

    const taken = (event: Event) => event.preventDefault()
    document.addEventListener("keydown", taken, true)
    try {
      tab()
    } finally {
      document.removeEventListener("keydown", taken, true)
    }
    expect(document.activeElement).toBe(middle)

    const item = await closeOn("item words")
    expect(tab()).toBe(true)
    expect(tab({ shiftKey: true })).toBe(true)
    expect(document.activeElement).toBe(item)
  })

  it("leaves Tab to the browser in a block the focus left and came back to", async () => {
    renderPlaces()
    const middle = await closeOn("middle words")
    button("Before").focus()
    middle.tabIndex = -1
    middle.focus()
    expect(tab({ shiftKey: true })).toBe(true)
    expect(document.activeElement).toBe(middle)
  })

  it("gives the focus back when the match's text is gone", async () => {
    renderPlaces()
    button("Before").focus()
    await ask("open")
    type("item words")
    screen.getByRole("listitem").textContent = ""
    fireEvent.keyDown(input(), { key: "Escape" })
    expect(document.activeElement).toBe(button("Before"))
  })

  const closers = [
    [
      "Enter on its button",
      () => {
        const close = screen.getByRole("button", { name: "Close find bar" })
        close.focus()
        fireEvent.keyDown(close, { key: "Enter" })
        fireEvent.click(close)
      },
    ],
    ["Escape", () => fireEvent.keyDown(input(), { key: "Escape" })],
  ] as const
  const press = (init: KeyboardEventInit) => fireEvent.keyDown(document.activeElement!, init)

  describe.each(closers)("closed with %s", (_name, close) => {
    it.each([
      ["the match", "item words"],
      ["what had the focus", "zzz"],
    ])("lets no repeat of the held key reach %s", async (_, text) => {
      renderPlaces()
      button("Before").focus()
      await ask("open")
      type(text)
      close()
      expect(document.activeElement).toBe(
        text === "zzz" ? button("Before") : screen.getByRole("listitem"),
      )

      const reached: string[] = []
      const hear = (event: KeyboardEvent) => reached.push(event.key)
      document.addEventListener("keydown", hear, true)
      try {
        for (const key of ["Enter", "Escape", " "]) expect(press({ key, repeat: true })).toBe(false)
        expect(reached).toEqual([])
      } finally {
        document.removeEventListener("keydown", hear, true)
      }
      press({ key: "Enter" })
    })
  })

  it.each([
    ["Enter", "{Enter>4}", "{/Enter}", "{Enter}", false],
    ["Space", "[Space>4]", "[/Space]", "[Space]", true],
  ])(
    "closed by a held %s on its close button, presses nothing on the match until a new press",
    async (_, hold, release, anew, closesOnRelease) => {
      const user = userEvent.setup()
      let clicks = 0
      render(
        <>
          <button type="button" onClick={() => clicks++}>
            Run
          </button>
          <FindBar />
        </>,
      )
      await ask("open")
      await user.keyboard("Run")
      expect(status()).toBe("1 of 1")
      await user.tab()
      await user.tab()
      await user.tab()
      expect(document.activeElement).toBe(button("Close find bar"))

      await user.keyboard(hold)
      const drawnWhileHeld = barDrawn()
      await user.keyboard(release)
      expect(clicks).toBe(0)
      expect(drawnWhileHeld).toBe(closesOnRelease)
      expect(barDrawn()).toBe(false)
      expect(document.activeElement).toBe(button("Run"))

      await user.keyboard(anew)
      expect(clicks).toBe(1)
    },
  )

  it("stays open on an Escape that is composing text", async () => {
    renderPlaces()
    await ask("open")
    type("item words")
    fireEvent.keyDown(input(), { key: "Escape", isComposing: true })
    expect(barDrawn()).toBe(true)
    expect(document.activeElement).toBe(input())
  })

  it("stays where the person went while it was open", async () => {
    renderPlaces()
    await ask("open")
    type("item words")
    button("Before").focus()
    fireEvent.click(button("Close find bar"))
    expect(barDrawn()).toBe(false)
    expect(document.activeElement).toBe(button("Before"))
  })
})

describe("the find bar and what is over the page", () => {
  function Page({ waits = false }: { readonly waits?: boolean }) {
    const [open, setOpen] = useState(false)
    return (
      <>
        <div aria-hidden={open ? "true" : undefined}>
          <button type="button" onClick={() => setOpen(true)}>
            Maximize
          </button>
          <p>alpha one</p>
          <FindBar />
        </div>
        {open ? (
          <div role="dialog" {...(waits ? FIND_BAR_WAITS : {})}>
            <p>alpha in the dialog</p>
            <button
              type="button"
              ref={(element) => {
                element?.focus()
              }}
            >
              Close
            </button>
          </div>
        ) : null}
      </>
    )
  }

  it("closes when a modal dialog opens over it", async () => {
    render(<Page />)
    await ask("open")
    type("alpha")
    expect(status()).toBe("1 of 1")

    fireEvent.click(screen.getByRole("button", { name: "Maximize" }))

    await waitFor(() => expect(barDrawn()).toBe(false))
    expect(registry.size).toBe(0)
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }))
    expect(document.querySelectorAll("[tabindex]")).toHaveLength(0)
  })

  it("waits out a modal dialog marked FIND_BAR_WAITS, such as the command palette", async () => {
    render(<Page waits />)
    await ask("open")
    type("alpha")

    fireEvent.click(screen.getByRole("button", { name: "Maximize" }))
    await act(async () => {})

    expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull()
    expect(barDrawn()).toBe(true)
    expect(activeText()).toEqual(["alpha"])
  })

  it("closes itself as it opens when a modal dialog keeps focus", async () => {
    renderPage()
    const trap = screen.getByRole("button", { name: "Run" })
    trap.focus()
    const keep = (event: FocusEvent) => {
      if (event.target !== trap) trap.focus()
    }
    document.addEventListener("focusin", keep)
    try {
      await ask("open")
      expect(barDrawn()).toBe(false)
      expect(document.activeElement).toBe(trap)
    } finally {
      document.removeEventListener("focusin", keep)
    }
  })

  it("stays open for a menu, which hides the page but is not a dialog, and a popover, a dialog that hides nothing", async () => {
    function Over({ menu, popover }: { readonly menu: boolean; readonly popover: boolean }) {
      return (
        <>
          <div aria-hidden={menu ? "true" : undefined}>
            <p>alpha one</p>
            <FindBar />
          </div>
          {menu ? (
            <div role="menu">
              <button type="button" role="menuitem" ref={(element) => element?.focus()}>
                Raw
              </button>
            </div>
          ) : null}
          {popover ? (
            <div role="dialog">
              <button type="button" ref={(element) => element?.focus()}>
                us-east-1
              </button>
            </div>
          ) : null}
        </>
      )
    }
    const { rerender } = render(<Over menu={false} popover={false} />)
    await ask("open")
    type("alpha")

    rerender(<Over menu popover={false} />)
    await act(async () => {})
    expect(barDrawn()).toBe(true)
    rerender(<Over menu={false} popover />)
    await act(async () => {})
    expect(barDrawn()).toBe(true)
    expect(status()).toBe("1 of 1")
  })
})

describe("a part of the page with a search of its own", () => {
  function withLogs(): { readonly taken: string[]; readonly stop: () => void } {
    const taken: string[] = []
    const stop = takeFindCommands((action, focused) => {
      if (focused.closest('[aria-label="Log output"]') === null) return false
      taken.push(action)
      return true
    })
    return { taken, stop }
  }

  function renderWithLogs() {
    return render(
      <>
        <p>alpha one</p>
        <section aria-label="Log output" tabIndex={-1}>
          alpha in the logs
        </section>
        <FindBar />
      </>,
    )
  }

  it("takes Find…, Find Next and Find Previous while focus is in it, and the find bar does nothing", async () => {
    const logs = withLogs()
    try {
      renderWithLogs()
      screen.getByRole("region", { name: "Log output" }).focus()
      await ask("open")
      await ask("next")
      await ask("previous")
      expect(logs.taken).toEqual(["open", "next", "previous"])
      expect(barDrawn()).toBe(false)
    } finally {
      logs.stop()
    }
  })

  it("leaves them to the find bar while focus is elsewhere, and once it stops taking them", async () => {
    const logs = withLogs()
    renderWithLogs()
    await ask("open")
    expect(barDrawn()).toBe(true)
    expect(logs.taken).toEqual([])

    fireEvent.keyDown(input(), { key: "Escape" })
    logs.stop()
    screen.getByRole("region", { name: "Log output" }).focus()
    await ask("open")
    expect(barDrawn()).toBe(true)
    expect(logs.taken).toEqual([])
  })

  const logRegion = () => screen.getByRole("region", { name: "Log output" })

  async function closeOnTheLog(): Promise<HTMLElement> {
    await ask("open")
    type("logs")
    fireEvent.keyDown(input(), { key: "Escape" })
    expect(document.activeElement).toBe(logRegion())
    return logRegion()
  }

  it.each(["open", "next", "previous"] as const)(
    "leaves %s to the find bar while the focus is where closing it left it, on a match in that part",
    async (action) => {
      const logs = withLogs()
      try {
        renderWithLogs()
        await closeOnTheLog()

        await ask(action)

        expect(logs.taken).toEqual([])
        expect(input().value).toBe("logs")
      } finally {
        logs.stop()
      }
    },
  )

  it.each(["open", "next", "previous"] as const)(
    "leaves %s to the find bar after No results, with the focus back in that part",
    async (action) => {
      const logs = withLogs()
      try {
        renderWithLogs()
        logRegion().focus()
        await act(async () => {
          findInPage()
        })
        type("zzz")
        fireEvent.keyDown(input(), { key: "Escape" })
        expect(document.activeElement).toBe(logRegion())

        await ask(action)

        expect(logs.taken).toEqual([])
        expect(input().value).toBe("zzz")
      } finally {
        logs.stop()
      }
    },
  )

  it("takes them again once the pointer is pressed in it, though it keeps the focus", async () => {
    const logs = withLogs()
    try {
      renderWithLogs()
      const log = await closeOnTheLog()

      fireEvent.pointerDown(log)
      await ask("next")

      expect(document.activeElement).toBe(log)
      expect(logs.taken).toEqual(["next"])
    } finally {
      logs.stop()
    }
  })

  it("takes them again once the focus has left it, also after it comes back", async () => {
    const logs = withLogs()
    try {
      renderWithLogs()
      const log = await closeOnTheLog()

      log.blur()
      log.focus()
      await ask("previous")

      expect(logs.taken).toEqual(["previous"])
    } finally {
      logs.stop()
    }
  })

  it("leaves them to the find bar through a switch to another window and back", async () => {
    const logs = withLogs()
    try {
      renderWithLogs()
      const log = await closeOnTheLog()

      // A window that loses the focus blurs the element, which the page keeps as its focus.
      fireEvent.blur(log)
      fireEvent.focus(log)
      await ask("open")

      expect(logs.taken).toEqual([])
      expect(barDrawn()).toBe(true)
    } finally {
      logs.stop()
    }
  })

  it("never gets the palette's find in page, which opens the find bar wherever focus is", async () => {
    const logs = withLogs()
    try {
      renderWithLogs()
      screen.getByRole("region", { name: "Log output" }).focus()
      await act(async () => {
        findInPage("alpha")
      })
      expect(logs.taken).toEqual([])
      expect(status()).toBe("1 of 2")
    } finally {
      logs.stop()
    }
  })
})

describe("the find shortcuts", () => {
  // jsdom's user agent names no Mac, so the window binds Ctrl's shortcuts.
  const press = (key: string, modifiers: KeyboardEventInit = {}): KeyboardEvent => {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...modifiers,
    })
    const target = document.activeElement ?? document.body
    act(() => {
      target.dispatchEvent(event)
    })
    return event
  }

  it("Ctrl+F opens the bar, Ctrl+G and Shift+Ctrl+G step, and each press is taken", () => {
    renderPage()
    expect(press("f", { ctrlKey: true }).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(input())
    type("alpha")
    expect(press("g", { ctrlKey: true }).defaultPrevented).toBe(true)
    expect(status()).toBe("2 of 2")
    expect(press("G", { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true)
    expect(status()).toBe("1 of 2")
  })

  it("leaves other keys, Cmd's on this platform, and a key the page already took", () => {
    renderPage()
    for (const [key, modifiers] of [
      ["f", {}],
      ["f", { metaKey: true }],
      ["f", { ctrlKey: true, altKey: true }],
      ["f", { ctrlKey: true, shiftKey: true }],
      ["h", { ctrlKey: true }],
    ] as const) {
      expect(press(key, modifiers).defaultPrevented).toBe(false)
    }
    expect(barDrawn()).toBe(false)

    const taken = (event: KeyboardEvent) => event.preventDefault()
    document.addEventListener("keydown", taken)
    try {
      press("f", { ctrlKey: true })
      expect(barDrawn()).toBe(false)
    } finally {
      document.removeEventListener("keydown", taken)
    }
  })

  it("on a layout whose letters aren't Latin, takes F and G by the key's place", () => {
    renderPage()
    expect(press("а", { ctrlKey: true, code: "KeyF" }).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(input())
    type("alpha")
    expect(press("п", { ctrlKey: true, code: "KeyG" }).defaultPrevented).toBe(true)
    expect(status()).toBe("2 of 2")
    expect(press("П", { ctrlKey: true, shiftKey: true, code: "KeyG" }).defaultPrevented).toBe(true)
    expect(status()).toBe("1 of 2")
    expect(press("в", { ctrlKey: true, code: "KeyD" }).defaultPrevented).toBe(false)
  })

  it("on a Latin layout, goes by the letter typed, not the key's place", () => {
    renderPage()
    expect(press("u", { ctrlKey: true, code: "KeyF" }).defaultPrevented).toBe(false)
    expect(barDrawn()).toBe(false)
    expect(press("f", { ctrlKey: true, code: "KeyY" }).defaultPrevented).toBe(true)
    expect(barDrawn()).toBe(true)
  })

  it("on macOS, binds Cmd's, and leaves Ctrl+F to the text field", () => {
    const asked: unknown[] = []
    const stopListening = onFindCommand((command) => asked.push(command))
    const unbind = bindFindShortcuts(true)
    try {
      press("f", { metaKey: true })
      press("g", { metaKey: true })
      press("G", { metaKey: true, shiftKey: true })
      expect(press("f", { ctrlKey: true }).defaultPrevented).toBe(false)
      expect(asked).toEqual([{ action: "open" }, { action: "next" }, { action: "previous" }])
    } finally {
      unbind()
      stopListening()
    }
  })
})

describe("what a screen reader hears from the find bar", () => {
  const announced = () => within(screen.getByRole("search")).getByRole("status")

  function record(): string[] {
    const heard: string[] = []
    new MutationObserver(() => {
      const words = announced().textContent
      if (words !== "") heard.push(words!)
    }).observe(announced(), { childList: true, characterData: true, subtree: true })
    return heard
  }

  // The words are given after the typing stops, then drawn into the region a moment later.
  const settled = async () => {
    for (const milliseconds of [350, 150])
      await act(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, milliseconds)
        })
      })
  }

  it("is the count once after typing and after each step, and nothing while only the page changes", async () => {
    renderPage()
    await ask("open")
    const heard = record()
    type("al")
    type("alpha")
    expect(heard).toEqual([])
    await settled()
    expect(heard).toEqual(["1 of 2"])
    fireEvent.keyDown(input(), { key: "Enter" })
    await settled()
    expect(heard).toEqual(["1 of 2", "2 of 2"])

    const log = document.createElement("p")
    document.body.append(log)
    try {
      for (let line = 1; line <= 3; line++) {
        log.textContent = "alpha ".repeat(line)
        await waitFor(() => expect(status()).toBe(`2 of ${2 + line}`))
      }
      await settled()
      expect(heard).toEqual(["1 of 2", "2 of 2"])
    } finally {
      log.remove()
    }
  })

  it("is both sentences when nothing matches", async () => {
    renderPage()
    await ask("open")
    type("zzz")
    await settled()
    expect(announced().textContent).toBe(
      "Not found in this runbook. Some parts aren't searched, such as closed logs and form fields.",
    )
  })
})

describe("an Enter held on the find bar's field", () => {
  const enter = (repeat: boolean) => fireEvent.keyDown(input(), { key: "Enter", repeat })

  it("does nothing until released when it went down before the field had the focus", async () => {
    renderPage()
    await ask("open")
    type("alpha")
    expect(enter(true)).toBe(false)
    expect(status()).toBe("1 of 2")
    enter(true)
    expect(status()).toBe("1 of 2")
    enter(false)
    expect(status()).toBe("2 of 2")
  })

  it("goes on through the matches when it went down in the field, until the focus leaves", async () => {
    renderPage()
    await ask("open")
    type("alpha")
    enter(false)
    enter(true)
    expect(status()).toBe("1 of 2")
    enter(true)
    expect(status()).toBe("2 of 2")
    screen.getByRole("button", { name: "Run" }).focus()
    input().focus()
    enter(true)
    expect(status()).toBe("2 of 2")
  })
})
