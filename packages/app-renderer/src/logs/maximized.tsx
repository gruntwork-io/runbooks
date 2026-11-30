/**
 * A log over the page, as today's maximized log view
 * (web/src/components/mdx/_shared/components/ViewLogs.tsx): its bar, with
 * the log's tools and Minimize logs, its search and its body, in a dialog
 * until Minimize logs, Escape or a click outside it. Escape closes an open
 * search first.
 *
 * Its own overlay, not Radix's Dialog: Radix injects a <style> element,
 * which the page's Content-Security-Policy refuses.
 */
import { Minimize2 } from "lucide-react"
import { type ReactNode, type RefObject, useEffectEvent, useLayoutEffect } from "react"
import type { BlockView } from "@runbooks/core/protocol"
import { FIND_IGNORE } from "../find/matches.ts"
import { IconButton } from "./searchBar.tsx"

/**
 * The log over the page. `onEscape` closes an open search and gives true
 * when it did; else Escape closes the log, as Minimize logs and a click
 * outside it do.
 */
export function Maximized({
  dialogRef,
  block,
  onOpen,
  onClose,
  onEscape,
  tools,
  search,
  notes,
  children,
}: {
  readonly dialogRef: RefObject<HTMLDivElement | null>
  readonly block: BlockView["block"]
  /** Once it is on the page, to focus what it shows first. */
  readonly onOpen: () => void
  readonly onClose: () => void
  readonly onEscape: () => boolean
  readonly tools: ReactNode
  readonly search: ReactNode
  readonly notes: ReactNode
  readonly children: ReactNode
}) {
  const opened = useEffectEvent(onOpen)
  useLayoutEffect(() => {
    opened()
  }, [])
  const title = `log-title-${block}`
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return
          event.preventDefault()
          if (!onEscape()) onClose()
        }}
        className="flex h-[90vh] w-[95vw] flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground shadow-lg"
      >
        <div
          className="flex items-center justify-between gap-2 border-b border-border px-4 py-2"
          {...FIND_IGNORE}
        >
          <h2 id={title} className="m-0 truncate text-sm font-medium">
            {`Logs: ${block}`}
          </h2>
          <div className="flex items-center gap-1">
            {tools}
            <IconButton label="Minimize logs" Icon={Minimize2} onClick={onClose} />
          </div>
        </div>
        {search}
        {notes}
        {children}
      </div>
    </div>
  )
}
