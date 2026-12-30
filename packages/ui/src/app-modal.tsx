/** Radix's non-modal dialog returns focus only to a DialogTrigger, and these open from state. */
import * as React from "react"

import { Dialog, DialogContent, DialogPortal } from "./dialog.tsx"
import { ignoreHeldKey } from "./held-key.ts"
import {
  DIALOG,
  keepsFocus,
  onThePage,
  openerLeft,
  openersOf,
  OVER_OTHERS,
  overOthers,
  setOpeners,
} from "./openers.ts"
import { ignoreRepeatedClicks, wasHeldBack } from "./repeated-clicks.ts"

const inDialog = (element: Element | null): boolean => element?.closest(DIALOG) != null

let owed: ReadonlyArray<Element> | null = null

// While a closed dialog still owes the focus to its opener, one in a dialog or nowhere is left over.
function openerNow(): ReadonlyArray<Element> {
  const focused = document.activeElement
  const left = owed !== null && (!onThePage(focused) || inDialog(focused)) ? owed : null
  owed = null
  if (left !== null) return left
  return focused === null ? [] : openersOf(focused)
}

const isPlainLeftPress = (press: { readonly button: number; readonly ctrlKey: boolean }) =>
  press.button === 0 && !press.ctrlKey

function AppModal({
  open = true,
  onClose,
  backdrop,
  onFocusBack,
  onClosed,
  overOthers: onTop = false,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogContent>,
  | "aria-modal"
  | "onCloseAutoFocus"
  | "onFocus"
  | "onFocusOutside"
  | "onInteractOutside"
  | "onPointerDownOutside"
> & {
  readonly open?: boolean
  readonly onClose: () => void
  readonly backdrop?: string
  readonly onFocusBack?: (opener: HTMLElement | null) => void
  /** Called once the dialog is gone and the focus is back where it goes. */
  readonly onClosed?: () => void
  /** It opens over whatever is open, and only its own button, its × or Escape close it. */
  readonly overOthers?: boolean
}) {
  const opener = React.useRef<ReadonlyArray<Element>>([])
  const drawnOpen = React.useRef(open)
  const focusLeft = React.useRef(false)
  const focusedIn = React.useRef<HTMLElement>(null)
  // A layout effect: Radix's focus scope moves focus in a render later, from its portal.
  React.useLayoutEffect(() => {
    drawnOpen.current = open
    if (!open) return
    opener.current = openerNow()
    focusLeft.current = false
    ignoreHeldKey()
    ignoreRepeatedClicks()
    return () => {
      owed = opener.current
      ignoreRepeatedClicks()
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
        <div
          aria-hidden
          data-testid={backdrop}
          data-state={open ? "open" : "closed"}
          className="data-[state=closed]:animate-out data-[state=closed]:fade-out-0 fixed inset-0 z-50 bg-black/50 duration-200 data-[state=closed]:pointer-events-none"
          {...(onTop ? OVER_OTHERS : {})}
          onMouseDown={(event) => {
            if (onTop || !isPlainLeftPress(event)) event.preventDefault()
          }}
        />
      </DialogPortal>
      <DialogContent
        aria-modal="true"
        {...props}
        {...(onTop ? OVER_OTHERS : {})}
        onFocus={(event) => {
          focusedIn.current = event.target as HTMLElement
          const openers = opener.current
          setOpeners(event.currentTarget, () => openers)
        }}
        // Radix tells of focus leaving as it closes, too, while it fades out.
        onFocusOutside={(event) => {
          const taker = event.target as Element | null
          if (!onTop && !overOthers(taker)) {
            if (drawnOpen.current) focusLeft.current = true
            return
          }
          event.preventDefault()
          // A menu that closed as this opened gives the focus back to its button.
          if (onTop && drawnOpen.current && !inDialog(taker)) focusedIn.current?.focus()
        }}
        // Radix waits for the click of a press outside, and takes the next key's for one held back.
        onPointerDownOutside={(event) => {
          if (wasHeldBack() || !isPlainLeftPress(event.detail.originalEvent)) event.preventDefault()
        }}
        onInteractOutside={(event) => {
          const pressed = event.target as Element | null
          if (onTop || pressed?.isConnected === false || overOthers(pressed)) event.preventDefault()
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (onClosed !== undefined) queueMicrotask(onClosed)
          if (owed === opener.current) owed = null
          const focused = document.activeElement
          if (keepsFocus(focused) || (onThePage(focused) && !focusLeft.current)) return
          ignoreHeldKey()
          const back = openerLeft(opener.current)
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
