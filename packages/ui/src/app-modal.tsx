/**
 * A dialog over the whole window, the window's one kind: AI Agent Access,
 * a maximized log, and the sessions' dialogs.
 *
 * It is modal to the person and says so to assistive technology
 * (`aria-modal`), but it is not modal to Radix: Radix's modal dialog locks
 * the page's scroll with a `<style>` element, which the window's
 * Content-Security-Policy refuses (its style-src allows the bundle's
 * stylesheet and Electron's webview style alone). So it draws a
 * backdrop of its own, in Radix's portal with it, which dims and covers
 * the window. Radix closes it on Escape anywhere in the window, on a click
 * outside it, the backdrop's included, and when focus leaves it
 * (`onClose`). A dialog that asks something over it is drawn inside it, in
 * the React tree, so Radix counts a press in that dialog as inside this
 * one (sessions/sessionsDialog.tsx). No caller decides on an outside
 * click (`onInteractOutside`): Radix judges a press when `document` hears
 * its click, after Chromium has committed the click's own React update,
 * so a handler that reads state reads the state after the click. Its
 * focus scope takes Tab from its last control to its first and Shift+Tab
 * from its first to its last.
 *
 * Closed, it gives focus back to what had it as it opened, or as
 * `onFocusBack` says, unless focus went into another dialog: Radix's
 * non-modal dialog gives it back only to a DialogTrigger, and these open
 * from state.
 */
import * as React from "react"

import { Dialog, DialogContent, DialogPortal } from "./dialog.tsx"

/** Whether `element` is in a dialog: not the one that closed, which is off the page. */
const inDialog = (element: Element | null): boolean =>
  element?.closest('[role="dialog"], [role="alertdialog"]') != null

function AppModal({
  open = true,
  onClose,
  backdrop,
  onFocusBack,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogContent>,
  "aria-modal" | "onCloseAutoFocus" | "onInteractOutside"
> & {
  /** Whether it is open; else it is open while it is on the page. */
  readonly open?: boolean
  /** Escape, a click outside it or focus leaving it closes it. */
  readonly onClose: () => void
  /** Its backdrop's test id. */
  readonly backdrop?: string
  /** Gives focus back, in place of focusing what had it as it opened. */
  readonly onFocusBack?: () => void
}) {
  const opener = React.useRef<Element | null>(null)
  // As it opens, before Radix's focus scope, a render later in its portal,
  // moves focus in.
  React.useLayoutEffect(() => {
    if (open) opener.current = document.activeElement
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
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (inDialog(document.activeElement)) return
          if (onFocusBack !== undefined) onFocusBack()
          else if (opener.current instanceof HTMLElement) opener.current.focus()
        }}
      >
        {children}
      </DialogContent>
    </Dialog>
  )
}

export { AppModal }
