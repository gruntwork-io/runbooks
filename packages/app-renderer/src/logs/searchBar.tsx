/**
 * A log's search strip, as today's LogSearchBar.tsx
 * (web/src/components/mdx/_shared/components/LogSearchBar.tsx), and the
 * icon buttons of the log's bars. The log view owns the search's state and
 * handles Escape.
 */
import { ChevronDown, ChevronUp, type LucideIcon, Search, X } from "lucide-react"
import type { RefObject } from "react"
import { Button } from "@runbooks/ui/button"
import { cn } from "@runbooks/ui/cn"
import { FIND_IGNORE } from "./logBody.tsx"
import type { Found } from "./logSearch.ts"

/** An icon button named by its text, which only a screen reader reads. */
export function IconButton({
  ref,
  label,
  title = label,
  Icon,
  pressed,
  disabled = false,
  keepFocus = false,
  onClick,
}: {
  readonly ref?: RefObject<HTMLButtonElement | null>
  readonly label: string
  readonly title?: string
  readonly Icon: LucideIcon
  readonly pressed?: boolean
  readonly disabled?: boolean
  /** Leaves focus where it is, as the search strip's buttons leave it in the input. */
  readonly keepFocus?: boolean
  readonly onClick: () => void
}) {
  return (
    <Button
      ref={ref}
      type="button"
      variant="ghost"
      size="icon"
      title={title}
      aria-pressed={pressed}
      disabled={disabled}
      onMouseDown={keepFocus ? (event) => event.preventDefault() : undefined}
      onClick={onClick}
      className={cn(
        "size-6 hover:text-foreground",
        pressed === true ? "bg-accent text-foreground" : "text-muted-foreground",
      )}
    >
      <Icon className="size-3.5" aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </Button>
  )
}

/**
 * The search strip, laid out like the find-in-page bar: the query, "3 of
 * 38", then previous, next and close.
 */
export function SearchBar({
  query,
  found,
  current,
  inputRef,
  onQuery,
  onStep,
  onClose,
}: {
  readonly query: string
  readonly found: Found
  readonly current: number
  readonly inputRef: RefObject<HTMLInputElement | null>
  readonly onQuery: (query: string) => void
  readonly onStep: (delta: 1 | -1) => void
  readonly onClose: () => void
}) {
  const count = found.matches.length
  const status = !query.trim()
    ? ""
    : count === 0
      ? "No results"
      : `${current + 1} of ${count}${found.capped ? "+" : ""}`
  return (
    <div
      role="search"
      aria-label="Search logs"
      {...FIND_IGNORE}
      className="flex flex-wrap items-center gap-1 rounded-sm bg-popover py-1 pr-1 pl-2.5 text-popover-foreground"
    >
      <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        aria-label="Find in logs"
        placeholder="Find in logs"
        value={query}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => onQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return
          event.preventDefault()
          onStep(event.shiftKey ? -1 : 1)
        }}
        className="h-6 max-w-88 min-w-24 flex-[1_1_10rem] rounded-sm bg-transparent px-1 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      />
      <span
        role="status"
        className="min-w-16 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums"
      >
        {status}
      </span>
      <span className="flex-1" />
      <IconButton
        label="Previous match"
        title="Previous match (Shift+Enter)"
        Icon={ChevronUp}
        disabled={count === 0}
        keepFocus
        onClick={() => onStep(-1)}
      />
      <IconButton
        label="Next match"
        title="Next match (Enter)"
        Icon={ChevronDown}
        disabled={count === 0}
        keepFocus
        onClick={() => onStep(1)}
      />
      <IconButton label="Close search" title="Close (Esc)" Icon={X} keepFocus onClick={onClose} />
    </div>
  )
}
