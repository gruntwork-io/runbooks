import { Minimize2, SquareTerminal } from "lucide-react"
import type { ReactNode, RefObject } from "react"
import type { BlockStatus } from "@runbooks/core/protocol"
import { AppModal } from "@runbooks/ui/app-modal"
import { DialogTitle } from "@runbooks/ui/dialog"
import { FIND_IGNORE } from "../find/matches.ts"
import { IconButton } from "./searchBar.tsx"

const CHIP_TONES = {
  running: "bg-info-muted text-info",
  done: "bg-success-muted text-success-muted-foreground",
  warning: "bg-warning-muted text-warning-foreground",
  failed: "bg-destructive-muted text-destructive",
} as const

function runStatusOf(
  status: BlockStatus | undefined,
): { readonly label: string; readonly tone: keyof typeof CHIP_TONES } | undefined {
  switch (status?._tag) {
    case "Running":
      return { label: "Running", tone: "running" }
    case "Done":
      return status.outcome === "success"
        ? { label: "Done", tone: "done" }
        : {
            label:
              status.exitCode === undefined
                ? "Done, with warnings"
                : `Done, with warnings: exit code ${status.exitCode}`,
            tone: "warning",
          }
    case "Failed":
      switch (status.error._tag) {
        case "TaskFailed":
          return {
            label:
              status.error.exitCode === undefined
                ? "Failed"
                : `Failed: exit code ${status.error.exitCode}`,
            tone: "failed",
          }
        case "TaskCancelled":
          return { label: "Cancelled", tone: "warning" }
        case "TaskTimedOut":
          return { label: "Timed out", tone: "failed" }
        case "PropError":
        case "TaskBlocked":
        case "PathOutsideRoot":
        case "CredentialError":
          return { label: "Failed", tone: "failed" }
        default: {
          const unhandled: never = status.error
          throw new Error(`The maximized log has no words for ${JSON.stringify(unhandled)}.`)
        }
      }
    case undefined:
    case "Idle":
    case "Blocked":
    case "NeedsInput":
    case "Misconfigured":
      return undefined
    default: {
      const unhandled: never = status
      throw new Error(`The maximized log has no words for ${JSON.stringify(unhandled)}.`)
    }
  }
}

export function Maximized({
  dialogRef,
  block,
  status,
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
  readonly status: BlockStatus | undefined
  readonly onOpen: () => void
  readonly onClose: () => void
  readonly onFocusBack: () => void
  readonly onEscape: () => boolean
  readonly tools: ReactNode
  readonly search: ReactNode
  readonly notes: ReactNode
  readonly children: ReactNode
}) {
  const ran = runStatusOf(status)
  return (
    <AppModal
      ref={dialogRef}
      onClose={onClose}
      onFocusBack={onFocusBack}
      backdrop="maximized-log-backdrop"
      aria-describedby={undefined}
      showCloseButton={false}
      ownLayout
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
          {ran === undefined ? null : (
            <span
              role="status"
              className={`shrink-0 rounded-sm px-1.5 py-0.5 text-xs font-medium ${CHIP_TONES[ran.tone]}`}
            >
              {ran.label}
            </span>
          )}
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
