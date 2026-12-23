/** Radix's non-modal dialog returns focus only to a DialogTrigger, and these open from state. */
import * as React from "react"

import { Dialog, DialogContent, DialogPortal } from "./dialog.tsx"
import { ignoreHeldKey } from "./held-key.ts"

const inDialog = (element: Element | null): boolean =>
  element?.closest('[role="dialog"], [role="alertdialog"]') != null

const onThePage = (element: Element | null): boolean =>
  element !== null && element !== document.body && element.isConnected

let owed: Element | null = null

// While a closed dialog still owes the focus to its opener, one in a dialog or nowhere is left over.
function openerNow(): Element | null {
  const focused = document.activeElement
  const left = owed !== null && (!onThePage(focused) || inDialog(focused))
  const opener = left ? owed : focused
  owed = null
  return opener
}

function AppModal({
  open = true,
  onClose,
  backdrop,
  onFocusBack,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogContent>,
  "aria-modal" | "onCloseAutoFocus" | "onFocusOutside" | "onInteractOutside"
> & {
  readonly open?: boolean
  readonly onClose: () => void
  readonly backdrop?: string
  readonly onFocusBack?: (opener: HTMLElement | null) => void
}) {
  const opener = React.useRef<Element | null>(null)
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
        // Radix tells of focus leaving as it closes, too, while it fades out.
        onFocusOutside={() => {
          if (drawnOpen.current) focusLeft.current = true
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (owed === opener.current) owed = null
          const focused = document.activeElement
          if (inDialog(focused) || (onThePage(focused) && !focusLeft.current)) return
          ignoreHeldKey()
          const back = opener.current instanceof HTMLElement ? opener.current : null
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
