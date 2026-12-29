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

  it("counts behind a list that a choice leaves open", async () => {
    await draw(<Page>{() => <List stays />}</Page>)
    click(screen.getByText("Choose"), 1)
    click(run(), 2)
    expect(screen.getByText("Ran 1")).toBeDefined()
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
