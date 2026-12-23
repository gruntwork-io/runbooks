/** Radix's non-modal dialog returns focus only to a DialogTrigger, and these open from state. */
import * as React from "react"

import { Dialog, DialogContent, DialogPortal } from "./dialog.tsx"
import { ignoreHeldKey } from "./held-key.ts"

const DIALOG = '[role="dialog"], [role="alertdialog"]'

const inDialog = (element: Element | null): boolean => element?.closest(DIALOG) != null

const inClosedDialog = (element: Element): boolean =>
  element.closest(DIALOG)?.getAttribute("data-state") === "closed"

const onThePage = (element: Element | null): boolean =>
  element !== null && element !== document.body && element.isConnected

// Where each dialog's focus goes back to, best first: a dialog under it may have closed.
const openedFrom = new WeakMap<Element, ReadonlyArray<Element>>()

let owed: ReadonlyArray<Element> | null = null

// While a closed dialog still owes the focus to its opener, one in a dialog or nowhere is left over.
function openerNow(): ReadonlyArray<Element> {
  const focused = document.activeElement
  const left = owed !== null && (!onThePage(focused) || inDialog(focused)) ? owed : null
  owed = null
  if (left !== null) return left
  if (focused === null) return []
  const under = focused.closest(DIALOG)
  return [focused, ...((under && openedFrom.get(under)) ?? [])]
}

function AppModal({
  open = true,
  onClose,
  backdrop,
  onFocusBack,
  onClosed,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogContent>,
  "aria-modal" | "onCloseAutoFocus" | "onFocus" | "onFocusOutside" | "onInteractOutside"
> & {
  readonly open?: boolean
  readonly onClose: () => void
  readonly backdrop?: string
  readonly onFocusBack?: (opener: HTMLElement | null) => void
  /** Called once the dialog is gone and the focus is back where it goes. */
  readonly onClosed?: () => void
}) {
  const opener = React.useRef<ReadonlyArray<Element>>([])
  const drawnOpen = React.useRef(open)
  const focusLeft = React.useRef(false)
  // A layout effect: Radix's focus scope moves focus in a render later, from its portal.
  React.useLayoutEffect(() => {
    drawnOpen.current = open
    if (!open) return
    opener.current = openerNow()
    focusLeft.current = false
    ignoreHeldKey()
    return () => {
      owed = opener.current
    }
  }, [open])
  return (
    <Dialog
      modal={false}
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogPortal>
        <div aria-hidden data-testid={backdrop} className="fixed inset-0 z-50 bg-black/50" />
      </DialogPortal>
      <DialogContent
        aria-modal="true"
        {...props}
        onFocus={(event) => openedFrom.set(event.currentTarget, opener.current)}
        // Radix tells of focus leaving as it closes, too, while it fades out.
        onFocusOutside={() => {
          if (drawnOpen.current) focusLeft.current = true
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (onClosed !== undefined) queueMicrotask(onClosed)
          if (owed === opener.current) owed = null
          const focused = document.activeElement
          if (inDialog(focused) || (onThePage(focused) && !focusLeft.current)) return
          ignoreHeldKey()
          const there = opener.current.find((each) => onThePage(each) && !inClosedDialog(each))
          const from = there ?? opener.current[0]
          const back = from instanceof HTMLElement ? from : null
          if (onFocusBack !== undefined) onFocusBack(back)
          else back?.focus({ preventScroll: true })
        }}
      >
        {children}
      </DialogContent>
    </Dialog>
  )
}

export { AppModal }
