import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./test-dom.ts"

// The window's kind of dialog, in a jsdom page (test-dom.ts), opened from
// state as the window opens each: a button gives focus to its opener, then
// the dialog opens.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { useRef, useState } = await import("react")
const { flushSync } = await import("react-dom")
const { AppModal } = await import("./app-modal.tsx")
const { DialogTitle } = await import("./dialog.tsx")
afterEach(cleanup)

const BACKDROP = "modal-backdrop"

function Page({ onFocusBack }: { readonly onFocusBack?: () => void }) {
  const [open, setOpen] = useState(false)
  const elsewhere = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <button type="button" ref={elsewhere}>
        Elsewhere
      </button>
      <AppModal
        open={open}
        onClose={() => setOpen(false)}
        backdrop={BACKDROP}
        aria-describedby={undefined}
        showCloseButton={false}
        {...(onFocusBack === undefined ? {} : { onFocusBack })}
      >
        <DialogTitle>Settings</DialogTitle>
        <button type="button">First</button>
        {/* As the palette's Find in page… does: it closes the dialog, then the find bar takes focus. */}
        <button
          type="button"
          onClick={() => {
            flushSync(() => setOpen(false))
            elsewhere.current?.focus()
          }}
        >
          Go elsewhere
        </button>
        <button type="button">Last</button>
      </AppModal>
    </>
  )
}

const button = (name: string) => screen.getByRole("button", { name })
const dialog = () => screen.queryByRole("dialog", { name: "Settings" })
/** Past Radix's focus on close, a timer after the dialog goes. */
const settle = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      }),
  )

/** Opens the dialog from its button, which has focus, and gives the user. */
async function opened(page = <Page />) {
  render(page)
  const user = userEvent.setup()
  await user.click(button("Open"))
  expect(dialog()).not.toBeNull()
  return user
}

describe("the window's dialog", () => {
  it("says it is modal, adds no <style>, and draws its backdrop in the portal, over the window", async () => {
    const styles = document.querySelectorAll("style").length
    render(<Page />)
    expect(screen.queryByTestId(BACKDROP)).toBeNull()
    await userEvent.setup().click(button("Open"))
    expect(dialog()?.getAttribute("aria-modal")).toBe("true")
    // A child of the page's body, as the dialog's content is, so no box
    // the opener sits in clips it.
    const backdrop = screen.getByTestId(BACKDROP)
    expect(backdrop.parentElement).toBe(document.body)
    expect(dialog()?.parentElement).toBe(document.body)
    expect(backdrop.compareDocumentPosition(dialog()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(backdrop.className).toContain("fixed inset-0")
    expect(document.querySelectorAll("style").length).toBe(styles)
  })

  it("closes on Escape, and gives focus back to what had it as it opened", async () => {
    const user = await opened()
    expect(dialog()?.contains(document.activeElement)).toBe(true)
    await user.keyboard("{Escape}")
    expect(dialog()).toBeNull()
    expect(screen.queryByTestId(BACKDROP)).toBeNull()
    await settle()
    expect(document.activeElement).toBe(button("Open"))
  })

  it("closes on a click on its backdrop, not in it, with focus back on its opener", async () => {
    const user = await opened()
    await user.click(button("First"))
    expect(dialog()).not.toBeNull()
    await user.click(screen.getByTestId(BACKDROP))
    expect(dialog()).toBeNull()
    await settle()
    expect(document.activeElement).toBe(button("Open"))
  })

  it("takes Tab from its last control to its first, and Shift+Tab back", async () => {
    const user = await opened()
    act(() => button("Last").focus())
    await user.tab()
    expect(document.activeElement).toBe(button("First"))
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(button("Last"))
  })

  it("closes when focus leaves it for the page, and gives it back to its opener", async () => {
    await opened()
    act(() => button("Elsewhere").focus())
    expect(dialog()).toBeNull()
    await settle()
    expect(document.activeElement).toBe(button("Open"))
  })

  it("leaves focus where a control in it put it once it had closed it", async () => {
    const user = await opened()
    await user.click(button("Go elsewhere"))
    expect(dialog()).toBeNull()
    await settle()
    expect(document.activeElement).toBe(button("Elsewhere"))
  })

  it("closes when another dialog takes focus, and leaves focus there", async () => {
    await opened()
    const other = document.body.appendChild(document.createElement("div"))
    other.setAttribute("role", "alertdialog")
    const input = other.appendChild(document.createElement("input"))
    try {
      act(() => input.focus())
      expect(dialog()).toBeNull()
      await settle()
      expect(document.activeElement).toBe(input)
    } finally {
      other.remove()
    }
  })

  it("gives focus back as onFocusBack says, in place of its opener", async () => {
    let backs = 0
    const user = await opened(<Page onFocusBack={() => backs++} />)
    await user.keyboard("{Escape}")
    await settle()
    expect(backs).toBe(1)
    expect(document.activeElement).not.toBe(button("Open"))
  })
})
