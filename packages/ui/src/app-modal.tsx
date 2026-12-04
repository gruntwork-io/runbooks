/**
 * A dialog over the whole window, the window's one kind: AI Agent Access,
 * Open from URL, Custom CA Certificate, a maximized log, the command
 * palette (command.tsx's CommandDialog), and the Sessions dialog and its
 * ask to stop a running script.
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
 * `onFocusBack` says, unless focus went into another dialog, or a control
 * in it closed it and then put focus on the page, as the palette's Find in
 * page… puts it in the find bar. Focus that left for the page while it was
 * open, as Shift+Tab from the dialog itself sends it, comes back: the
 * backdrop hid that page. Radix's non-modal dialog gives it back only to a
 * DialogTrigger, and these open from state.
 */
import * as React from "react"

import { Dialog, DialogContent, DialogPortal } from "./dialog.tsx"

/** Whether `element` is in a dialog: not the one that closed, which is off the page. */
const inDialog = (element: Element | null): boolean =>
  element?.closest('[role="dialog"], [role="alertdialog"]') != null

/** Whether focus is on `element` on the page: not on its body, nor on what left with the dialog. */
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
  // Whether it is open as last drawn, and whether focus left it then.
  const drawnOpen = React.useRef(open)
  const focusLeft = React.useRef(false)
  // As it opens, before Radix's focus scope, a render later in its portal,
  // moves focus in.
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
          // Without scrolling to it, as Radix's own return: a scroll the
          // dialog asked for, as the palette's Jump to section, stands.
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
