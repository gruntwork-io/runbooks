import { Minimize2, SquareTerminal } from "lucide-react"
import type { ReactNode, RefObject } from "react"
import { AppModal } from "@runbooks/ui/app-modal"
import { DialogTitle } from "@runbooks/ui/dialog"
import { FIND_IGNORE } from "../find/matches.ts"
import { IconButton } from "./searchBar.tsx"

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
  readonly block: string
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
      aria-describedby={undefined}
      showCloseButton={false}
      onOpenAutoFocus={(event) => {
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
