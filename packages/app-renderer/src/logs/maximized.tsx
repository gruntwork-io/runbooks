/**
 * A log over the page, as today's maximized log view
 * (web/src/components/mdx/_shared/components/ViewLogs.tsx): its bar, with
 * the log's tools and Minimize logs, its search and its body, in the
 * window's kind of dialog (`@runbooks/ui/app-modal`), with its backdrop,
 * until Minimize logs, Escape, a click outside it or focus leaving it.
 * Escape closes an open search first.
 */
import { Minimize2, SquareTerminal } from "lucide-react"
import type { ReactNode, RefObject } from "react"
import { AppModal } from "@runbooks/ui/app-modal"
import { DialogTitle } from "@runbooks/ui/dialog"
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
  /** The block's id as the author wrote it, which its title names. */
  readonly block: string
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
    <AppModal
      ref={dialogRef}
      onClose={onClose}
      onFocusBack={onFocusBack}
      backdrop="maximized-log-backdrop"
      // The title names it; it has nothing to describe it.
      aria-describedby={undefined}
      showCloseButton={false}
      onOpenAutoFocus={(event) => {
        // Its log or its search, not its first button.
        event.preventDefault()
        onOpen()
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
        <div className="flex min-w-0 items-center gap-2">
          <SquareTerminal className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <DialogTitle className="m-0 truncate text-sm leading-normal font-medium">
            {`Logs \u2013 ${block}`}
          </DialogTitle>
        </div>
        <div className="flex items-center gap-1">
          {tools}
          <IconButton label="Minimize logs" Icon={Minimize2} onClick={onClose} />
        </div>
      </div>
      {search}
      {notes}
      {children}
    </AppModal>
  )
}
