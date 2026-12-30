import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { type ReactNode, useState } from "react"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { AppModal } = await import("./app-modal.tsx")
const { PathMenu } = await import("./copy-path.tsx")
const { DialogTitle } = await import("./dialog.tsx")
const { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem } =
  await import("./dropdown-menu.tsx")
const { Popover, PopoverAnchor, PopoverContent } = await import("./popover.tsx")
const { ignoreRepeatedClicks, wasHeldBack } = await import("./repeated-clicks.ts")
afterEach(cleanup)

const click = (target: Element, detail: number) => {
  for (const send of [fireEvent.mouseDown, fireEvent.mouseUp, fireEvent.click])
    send(target, { detail })
  return detail === 2 ? fireEvent.doubleClick(target, { detail }) : undefined
}

function Page({ children }: { readonly children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(true)
  const [ran, setRan] = useState(0)
  return (
    <>
      <p>{`Ran ${ran}`}</p>
      <button type="button" onClick={() => setRan(ran + 1)}>
        Run
      </button>
      {open ? children(() => setOpen(false)) : null}
    </>
  )
}

function List({ stays = false }: { readonly stays?: boolean }) {
  const [open, setOpen] = useState(true)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor />
      <PopoverContent>
        <button type="button" onClick={() => setOpen(stays)}>
          Choose
        </button>
      </PopoverContent>
    </Popover>
  )
}

// Radix places what it opens a moment later.
const draw = (shown: ReactNode) => act(async () => void render(shown))

const run = () => screen.getByRole("button", { name: "Run", hidden: true })

describe("the second click of a double click", () => {
  for (const [name, children] of [
    [
      "dialog",
      (close: () => void) => (
        <AppModal onClose={close} aria-describedby={undefined} showCloseButton={false}>
          <DialogTitle>Sessions</DialogTitle>
          <button type="button" onClick={close}>
            Choose
          </button>
        </AppModal>
      ),
    ],
    ["list", () => <List />],
    [
      "menu",
      () => (
        <DropdownMenu defaultOpen modal={false}>
          <DropdownMenuContent>
            <DropdownMenuItem>Choose</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    ],
    [
      "path's menu",
      (close: () => void) => (
        <PathMenu
          place={{ top: 0, left: 0 }}
          openers={() => []}
          onAsWritten={close}
          onForShell={() => {}}
          onClose={() => {}}
        />
      ),
    ],
  ] as const)
    it(`presses nothing behind a ${name} that the first one closed, and a click of its own does`, async () => {
      await draw(<Page>{children}</Page>)
      click(screen.getByText(/^(Choose|Copy path)$/u), 1)
      expect(click(run(), 2)).toBe(false)
      click(run(), 3)
      expect(screen.getByText("Ran 0")).toBeDefined()
      expect(fireEvent.mouseDown(run(), { detail: 2 })).toBe(false)
      expect(fireEvent.mouseDown(run(), { detail: 3 })).toBe(false)
      expect(fireEvent.click(run(), { detail: 3 })).toBe(false)
      expect(fireEvent.mouseDown(run(), { detail: 1 })).toBe(true)
      click(run(), 1)
      expect(screen.getByText("Ran 1")).toBeDefined()
    })

  it("presses nothing in a dialog, or a path's menu, that the first one opened", async () => {
    const pressed: Array<string> = []
    const opened = [
      <AppModal key="dialog" onClose={() => {}} aria-describedby={undefined}>
        <DialogTitle>Stop it?</DialogTitle>
        <button type="button" onClick={() => pressed.push("Stop")}>
          Stop
        </button>
      </AppModal>,
      <PathMenu
        key="menu"
        place={{ top: 0, left: 0 }}
        openers={() => []}
        onAsWritten={() => pressed.push("Copy path")}
        onForShell={() => {}}
        onClose={() => {}}
      />,
    ]
    for (const [at, name] of ["Stop", "Copy path"].entries()) {
      await draw(<Page>{() => null}</Page>)
      click(run(), 1)
      cleanup()
      await draw(opened[at])
      expect(click(screen.getByText(name), 2)).toBe(false)
      expect(pressed).toHaveLength(at)
      click(screen.getByText(name), 1)
      expect(pressed).toHaveLength(at + 1)
      cleanup()
    }
  })

  it("presses nothing beside a list that a choice leaves open", async () => {
    await draw(<Page>{() => <List stays />}</Page>)
    click(screen.getByText("Choose"), 1)
    click(run(), 2)
    expect(screen.getByText("Ran 0")).toBeDefined()
  })

  it("counts on a row that leaves its menu open", async () => {
    const checked: Array<boolean> = []
    await draw(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuContent>
          <DropdownMenuCheckboxItem
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(next) => checked.push(next)}
          >
            Wrap lines
          </DropdownMenuCheckboxItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    )
    click(screen.getByText("Wrap lines"), 1)
    click(screen.getByText("Wrap lines"), 2)
    expect(checked).toHaveLength(2)
  })
})

const pressedOf = () => {
  const pressed: Array<string> = []
  const button = (name: string, then?: () => void) => (
    <button
      type="button"
      onClick={() => {
        pressed.push(name)
        then?.()
      }}
    >
      {name}
    </button>
  )
  return { pressed, button }
}

const named = (name: string) => screen.getByRole("button", { name })

describe("a press the browser counts with the one before it", () => {
  it("counts on the control the first was on, and on no other", async () => {
    const { pressed, button } = pressedOf()
    await draw(
      <>
        {button("Run")}
        {button("Push")}
      </>,
    )
    for (const detail of [1, 2, 3]) click(named("Run"), detail)
    expect(wasHeldBack()).toBe(false)
    click(named("Push"), 4)
    expect(wasHeldBack()).toBe(true)
    expect(pressed).toEqual(["Run", "Run", "Run"])
  })

  it("selects words from words, and passes neither way between words and a button", async () => {
    const { pressed, button } = pressedOf()
    await draw(
      <>
        <p>one</p>
        <p>two</p>
        {button("Run")}
      </>,
    )
    click(screen.getByText("one"), 1)
    expect(fireEvent.mouseDown(screen.getByText("two"), { detail: 2 })).toBe(true)
    expect(fireEvent.mouseDown(named("Run"), { detail: 2 })).toBe(false)
    click(named("Run"), 1)
    expect(fireEvent.mouseDown(screen.getByText("two"), { detail: 2 })).toBe(false)
    expect(pressed).toEqual(["Run"])
  })

  it("takes a click that no press of the mouse made", async () => {
    const { pressed, button } = pressedOf()
    await draw(
      <>
        {button("Run")}
        {button("Push")}
      </>,
    )
    click(named("Run"), 1)
    fireEvent.mouseDown(named("Push"), { detail: 2 })
    fireEvent.click(named("Push"))
    act(() => named("Push").click())
    expect(pressed).toEqual(["Run", "Push", "Push"])
  })

  it("counts a checkbox's label as the checkbox", async () => {
    const checked: Array<boolean> = []
    await draw(
      <label>
        <input type="checkbox" onChange={(event) => checked.push(event.target.checked)} />
        <span>Wrap</span>
      </label>,
    )
    click(screen.getByText("Wrap"), 1)
    click(screen.getByRole("checkbox"), 2)
    click(screen.getByText("Wrap"), 3)
    expect(checked).toEqual([true, false, true])
  })

  it("counts on a button that is drawn anew under the pointer with its name", async () => {
    function Stepper() {
      const [count, setCount] = useState(0)
      return (
        <>
          <output>{count}</output>
          <button key={count} type="button" aria-label="More" onClick={() => setCount(count + 1)} />
        </>
      )
    }
    await draw(<Stepper />)
    for (const detail of [1, 2, 3]) click(named("More"), detail)
    expect(screen.getByRole("status").textContent).toBe("3")
  })

  it("counts on a checkbox that is drawn anew with its label", async () => {
    const checked: Array<boolean> = []
    function Wrap() {
      const [on, setOn] = useState(false)
      return (
        <label key={String(on)}>
          <input
            type="checkbox"
            checked={on}
            onChange={(event) => {
              setOn(event.target.checked)
              checked.push(event.target.checked)
            }}
          />
          Wrap
        </label>
      )
    }
    await draw(<Wrap />)
    click(screen.getByRole("checkbox"), 1)
    click(screen.getByRole("checkbox"), 2)
    expect(checked).toEqual([true, false])
  })

  it("presses no button of another name that takes the first one's place", async () => {
    const { pressed, button } = pressedOf()
    function PullRequest() {
      const [made, setMade] = useState(false)
      return made ? (
        <div key="made">{button("Create another")}</div>
      ) : (
        button("Create", () => setMade(true))
      )
    }
    await draw(<PullRequest />)
    click(named("Create"), 1)
    click(named("Create another"), 2)
    expect(pressed).toEqual(["Create"])
  })

  it("counts on the same button whatever it is named by then", async () => {
    const pressed: Array<string> = []
    function Push() {
      const [name, setName] = useState("Push")
      return (
        <button
          type="button"
          onClick={() => {
            pressed.push(name)
            setName("Create another")
          }}
        >
          {name}
        </button>
      )
    }
    await draw(<Push />)
    click(named("Push"), 1)
    click(named("Create another"), 2)
    expect(pressed).toEqual(["Push", "Create another"])
  })

  it("counts twice on a stepper whose words change, and on a checkbox", async () => {
    function Controls() {
      const [count, setCount] = useState(0)
      const [on, setOn] = useState(false)
      return (
        <>
          <output>{`${count} ${on}`}</output>
          <button type="button" aria-label="More" onClick={() => setCount(count + 1)}>
            {count}
          </button>
          <label>
            <input type="checkbox" checked={on} onChange={() => setOn(!on)} />
            Wrap
          </label>
        </>
      )
    }
    await draw(<Controls />)
    for (const detail of [1, 2]) click(named("More"), detail)
    for (const detail of [1, 2]) click(screen.getByRole("checkbox"), detail)
    click(screen.getByRole("checkbox"), 1)
    expect(screen.getByRole("status").textContent).toBe("2 true")
  })

  it("counts on a list or a text box whose words change, as its label names it", async () => {
    await draw(
      <>
        <label htmlFor="region">Region</label>
        <select id="region">
          <option>none</option>
        </select>
        <label htmlFor="notes">Notes</label>
        <textarea id="notes" />
      </>,
    )
    for (const name of ["Region", "Notes"]) {
      const field = screen.getByLabelText(name)
      click(field, 1)
      field.textContent = "other"
      expect(fireEvent.mouseDown(field, { detail: 2 })).toBe(true)
    }
  })

  it("selects words that change between the two presses", async () => {
    await draw(<p>one</p>)
    const words = screen.getByText("one")
    click(words, 1)
    words.textContent = "two"
    expect(fireEvent.mouseDown(words, { detail: 2 })).toBe(true)
  })

  it("removes no second row when one moves up under the pointer", async () => {
    function Rows() {
      const [rows, setRows] = useState(["a", "b", "c"])
      return rows.map((row) => (
        <button
          key={row}
          type="button"
          onClick={() => setRows(rows.filter((each) => each !== row))}
        >
          Remove
        </button>
      ))
    }
    const top = () => screen.getAllByText("Remove")[0] as HTMLElement
    await draw(<Rows />)
    click(top(), 1)
    click(top(), 2)
    expect(screen.getAllByText("Remove")).toHaveLength(2)
  })

  it("presses nothing of the same name in another layer", async () => {
    const { pressed, button } = pressedOf()
    function Stop() {
      const [asked, setAsked] = useState(false)
      return asked ? null : button("Stop", () => setAsked(true))
    }
    await draw(<Stop />)
    click(named("Stop"), 1)
    await draw(button("Stop"))
    click(named("Stop"), 2)
    expect(pressed).toEqual(["Stop"])
  })

  it("presses nothing beneath a cover that the first press closed", async () => {
    const { pressed, button } = pressedOf()
    await draw(
      <>
        <p>words</p>
        {button("Run")}
      </>,
    )
    const cover = document.body.appendChild(document.createElement("div"))
    click(cover, 1)
    cover.remove()
    expect(fireEvent.mouseDown(screen.getByText("words"), { detail: 2 })).toBe(false)
    click(named("Run"), 3)
    expect(pressed).toEqual([])
  })

  it("isn't taken even by the same control once that one has asked so", async () => {
    const { pressed, button } = pressedOf()
    await draw(button("Next", ignoreRepeatedClicks))
    for (const detail of [1, 2, 3, 1]) click(named("Next"), detail)
    expect(pressed).toEqual(["Next", "Next"])
  })
})

describe("a press after the window lost the focus", () => {
  const drawn = async () => {
    const { pressed, button } = pressedOf()
    await draw(
      <>
        {button("Run")}
        {button("Push")}
        <webview title="Report" tabIndex={0} />
      </>,
    )
    click(named("Run"), 1)
    return pressed
  }

  it("counts as a first one, though the browser counts it with one the page never heard", async () => {
    const pressed = await drawn()
    fireEvent.blur(window)
    click(named("Push"), 2)
    click(named("Push"), 3)
    click(named("Run"), 4)
    expect(pressed).toEqual(["Run", "Push", "Push"])
  })

  it("isn't taken once a control has asked so", async () => {
    const pressed = await drawn()
    fireEvent.blur(window)
    ignoreRepeatedClicks()
    click(named("Push"), 2)
    expect(pressed).toEqual(["Run"])
  })

  it("isn't taken once an embedded page has the focus, until one of count 1", async () => {
    const pressed = await drawn()
    fireEvent.blur(window)
    screen.getByTitle("Report").focus()
    fireEvent.blur(window)
    click(named("Push"), 2)
    expect(pressed).toEqual(["Run"])
    click(named("Push"), 1)
    click(named("Push"), 2)
    expect(pressed).toEqual(["Run", "Push", "Push"])
  })
})
