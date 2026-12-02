import { useEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { Copy, Pencil } from "lucide-react"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../ui/tooltip"
import { useApi } from "@/contexts/ApiContext"
import { CopyIconButton } from "./CopyIconButton"
import { cn } from "@/lib/utils"
import { errorMessage } from "../../../../src/errors/message"
import { SESSION_NAME_MAX_LENGTH, sessionNameProblem } from "../../../../src/domain/session/names"

interface SessionNameProps {
  /** The open runbook's session name, e.g. `elegant-elephant` */
  name: string
  /** Whether the name is shown as a field to type a new one into */
  isRenaming: boolean
  onRenamingChange: (isRenaming: boolean) => void
  /** Called with the name the session has after a rename */
  onRenamed: (name: string) => void
}

// The header is the window's drag region; anything clickable in it opts out.
const NO_DRAG = { WebkitAppRegion: "no-drag" } as React.CSSProperties

const PILL = "rounded-full border px-2 py-0.5 text-xs text-foreground font-mono font-normal"

/**
 * The session's name in the title bar, with a button before it that copies
 * the name. A click on the name turns it into a field: Enter renames the
 * session, and Escape or clicking elsewhere leaves the name as it was.
 */
export function SessionName({ name, isRenaming, onRenamingChange, onRenamed }: SessionNameProps) {
  return (
    <TooltipProvider delayDuration={400}>
      <CopyIconButton
        value={name}
        icon={Copy}
        label="Copy session name"
        copiedLabel="Session name copied"
      />
      {isRenaming ? (
        <SessionNameField
          // A session that replaces this one mid-edit starts the field over.
          key={name}
          name={name}
          onRenamed={(renamed) => {
            onRenamed(renamed)
            onRenamingChange(false)
          }}
          onCancel={() => onRenamingChange(false)}
        />
      ) : (
        <SessionNameLabel name={name} onRename={() => onRenamingChange(true)} />
      )}
    </TooltipProvider>
  )
}

function SessionNameLabel({ name, onRename }: { name: string; onRename: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={cn(
            PILL,
            // A pill, like the field a click turns it into, which sets it apart
            // from the runbook's name before it.
            "group flex flex-shrink-0 items-center gap-1 border-border bg-muted cursor-default transition-colors hover:cursor-text hover:border-ring focus-visible:border-ring",
          )}
          style={NO_DRAG}
          aria-label={`Rename session ${name}`}
          data-testid="session-name"
          onClick={onRename}
        >
          {name}
          {/* The name can be edited. */}
          <Pencil
            aria-hidden
            className="size-3 text-muted-foreground transition-colors group-hover:text-foreground group-focus-visible:text-foreground"
          />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">Rename session</TooltipContent>
    </Tooltip>
  )
}

interface SessionNameFieldProps {
  name: string
  onRenamed: (name: string) => void
  onCancel: () => void
}

function SessionNameField({ name, onRenamed, onCancel }: SessionNameFieldProps) {
  const api = useApi()
  const [draft, setDraft] = useState(name)
  const [error, setError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const save = async () => {
    const requested = draft.trim()
    if (requested === name) {
      onCancel()
      return
    }
    // The main process checks again: it also knows the other sessions' names.
    const problem = sessionNameProblem(requested)
    if (problem !== undefined) {
      setError(problem)
      return
    }
    setIsSaving(true)
    try {
      const renamed = await api.invoke("session:rename", { name: requested })
      onRenamed(renamed.name)
    } catch (err) {
      // focus() does nothing on a disabled field, and the page may have moved
      // focus off it while saving, so the enabled field is rendered first.
      flushSync(() => {
        setError(errorMessage(err))
        setIsSaving(false)
      })
      inputRef.current?.focus()
    }
  }

  return (
    <form
      className="relative flex-shrink-0"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <input
        ref={inputRef}
        className={cn(
          PILL,
          "w-56 bg-bg-default outline-none focus:ring-1 focus:ring-ring",
          error === null ? "border-border" : "border-destructive",
        )}
        style={NO_DRAG}
        value={draft}
        maxLength={SESSION_NAME_MAX_LENGTH}
        disabled={isSaving}
        spellCheck={false}
        autoComplete="off"
        aria-label="Session name"
        aria-invalid={error !== null}
        data-testid="session-name-input"
        onChange={(event) => {
          // Names are lowercase; folding the case here spares a rejection.
          setDraft(event.target.value.toLowerCase())
          setError(null)
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") onCancel()
        }}
        onBlur={() => {
          // Saving disables the field, which blurs it.
          if (!isSaving) onCancel()
        }}
      />
      {error !== null && (
        <p
          role="alert"
          className="absolute left-1/2 top-full mt-2 w-72 -translate-x-1/2 rounded-md border border-border bg-popover p-2 text-xs font-normal text-destructive shadow-md"
        >
          {error}
        </p>
      )}
    </form>
  )
}
