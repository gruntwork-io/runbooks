import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./test-utils/test-dom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { Dialog, DialogContent, DialogTitle } = await import("./dialog.tsx")
afterEach(cleanup)

const reports = new Map<Element, () => void>()
Reflect.set(
  globalThis,
  "ResizeObserver",
  class {
    readonly report: () => void
    constructor(report: () => void) {
      this.report = report
    }
    observe(target: Element) {
      reports.set(target, this.report)
    }
    disconnect() {}
  },
)

function openWithTheFocusedButtonInView() {
  render(
    <Dialog open modal={false}>
      <DialogContent
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <DialogTitle>Access</DialogTitle>
        <button type="button">Copy</button>
      </DialogContent>
    </Dialog>,
  )
  const button = screen.getByRole("button", { name: "Copy" })
  const box = button.parentElement
  if (box === null) throw new Error("the button has no dialog body")
  const size = { width: 655, height: 506 }
  // A narrower box wraps the text above the button, which pushes it down.
  const top = () => (size.width < 600 ? 540 : 480) - box.scrollTop
  Object.defineProperties(box, {
    clientWidth: { get: () => size.width },
    clientHeight: { get: () => size.height },
  })
  box.getBoundingClientRect = () => new DOMRect(0, 0, size.width, size.height)
  button.getBoundingClientRect = () => new DOMRect(0, top(), 80, 20)
  button.scrollIntoView = () => {
    box.scrollTop += Math.max(0, top() + 20 - size.height) + Math.min(0, top())
  }
  const reported = () => act(() => reports.get(box)?.())
  reported()
  act(() => button.focus())
  return {
    resize: (to: Partial<typeof size>) => void Object.assign(size, to),
    reported,
    scrollTo: (place: number) => {
      box.scrollTop = place
      fireEvent.scroll(box)
    },
    place: () => box.scrollTop,
    buttonInView: () => top() >= 0 && top() + 20 <= size.height,
  }
}

describe("a dialog that gets smaller", () => {
  it("brings the focused button back where the width shrinks before the height", () => {
    const dialog = openWithTheFocusedButtonInView()
    dialog.resize({ width: 503 })
    dialog.reported()
    dialog.resize({ height: 400 })
    dialog.reported()
    expect(dialog.buttonInView()).toBe(true)
  })

  it("leaves a person who scrolled away from the focused button where they are", () => {
    const dialog = openWithTheFocusedButtonInView()
    dialog.scrollTo(900)
    dialog.resize({ width: 503 })
    dialog.reported()
    dialog.resize({ height: 400 })
    dialog.reported()
    expect(dialog.place()).toBe(900)
  })

  it("doesn't take a scroll that comes with the new size for the person's", () => {
    const dialog = openWithTheFocusedButtonInView()
    dialog.resize({ width: 503 })
    dialog.scrollTo(0)
    dialog.reported()
    expect(dialog.buttonInView()).toBe(true)
  })
})
