import { afterAll, afterEach, describe, expect, it, jest } from "bun:test"
import { installClipboard, installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { CopyPath, copyShellForm, PathCopyingContext, PathMenu } = await import("./copy-path.tsx")
const { AppModal } = await import("./app-modal.tsx")
const { COVER } = await import("./press-cover.tsx")
const { DialogTitle } = await import("./dialog.tsx")
const { useState } = await import("react")
const { flushSync } = await import("react-dom")
afterEach(cleanup)

const OVERRIDE = String.fromCodePoint(0x202e)

const quoting = (path: string) =>
  path.includes(" ")
    ? ({ _tag: "Word", word: `'${path}'` } as const)
    : path.includes(OVERRIDE)
      ? ({ _tag: "Unsafe", reason: "it holds U+202E, an invisible character" } as const)
      : ({ _tag: "Word", word: path } as const)

const draw = (
  props: Partial<Parameters<typeof CopyPath>[0]> = {},
  path = "/work/deploy/runbook.mdx",
) =>
  render(
    <PathCopyingContext value={quoting}>
      <CopyPath path={path} shown={path} {...props} />
    </PathCopyingContext>,
  )

const button = () => screen.getByRole("button")

const press = (name: string) =>
  act(async () => void fireEvent.click(screen.getByRole("menuitem", { name })))

describe("the kit's path copier", () => {
  it("copies the path as the shell the window gave reads it, and says Copied", async () => {
    const written = installClipboard()
    draw({}, "/work/my deploy/runbook.mdx")
    await act(async () => void fireEvent.click(button()))
    expect(written).toEqual(["'/work/my deploy/runbook.mdx'"])
    expect(screen.getByRole("status").textContent).toBe("Copied")
    expect(button().querySelector("[data-copied]")).not.toBeNull()
  })

  it("copies nothing for a path the shell can't take, says why, and points to the menu", async () => {
    const written = installClipboard()
    draw({}, `/work/a${OVERRIDE}b`)
    await act(async () => void fireEvent.click(button()))
    expect(written).toEqual([])
    expect(screen.getByRole("status").textContent).toBe(
      "Not copied: it holds U+202E, an invisible character. Right-click and choose Copy path.",
    )
    expect(button().getAttribute("title")).toContain("Can't copy for a shell, as it holds U+202E")
  })

  it("says it can't copy for a shell when the window has not said which shell, rather than guess", async () => {
    const written = installClipboard()
    render(<CopyPath path="/work/x" shown="/work/x" />)
    await act(async () => void fireEvent.click(button()))
    expect(written).toEqual([])
    expect(screen.getByRole("status").textContent).toContain(
      "has not said which shell it copies for",
    )
  })

  it("offers the path as written and for a shell in a menu on a right-click, and copies the one chosen", async () => {
    const written = installClipboard()
    draw({}, "/work/my deploy/x")
    fireEvent.contextMenu(button())
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Copy path",
      "Copy path quoted for a shell",
    ])
    await press("Copy path")
    expect(written).toEqual(["/work/my deploy/x"])
    expect(screen.queryByRole("menu")).toBeNull()
    fireEvent.contextMenu(button())
    await press("Copy path quoted for a shell")
    expect(written).toEqual(["/work/my deploy/x", "'/work/my deploy/x'"])
  })

  it("offers the same menu from the keyboard, with the menu key or Shift+F10, and opens nothing for another key", () => {
    draw()
    fireEvent.keyDown(button(), { key: "Enter" })
    expect(screen.queryByRole("menu")).toBeNull()
    fireEvent.keyDown(button(), { key: "ContextMenu" })
    expect(screen.getByRole("menu", { name: "Copy path" })).toBeDefined()
    cleanup()
    draw()
    fireEvent.keyDown(button(), { key: "F10", shiftKey: true })
    expect(screen.getByRole("menu")).toBeDefined()
    cleanup()
    draw()
    fireEvent.keyDown(button(), { key: "F10" })
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("moves between the menu's items with the arrow keys, wrapping at each end, starting on the first", () => {
    draw()
    fireEvent.contextMenu(button())
    const focused = () => document.activeElement?.textContent
    expect(focused()).toBe("Copy path")
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" })
    expect(focused()).toBe("Copy path quoted for a shell")
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" })
    expect(focused()).toBe("Copy path")
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowUp" })
    expect(focused()).toBe("Copy path quoted for a shell")
  })

  it("leaves the keys their item under a pointer that moves over another", () => {
    draw()
    fireEvent.contextMenu(button())
    const [first, second] = screen.getAllByRole("menuitem")
    fireEvent.pointerMove(second!, { pointerType: "mouse" })
    fireEvent.pointerEnter(second!, { pointerType: "mouse" })
    expect(document.activeElement === first).toBe(true)
  })

  it("closes the menu with Escape and gives the focus back to the button", () => {
    draw()
    fireEvent.contextMenu(button())
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByRole("menu")).toBeNull()
    expect(document.activeElement).toBe(button())
  })

  it("lets nothing around it hear the repeats of the Escape that closed the menu", () => {
    const heard: boolean[] = []
    render(
      <div onKeyDown={(event) => void heard.push(event.repeat)}>
        <CopyPath path="/work/x" shown="/work/x" />
      </div>,
    )
    fireEvent.contextMenu(button())
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    expect(document.activeElement).toBe(button())
    fireEvent.keyDown(document.activeElement!, { key: "Escape", repeat: true })
    expect(heard).toEqual([false])
  })

  it("gives the focus back to the button after a choice, where a held Enter copies once", async () => {
    const written = installClipboard()
    draw()
    fireEvent.contextMenu(button())
    const user = userEvent.setup()
    await user.keyboard("{Enter>2}")
    expect(document.activeElement === button()).toBe(true)
    expect(written).toEqual(["/work/deploy/runbook.mdx"])
  })

  it.each([
    ["a scroll", () => fireEvent.scroll(document)],
    ["a resize", () => fireEvent.resize(window)],
    ["a change of window", () => fireEvent.blur(window)],
  ])("gives the focus back to the button, without a scroll, when %s closes the menu", (_, away) => {
    draw()
    fireEvent.contextMenu(button())
    const focus = jest.spyOn(button(), "focus")
    away()
    expect(screen.queryByRole("menu")).toBeNull()
    expect(document.activeElement === button()).toBe(true)
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])
  })

  it("only closes the menu on a press beside it, which a cover under it takes until its click, and focuses the button", async () => {
    const written = installClipboard()
    draw()
    fireEvent.contextMenu(button())
    const cover = document.querySelector(COVER)!
    const menu = screen.getByRole("menu")
    expect(cover.compareDocumentPosition(menu)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    // A browser draws between the document's listeners and React's; jsdom in act doesn't.
    const drawnBetween = () => flushSync(() => {})
    document.body.addEventListener("pointerdown", drawnBetween, true)
    const user = userEvent.setup()
    await user.pointer({ keys: "[MouseLeft>]", target: cover })
    document.body.removeEventListener("pointerdown", drawnBetween, true)
    expect(screen.queryByRole("menu")).toBeNull()
    expect(document.querySelector(COVER) === cover).toBe(true)
    await user.pointer({ keys: "[/MouseLeft]", target: cover })
    expect(document.querySelector(COVER)).toBeNull()
    expect(document.activeElement === button()).toBe(true)
    expect(written).toEqual([])
  })

  it("closes the menu on a press outside it, on Tab, and when the window loses focus, copying nothing", () => {
    const written = installClipboard()
    draw()
    fireEvent.contextMenu(button())
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole("menu")).toBeNull()
    fireEvent.contextMenu(button())
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Tab" })
    expect(screen.queryByRole("menu")).toBeNull()
    fireEvent.contextMenu(button())
    fireEvent.blur(window)
    expect(screen.queryByRole("menu")).toBeNull()
    expect(written).toEqual([])
  })

  it("draws the menu in the page's body, so that a transform around the button doesn't move it", () => {
    render(
      <div style={{ transform: "translate(0)" }}>
        <CopyPath path="/work/x" shown="/work/x" />
      </div>,
    )
    fireEvent.contextMenu(button())
    expect(screen.getByRole("menu").parentElement?.parentElement === document.body).toBe(true)
  })

  it("gives the focus back to the button on Tab, and lets Tab go on from there", () => {
    draw()
    fireEvent.contextMenu(button())
    const tab = fireEvent.keyDown(screen.getByRole("menu"), { key: "Tab" })
    expect(screen.queryByRole("menu")).toBeNull()
    expect(document.activeElement === button()).toBe(true)
    expect(tab).toBe(true)
  })

  it("keeps the menu open on a press inside it", () => {
    draw()
    fireEvent.contextMenu(button())
    fireEvent.pointerDown(screen.getAllByRole("menuitem")[0] as HTMLElement)
    expect(screen.getByRole("menu")).toBeDefined()
  })

  it("runs the action it is given on a click instead of copying, and still offers the copies on a right-click", async () => {
    const written = installClipboard()
    let pressed = 0
    draw({ onPress: () => pressed++, label: "Open session directory" }, "/work/my deploy")
    const open = screen.getByRole("button", { name: "Open session directory" })
    await act(async () => void fireEvent.click(open))
    expect([pressed, written]).toEqual([1, []])
    expect(open.getAttribute("title")).toBe(
      "Open session directory. Right-click to copy it. As written: /work/my deploy",
    )
    fireEvent.contextMenu(open)
    await press("Copy path quoted for a shell")
    expect([pressed, written]).toEqual([1, ["'/work/my deploy'"]])
  })

  it("says in its tooltip what a click copies and the path as written, which the caller marks", () => {
    draw({ shown: "/work/a[U+0009]b" }, "/work/ab")
    expect(button().getAttribute("title")).toBe("Copy for a shell. As written: /work/a[U+0009]b")
  })

  it("says the caller's tooltip in its place, but still why a path can't be written for a shell", () => {
    draw({ tooltip: "Copy folder path: /work/x" }, "/work/x")
    expect(button().getAttribute("title")).toBe("Copy folder path: /work/x")
    cleanup()
    draw({ tooltip: "Copy folder path: /work/x", shown: "/work/a[U+202E]b" }, `/work/a${OVERRIDE}b`)
    expect(button().getAttribute("title")).toBe(
      "Can't copy for a shell, as it holds U+202E, an invisible character. As written: /work/a[U+202E]b",
    )
  })

  it("says why the clipboard took nothing, and stops saying it after six seconds", async () => {
    installClipboard(() => Promise.reject(new Error("Document is not focused.")))
    jest.useFakeTimers()
    try {
      draw()
      await act(async () => void fireEvent.click(button()))
      expect(screen.getByRole("status").textContent).toBe("Not copied: Document is not focused.")
      act(() => void jest.advanceTimersByTime(5999))
      expect(screen.queryByRole("status")).not.toBeNull()
      act(() => void jest.advanceTimersByTime(1))
      expect(screen.queryByRole("status")).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  it("shows the check mark for two seconds after a copy", async () => {
    installClipboard()
    jest.useFakeTimers()
    try {
      draw()
      await act(async () => void fireEvent.click(button()))
      expect(button().querySelector("[data-copied]")).not.toBeNull()
      act(() => void jest.advanceTimersByTime(2000))
      expect(button().querySelector("[data-copied]")).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })
})

function OverMenu() {
  const [shown, setShown] = useState(false)
  return (
    <div onKeyDown={({ key }) => key === "F2" && setShown(true)}>
      <CopyPath path="/work/runbook.mdx" shown="/work/runbook.mdx" />
      <AppModal open={shown} onClose={() => setShown(false)} aria-describedby={undefined}>
        <DialogTitle>Over</DialogTitle>
      </AppModal>
    </div>
  )
}

describe("a dialog opened from the menu of both copies", () => {
  it("gives the focus back to the menu's button, though the menu has gone", async () => {
    render(<OverMenu />)
    const user = userEvent.setup()
    const opener = button()
    fireEvent.contextMenu(opener)
    await user.keyboard("{F2}")
    act(() => void fireEvent.pointerDown(screen.getByRole("dialog")))
    expect(screen.queryByRole("menu")).toBeNull()
    await user.keyboard("{Escape}")
    await act(
      () =>
        new Promise((settled) => {
          setTimeout(settled, 20)
        }),
    )
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
})

describe("why a path isn't copied for a shell", () => {
  it.each([
    [undefined, "it can't. Right-click and choose Copy path."],
    ["Look elsewhere.", "it can't. Look elsewhere."],
  ])("goes on with what to do: %p", (toDo, said) => {
    const why: string[] = []
    copyShellForm(
      { _tag: "Unsafe", reason: "it can't" },
      () => {},
      (reason) => why.push(reason),
      toDo,
    )
    expect(why).toEqual([said])
  })
})

describe("the menu of both copies", () => {
  const menu = (onClose: () => void) => (
    <PathMenu
      place={{ top: 700, left: 900 }}
      openers={() => []}
      onAsWritten={() => {}}
      onForShell={() => {}}
      onClose={onClose}
    />
  )

  it("moves back by as much as it sticks out of the window", () => {
    const measure = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = () =>
      ({ right: window.innerWidth + 100, bottom: window.innerHeight + 30 }) as DOMRect
    try {
      render(menu(() => {}))
    } finally {
      HTMLElement.prototype.getBoundingClientRect = measure
    }
    const { style } = screen.getByRole("menu")
    expect([style.left, style.top]).toEqual(["796px", "666px"])
  })

  it("leaves the focus on the row it reached when its caller draws it again", () => {
    const shown = render(menu(() => {}))
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" })
    shown.rerender(menu(() => {}))
    expect(document.activeElement?.textContent).toBe("Copy path quoted for a shell")
  })
})
