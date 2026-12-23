import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { useState } = await import("react")
const { AppModal } = await import("@runbooks/ui/app-modal")
const { DialogTitle } = await import("@runbooks/ui/dialog")
const { lendFocus } = await import("./lendFocus.ts")
afterEach(cleanup)

function Page() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <p>The match</p>
      <button type="button" onClick={() => setOpen(true)}>
        Elsewhere
      </button>
      <AppModal
        open={open}
        onClose={() => setOpen(false)}
        aria-describedby={undefined}
        showCloseButton={false}
      >
        <DialogTitle>Settings</DialogTitle>
        <button type="button">First</button>
      </AppModal>
      <button type="button" data-testid="opens" onClick={() => setOpen(true)} hidden />
    </>
  )
}

const settle = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      }),
  )

describe("an element the focus was lent to", () => {
  it("has it again once a dialog opened over it closes, and gives the loan back when the focus next leaves", async () => {
    render(<Page />)
    const user = userEvent.setup()
    const text = screen.getByText("The match")
    act(() => void lendFocus(text))
    // As a shortcut or the app's menu opens one: the focus goes from the text into the dialog.
    act(() => screen.getByTestId("opens").click())
    await settle()
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true)
    await user.keyboard("{Escape}")
    await settle()
    expect(document.activeElement).toBe(text)
    act(() => screen.getByRole("button", { name: "Elsewhere" }).focus())
    expect(text.hasAttribute("tabindex")).toBe(false)
  })

  it("gives the loan back when a dialog it went into sends the focus elsewhere", async () => {
    render(<Page />)
    const text = screen.getByText("The match")
    act(() => void lendFocus(text))
    act(() => screen.getByTestId("opens").click())
    await settle()
    expect(text.hasAttribute("tabindex")).toBe(true)
    act(() => screen.getByRole("button", { name: "Elsewhere" }).focus())
    await settle()
    expect(text.hasAttribute("tabindex")).toBe(false)
  })
})
