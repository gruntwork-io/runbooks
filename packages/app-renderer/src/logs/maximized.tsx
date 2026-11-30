/**
 * A log over the page, as today's maximized log view
 * (web/src/components/mdx/_shared/components/ViewLogs.tsx): its bar, with
 * the log's tools and Minimize logs, its search and its body, in a dialog
 * until Minimize logs, Escape, a click outside it or focus leaving it.
 * Escape closes an open search first.
 *
 * The window's one kind of dialog, as agent access's (agentAccess.tsx):
 * `@runbooks/ui/dialog`, not modal to Radix, whose modal dialog locks the
 * page's scroll with a <style> element, which the CSP refuses. A backdrop
 * of its own dims the page, and the dialog says it is modal (`aria-modal`).
 * Radix's focus scope takes Tab from the dialog's last control to its first
 * and Shift+Tab from its first to its last; Radix closes it on Escape
 * anywhere in the window, and when focus leaves it.
 */
import { Minimize2 } from "lucide-react"
import type { ReactNode, RefObject } from "react"
import type { BlockView } from "@runbooks/core/protocol"
import { Dialog, DialogContent, DialogTitle } from "@runbooks/ui/dialog"
import { FIND_IGNORE } from "../find/matches.ts"
import { IconButton } from "./searchBar.tsx"

/**
 * The log over the page. `onEscape` closes an open search and gives true
 * when it did; else Escape closes the log, as Minimize logs, a click
 * outside it and focus leaving it do (`onClose`). Once it has gone,
 * `onFocusBack` takes focus back to the log's view, unless focus went into
 * another dialog.
 */
export function Maximized({
  dialogRef,
  block,
  onOpen,
  onClose,
  onFocusBack,
  onEscape,
  tools,
  search,
  notes,
  children,
}: {
  readonly dialogRef: RefObject<HTMLDivElement | null>
  readonly block: BlockView["block"]
  /**
   * Once it is on the page, to focus what it shows first: Radix's portal
   * puts it there a render after this component's.
   */
  readonly onOpen: () => void
  readonly onClose: () => void
  readonly onFocusBack: () => void
  readonly onEscape: () => boolean
  readonly tools: ReactNode
  readonly search: ReactNode
  readonly notes: ReactNode
  readonly children: ReactNode
}) {
  return (
    <>
      <div
        aria-hidden
        data-testid="maximized-log-backdrop"
        className="fixed inset-0 z-50 bg-black/50"
      />
      <Dialog
        modal={false}
        open
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
      >
        <DialogContent
          ref={dialogRef}
          aria-modal="true"
          // The title names it; it has nothing to describe it.
          aria-describedby={undefined}
          showCloseButton={false}
          onOpenAutoFocus={(event) => {
            // Its log or its search, not its first button.
            event.preventDefault()
            onOpen()
          }}
          onCloseAutoFocus={(event) => {
            // A non-modal Radix dialog gives focus back only to its trigger,
            // and this one is opened by state.
            event.preventDefault()
            if (document.activeElement?.closest('[role="dialog"]') == null) onFocusBack()
          }}
          onEscapeKeyDown={(event) => {
            if (onEscape()) event.preventDefault()
          }}
          className="flex h-[90vh] w-[95vw] max-w-[95vw] flex-col gap-0 overflow-hidden border-border p-0 text-foreground sm:max-w-[95vw]"
        >
          <div
            className="flex items-center justify-between gap-2 border-b border-border px-4 py-2"
            {...FIND_IGNORE}
          >
            <DialogTitle className="m-0 truncate text-sm leading-normal font-medium">
              {`Logs: ${block}`}
            </DialogTitle>
            <div className="flex items-center gap-1">
              {tools}
              <IconButton label="Minimize logs" Icon={Minimize2} onClick={onClose} />
            </div>
          </div>
          {search}
          {notes}
          {children}
        </DialogContent>
      </Dialog>
    </>
  )
}
