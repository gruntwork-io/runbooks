import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Effect, Scope } from "effect"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import { installDom } from "./testDom.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { RunbookColumn } = await import("./runbookColumn.tsx")
const { ContentsPanel } = await import("./contents/contentsPanel.tsx")
const { makeWindowCommands } = await import("./palette/windowCommands.ts")
const { keepHeight } = await import("./keptHeight.ts")
const { bringIntoView, dropLanding } = await import("./scrolling.ts")
const { makeStore } = await import("./store.ts")
const { OpeningContext } = await import("./following.ts")
const { makeOpening, SETTLED } = await import("./opening.ts")
const { makeLiveStore } = await import("./live.ts")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")

const ROW = 58
const VIEW = 500

/** What the page holds at first, so a taller page can't be scrolled as far. */
const CONTENT = 2000

const observers = new Map<() => void, Element[]>()
class Observer {
  readonly notify: () => void
  constructor(notify: () => void) {
    this.notify = notify
  }
  observe(element: Element): void {
    observers.set(this.notify, [...(observers.get(this.notify) ?? []), element])
  }
  disconnect(): void {
    observers.delete(this.notify)
  }
}

let low = false
const lowChanged = new Set<() => void>()

const tall = (element: Element): number =>
  [...element.querySelectorAll<HTMLElement>("[data-tall]")].reduce(
    (sum, each) => sum + Number(each.dataset.tall),
    element.querySelector(':scope > [role="search"]') === null ? 0 : ROW,
  )

const above = (page: Element): number => {
  let sum = 0
  for (let at = page.previousElementSibling; at !== null; at = at.previousElementSibling)
    sum += tall(at)
  return sum
}

const owned = {
  rect: Element.prototype.getBoundingClientRect,
  observer: globalThis.ResizeObserver,
  media: window.matchMedia,
}

beforeEach(() => {
  low = false
  Reflect.set(globalThis, "ResizeObserver", Observer)
  Reflect.set(window, "matchMedia", () => ({
    get matches() {
      return low
    },
    addEventListener: (_: string, changed: () => void) => lowChanged.add(changed),
    removeEventListener: (_: string, changed: () => void) => lowChanged.delete(changed),
  }))
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.matches("main"))
      return DOMRect.fromRect(this.hasAttribute("data-undrawn") ? {} : { y: above(this) })
    if (this.firstElementChild?.matches('[data-testid="notice"]'))
      return DOMRect.fromRect({ height: tall(this) })
    return DOMRect.fromRect()
  }
})

afterEach(() => {
  cleanup()
  observers.clear()
  lowChanged.clear()
  Element.prototype.getBoundingClientRect = owned.rect
  Reflect.set(globalThis, "ResizeObserver", owned.observer)
  Reflect.set(window, "matchMedia", owned.media)
})

const Notice = ({ tall: height }: { readonly tall: number }) => (
  <p data-testid="notice" data-tall={height}>
    A notice
  </p>
)

function setUp(noticeTall?: number) {
  const words = makeStore("")
  const column = (height: number | undefined, key = "one") => (
    <RunbookColumn
      key={key}
      findWords={words}
      notice={height === undefined ? undefined : <Notice tall={height} />}
    >
      <p>alpha one</p>
    </RunbookColumn>
  )
  const view = render(column(noticeTall))
  let drawn = true
  let scrollTop = 0
  let content = CONTENT
  const page = () => screen.getByRole("main")
  const lay = () => {
    const main = page()
    const height = () => (drawn ? VIEW - above(main) : 0)
    Object.defineProperties(main, {
      clientHeight: { configurable: true, get: height },
      scrollHeight: { configurable: true, get: () => content },
      scrollTop: {
        configurable: true,
        get: () => Math.max(0, Math.min(scrollTop, content - height())),
        set: (next: number) => {
          if (drawn) scrollTop = Math.max(0, Math.min(next, content - height()))
        },
      },
    })
  }
  lay()
  return {
    page,
    scrolled: () => page().scrollTop,
    scrollTo: (to: number) => {
      page().scrollTop = to
      fireEvent.scroll(page())
    },
    resized: (which: (element: Element) => boolean = () => true) =>
      act(() => observers.forEach((observed, notify) => observed.some(which) && notify())),
    draw: (is: boolean) => {
      drawn = is
      page().toggleAttribute("data-undrawn", !is)
    },
    /** The browser moves the scroll for what grows above the view, before it tells of a scroll. */
    grow: (where: "above" | "below", by: number) => {
      content += by
      if (where === "above" && scrollTop > 0) scrollTop += by
    },
    show: (height: number | undefined, key?: string) => {
      view.rerender(column(height, key))
      lay()
    },
    words,
  }
}

const openFind = () =>
  act(async () => {
    const { find } = await import("./find/commands.ts")
    find("open")
  })

const field = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Find in runbook" })
const closeFind = () => fireEvent.keyDown(field(), { key: "Escape" })
const inColumn = (page: HTMLElement) =>
  [...page.parentElement!.children].map((child) => {
    if (child === page) return "page"
    if (child.contains(screen.getByRole("search"))) return "find"
    return child.contains(screen.getByTestId("notice")) ? "notice" : child.outerHTML
  })

describe("the place above the page", () => {
  it("has a notice above the page, and Find's row between the two", async () => {
    const { page } = setUp(40)
    await openFind()
    expect(inColumn(page())).toEqual(["notice", "find", "page"])
    expect(page().parentElement!.firstElementChild!.textContent).toBe("A notice")
    expect(page().textContent).toBe("alpha one")
  })

  it("has the notice first in the page in a low window, with Find's row still above the page", async () => {
    low = true
    const { page } = setUp(40)
    await openFind()
    expect(inColumn(page())).toEqual(["find", "page"])
    expect(page().firstElementChild!.textContent).toBe("A notice")

    low = false
    act(() => lowChanged.forEach((changed) => changed()))
    expect(inColumn(page())[0]).toBe("notice")
    expect(page().textContent).toBe("alpha one")
  })
})

describe("the page's scroll as what stands above it gets taller or lower", () => {
  it("follows Find's row, and a notice that comes, grows and goes", async () => {
    const column = setUp()
    column.scrollTo(300)
    await openFind()
    expect(column.scrolled()).toBe(300 + ROW)
    closeFind()
    expect(column.scrolled()).toBe(300)

    column.show(40)
    expect(column.scrolled()).toBe(340)
    column.show(100)
    expect(column.scrolled()).toBe(400)
    column.show(undefined)
    expect(column.scrolled()).toBe(300)
  })

  it("leaves the very top where it is as something comes, so the text moves down", async () => {
    const column = setUp()
    await openFind()
    expect(column.scrolled()).toBe(0)
    column.show(40)
    expect(column.scrolled()).toBe(0)
  })

  it("leaves a place come back to where it is as its notice comes with it, before the browser told of a scroll", () => {
    const column = setUp()
    column.page().scrollTop = 300
    column.show(40)
    expect(column.scrolled()).toBe(300)
  })

  it("goes by the scroll from before, where the browser clamped it at the page's end", async () => {
    const column = setUp()
    await openFind()
    const end = CONTENT - (VIEW - ROW)
    column.scrollTo(end)
    closeFind()
    expect(column.scrolled()).toBe(end - ROW)
  })

  it("follows a notice that changes by itself", () => {
    const column = setUp(40)
    // jsdom lays nothing out until the page is given its sizes, after the first draw.
    column.resized()
    column.scrollTo(300)
    screen.getByTestId("notice").dataset.tall = "100"
    column.resized()
    expect(column.scrolled()).toBe(360)
  })

  it("leaves a notice in the page of a low window to the browser, and what is held where it is", () => {
    low = true
    const column = setUp(40)
    column.resized()
    column.scrollTo(300)
    const held = column.page().querySelector("p")!
    let grown = 0
    held.getBoundingClientRect = () => DOMRect.fromRect({ y: 500 + grown - column.scrolled() })
    const kept = keepHeight(column.page(), held, 200)
    screen.getByTestId("notice").dataset.tall = "100"
    grown = 60
    column.grow("above", grown)
    column.resized()
    column.resized()
    kept.stop()
    expect(column.scrolled()).toBe(360)
  })

  const LAST = CONTENT - (VIEW - 40)

  it.each([
    ["in the middle", 300],
    ["at the page's end", LAST],
    ["less than the notice's height from the end", LAST - 10],
  ])(
    "adds to what the browser did for a page that changes above the view as the notice goes, %s",
    (_, at) => {
      for (const by of [246, -246]) {
        const column = setUp(40)
        column.resized()
        column.scrollTo(at)
        column.grow("above", by)
        column.show(undefined)
        expect(column.scrolled()).toBe(at + by - 40)
        column.scrollTo(at + by - 40)
        column.grow("above", -by)
        column.show(40)
        expect(column.scrolled()).toBe(at)
        cleanup()
      }
    },
  )

  it.each([
    ["taller", 500],
    ["so much shorter that its end comes into view", -500],
  ])("moves by the notice's height for a page that gets %s below the view", (_, by) => {
    const column = setUp(40)
    column.resized()
    column.scrollTo(1000)
    column.grow("below", by)
    column.show(undefined)
    expect(column.scrolled()).toBe(960)
  })

  it("goes by the page as it is once it got taller near its end, with no scroll since", () => {
    const column = setUp(40)
    column.resized()
    column.scrollTo(LAST - 5)
    column.grow("below", 20)
    column.resized((element) => element.textContent === "alpha one" && element !== column.page())
    column.show(undefined)
    expect(column.scrolled()).toBe(LAST - 5 - 40)
  })

  it("is back at the page's end once a notice came and went, before the browser told of a scroll", () => {
    const column = setUp()
    column.scrollTo(CONTENT - VIEW)
    column.show(40)
    expect(column.scrolled()).toBe(LAST)
    column.show(undefined)
    expect(column.scrolled()).toBe(CONTENT - VIEW)
  })

  it("waits while the page isn't drawn, and follows once it is", async () => {
    const column = setUp()
    column.scrollTo(300)
    column.draw(false)
    await openFind()
    column.draw(true)
    column.resized()
    expect(column.scrolled()).toBe(300 + ROW)
  })

  it("follows a notice that went while the page wasn't drawn, once it is", () => {
    const column = setUp(40)
    column.resized()
    column.scrollTo(300)
    column.draw(false)
    column.show(undefined)
    column.draw(true)
    column.resized()
    expect(column.scrolled()).toBe(260)
  })

  it("keeps a held element where it is on the screen, not where it is in the page", async () => {
    const column = setUp()
    column.scrollTo(300)
    const held = column.page().querySelector("p")!
    held.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: above(column.page()) + 500 - column.scrolled() })
    const kept = keepHeight(column.page(), held, 200)
    await openFind()
    column.resized()
    kept.stop()
    expect(column.scrolled()).toBe(300 + ROW)
  })
})

describe("a landing under way as what stands above the page changes", () => {
  afterEach(dropLanding)
  quickTimers()

  const changes: ReadonlyArray<readonly [string, (column: ReturnType<typeof setUp>) => void]> = [
    ["the notice goes", (column) => column.show(undefined)],
    [
      "the notice grows by itself",
      (column) => {
        screen.getByTestId("notice").dataset.tall = "100"
        column.resized()
      },
    ],
  ]

  it.each(changes)("is asked for again, to the same step, once %s", async (_, change) => {
    const column = setUp(40)
    column.resized()
    column.scrollTo(300)
    column.page().style.overflowY = "auto"
    const step = column.page().querySelector("p")!
    const asked: unknown[] = []
    step.scrollIntoView = (options) => void asked.push(options)
    bringIntoView(step, "start")

    change(column)
    for (let at = 0; at < 3; at++)
      await new Promise((resolve) => {
        requestAnimationFrame(resolve)
      })

    const smooth = { behavior: "smooth", block: "start" }
    expect(asked).toEqual([smooth, smooth])
  })
})

describe("Find's row over another session", () => {
  it("is gone, moves no focus, and opens again with its words, selected", async () => {
    const column = setUp()
    await openFind()
    fireEvent.change(field(), { target: { value: "alpha" } })

    column.show(undefined, "two")

    expect(screen.queryByRole("search")).toBeNull()
    expect(document.activeElement).toBe(document.body)
    await openFind()
    expect(field().value).toBe("alpha")
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, 5])
  })
})

describe("Find's row going from the very top of the page", () => {
  it("leaves a place held for the page where it was", async () => {
    const column = setUp()
    await openFind()
    let pushedDown = 0
    const held = column.page().querySelector("p")!
    held.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: above(column.page()) + 500 + pushedDown - column.scrolled() })
    const kept = keepHeight(column.page(), held, 500)
    closeFind()
    pushedDown = 200
    column.resized()
    kept.stop()
    expect(column.scrolled()).toBe(200)
  })
})

describe("the page of a runbook that was just opened", () => {
  it("takes the focus for a key that scrolls, pressed with nothing focused", () => {
    const { page } = setUp()
    fireEvent.keyDown(document.body, { key: "PageDown" })
    expect(document.activeElement).toBe(page())
  })

  it("leaves the focus for a key typed in a field, and for a shortcut", async () => {
    setUp()
    fireEvent.keyDown(document.body, { key: "ArrowDown", ctrlKey: true })
    fireEvent.keyDown(document.body, { key: "ArrowDown", metaKey: true })
    expect(document.activeElement).toBe(document.body)
    await openFind()
    fireEvent.keyDown(field(), { key: " " })
    expect(document.activeElement).toBe(field())
  })

  const pageDown = () => fireEvent.keyDown(document.body, { key: "PageDown" })

  it.each([
    ["a press in the page's text", () => fireEvent.pointerDown(screen.getByText("alpha one"))],
    ["a press beside the page, such as in a file", () => fireEvent.pointerDown(document.body)],
    [
      "a focus that was then dropped",
      () => {
        const button = document.body.appendChild(document.createElement("button"))
        button.focus()
        button.remove()
      },
    ],
  ])("leaves the focus after %s, until another session is shown", (_, touch) => {
    const column = setUp()
    touch()
    pageDown()
    expect(document.activeElement).toBe(document.body)

    column.show(undefined, "two")
    pageDown()
    expect(document.activeElement).toBe(column.page())
  })

  it.each([
    ["a dialog is open", () => <div role="dialog" />],
    [
      "the Contents panel lies over the page",
      () => {
        const scope = Effect.runSync(Scope.make())
        const engine = Effect.runSync(
          Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
        )
        return (
          <ContentsPanel
            commands={makeWindowCommands(engine)}
            over
            onHide={() => {}}
            onGoneWithFocus={() => {}}
          />
        )
      },
    ],
  ])("leaves the focus while %s", (_, inTheWay) => {
    const { page } = setUp()
    const over = render(inTheWay())
    pageDown()
    expect(document.activeElement).toBe(document.body)

    over.unmount()
    pageDown()
    expect(document.activeElement).toBe(page())
  })

  it("is hidden until the states are in, or the half second is up", () => {
    const opening = makeStore({ ...SETTLED.get(), known: false })
    render(
      <OpeningContext value={{ ...SETTLED, get: opening.get, subscribe: opening.subscribe }}>
        <RunbookColumn findWords={makeStore("")}>
          <p>alpha one</p>
        </RunbookColumn>
      </OpeningContext>,
    )
    const column = () => screen.getByRole("main").parentElement!
    expect(column().hasAttribute("data-opening")).toBe(true)
    act(() => opening.set({ ...opening.get(), late: true }))
    expect(column().hasAttribute("data-opening")).toBe(false)
    act(() => opening.set({ ...opening.get(), late: false, known: true }))
    expect(column().hasAttribute("data-opening")).toBe(false)
  })

  it("is drawn before Find's field takes the focus", async () => {
    render(
      <OpeningContext value={makeOpening({ live: makeLiveStore(), place: undefined })}>
        <RunbookColumn findWords={makeStore("alpha")}>
          <p>alpha one</p>
        </RunbookColumn>
      </OpeningContext>,
    )
    const column = screen.getByRole("main").parentElement!
    let hidden = column.hasAttribute("data-opening")
    expect(hidden).toBe(true)
    column.addEventListener("focusin", () => (hidden = column.hasAttribute("data-opening")))
    await openFind()
    expect(document.activeElement).toBe(screen.getByRole("textbox"))
    expect(hidden).toBe(false)
  })
})
