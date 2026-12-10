/** Radix's non-modal dialog returns focus only to a DialogTrigger, and these open from state. */
import * as React from "react"

import { Dialog, DialogContent, DialogPortal } from "./dialog.tsx"

const inDialog = (element: Element | null): boolean =>
  element?.closest('[role="dialog"], [role="alertdialog"]') != null

const onThePage = (element: Element | null): boolean =>
  element !== null && element !== document.body && element.isConnected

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
  readonly onFocusBack?: () => void
}) {
  const opener = React.useRef<Element | null>(null)
  const drawnOpen = React.useRef(open)
  const focusLeft = React.useRef(false)
  // A layout effect: Radix's focus scope moves focus in a render later, from its portal.
  React.useLayoutEffect(() => {
    drawnOpen.current = open
    if (open) {
      opener.current = document.activeElement
      focusLeft.current = false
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
          const focused = document.activeElement
          if (inDialog(focused) || (onThePage(focused) && !focusLeft.current)) return
          if (onFocusBack !== undefined) onFocusBack()
          else if (opener.current instanceof HTMLElement)
            opener.current.focus({ preventScroll: true })
        }}
      >
        {children}
      </DialogContent>
    </Dialog>
  )
}

export { AppModal }
