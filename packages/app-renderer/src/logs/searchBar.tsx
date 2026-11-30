/**
 * A log's search strip, as today's LogSearchBar.tsx
 * (web/src/components/mdx/_shared/components/LogSearchBar.tsx), and the
 * icon buttons of the log's bars. The log view owns the search's state and
 * handles Escape.
 */
import {
  CaseSensitive,
  ChevronDown,
  ChevronUp,
  ListFilter,
  type LucideIcon,
  Regex,
  Search,
  X,
} from "lucide-react"
import type { RefObject } from "react"
import { Button } from "@runbooks/ui/button"
import { cn } from "@runbooks/ui/cn"
import { FIND_IGNORE } from "../find/matches.ts"
import type { Found } from "./logSearch.ts"

/** The search's toggles. */
export type SearchOption = "matchCase" | "regex" | "onlyMatching"

/** Alt+C, Alt+R and Alt+L flip the toggles, by key position: Alt types other letters on macOS. */
const OPTION_KEYS: Partial<Record<string, SearchOption>> = {
  KeyC: "matchCase",
  KeyR: "regex",
  KeyL: "onlyMatching",
}

const TOGGLES: ReadonlyArray<{
  readonly option: SearchOption
  readonly label: string
  readonly key: string
  readonly Icon: LucideIcon
}> = [
  { option: "matchCase", label: "Match case", key: "C", Icon: CaseSensitive },
  { option: "regex", label: "Use regular expression", key: "R", Icon: Regex },
  { option: "onlyMatching", label: "Show only matching lines", key: "L", Icon: ListFilter },
]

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
 * 38", the toggles, then previous, next and close.
 */
export function SearchBar({
  query,
  invalid,
  options,
  found,
  current,
  inputRef,
  onQuery,
  onToggle,
  onStep,
  onClose,
}: {
  readonly query: string
  /** The query is a regular expression that doesn't parse. */
  readonly invalid: boolean
  readonly options: Readonly<Record<SearchOption, boolean>>
  readonly found: Found
  readonly current: number
  readonly inputRef: RefObject<HTMLInputElement | null>
  readonly onQuery: (query: string) => void
  readonly onToggle: (option: SearchOption) => void
  readonly onStep: (delta: 1 | -1) => void
  readonly onClose: () => void
}) {
  const count = found.matches.length
  const status = invalid
    ? "Invalid regex"
    : !query.trim()
      ? ""
      : count === 0
        ? "No results"
        : `${current + 1} of ${count}${found.capped ? "+" : ""}`
  return (
    <div
      role="search"
      aria-label="Search logs"
      {...FIND_IGNORE}
      onKeyDown={(event) => {
        if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
        const option = OPTION_KEYS[event.code]
        if (option === undefined) return
        event.preventDefault()
        onToggle(option)
      }}
      className="flex flex-wrap items-center gap-1 rounded-sm bg-popover py-1 pr-1 pl-2.5 text-popover-foreground"
    >
      <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        aria-label="Find in logs"
        placeholder="Find in logs"
        aria-invalid={invalid || undefined}
        value={query}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => onQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return
          event.preventDefault()
          onStep(event.shiftKey ? -1 : 1)
        }}
        className={cn(
          "h-6 max-w-88 min-w-24 flex-[1_1_10rem] rounded-sm bg-transparent px-1 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
          invalid &&
            "text-destructive underline decoration-destructive decoration-wavy underline-offset-4",
        )}
      />
      <span
        role="status"
        className={cn(
          "min-w-16 text-right text-xs whitespace-nowrap tabular-nums",
          invalid ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {status}
      </span>
      <span className="flex-1" />
      {TOGGLES.map(({ option, label, key, Icon }) => (
        <IconButton
          key={option}
          label={label}
          title={`${label} (Alt+${key})`}
          Icon={Icon}
          pressed={options[option]}
          keepFocus
          onClick={() => onToggle(option)}
        />
      ))}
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
