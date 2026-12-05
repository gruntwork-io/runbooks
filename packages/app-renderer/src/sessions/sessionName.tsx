/**
 * The session's name, as today's title bar has it (web/src/components/
 * layout/SessionName.tsx): a pill, which says "Rename session" on hover. A
 * click on it, or File > Rename Session… (`onRenameRequest`), turns it into
 * a field. Enter renames the session, and
 * Escape or clicking elsewhere keeps the name. The field lowercases what is
 * typed, and says why a name is refused, in the engine's words
 * (`sessionNameProblem`) for one it can check itself.
 */
import {
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from "@radix-ui/react-tooltip"
import { Effect } from "effect"
import { Pencil } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
  type EngineClient,
  type SessionId,
  SESSION_NAME_MAX_LENGTH,
  sessionNameProblem,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"

const NOT_RENAMED = failureLines(", so the session keeps its name")

/** Why the engine did not take `name`, or nothing once it did. */
const renaming = (engine: EngineClient, session: SessionId, name: string) =>
  engine.RenameSession({ session, name }).pipe(
    Effect.map((result) => {
      switch (result._tag) {
        case "Renamed":
          return undefined
        case "NameInvalid":
          return result.problem
        case "NameTaken":
          return `Another session is already named ${name}.`
      }
    }),
    Effect.catchTags({
      RpcClientError: (error) => Effect.succeed(NOT_RENAMED.unanswered(error)),
      UnknownSession: () => Effect.succeed(NOT_RENAMED.closed),
      Forbidden: (error) => Effect.succeed(NOT_RENAMED.refused(error.command)),
    }),
    catchUnlessInterrupted((cause) => Effect.succeed(NOT_RENAMED.failed(cause))),
  )

export function SessionName({
  engine,
  session,
  name,
  onRenameRequest,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly name: string
  /** Calls its listener at each File > Rename Session… (`SessionRequests.onRenameSession`). */
  readonly onRenameRequest: (listener: () => void) => () => void
}) {
  const [editing, setEditing] = useState(false)
  useEffect(() => onRenameRequest(() => setEditing(true)), [onRenameRequest])
  return editing ? (
    <NameField
      // A rename the engine says while the field is open starts it over.
      key={name}
      engine={engine}
      session={session}
      name={name}
      onDone={() => setEditing(false)}
    />
  ) : (
    <TooltipProvider delayDuration={400}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="session-name"
            data-testid="session-name"
            aria-label={`Rename session ${name}`}
            onClick={() => setEditing(true)}
          >
            {name}
            <Pencil aria-hidden />
          </button>
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent side="bottom" className="session-tooltip">
            Rename session
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
    </TooltipProvider>
  )
}

function NameField({
  engine,
  session,
  name,
  onDone,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly name: string
  readonly onDone: () => void
}) {
  const [draft, setDraft] = useState(name)
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    field.current?.focus()
    field.current?.select()
  }, [])

  const save = () => {
    if (draft === name) return onDone()
    // The engine checks again: it knows the other sessions' names too.
    const refused = sessionNameProblem(draft)
    if (refused !== undefined) return setProblem(refused)
    setSaving(true)
    Effect.runFork(
      Effect.flatMap(renaming(engine, session, draft), (why) =>
        Effect.sync(() => {
          if (why === undefined) return onDone()
          setProblem(why)
          setSaving(false)
          // Saving makes the field read-only, which keeps the focus, unless
          // the person clicked elsewhere meanwhile: it takes the focus back,
          // as today's does, so what was refused can be typed over.
          field.current?.focus()
        }),
      ),
    )
  }

  return (
    <form
      className="session-name-form"
      onSubmit={(event) => {
        event.preventDefault()
        save()
      }}
    >
      <input
        ref={field}
        className="session-name-field"
        value={draft}
        maxLength={SESSION_NAME_MAX_LENGTH}
        readOnly={saving}
        spellCheck={false}
        autoComplete="off"
        aria-label="Session name"
        aria-invalid={problem !== undefined}
        onChange={(event) => {
          // Names are lowercase: folding the case as it is typed spares a refusal.
          setDraft(event.target.value.toLowerCase())
          setProblem(undefined)
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") onDone()
        }}
        onBlur={() => {
          if (!saving) onDone()
        }}
      />
      {problem === undefined ? null : (
        <p role="alert" className="session-name-problem">
          {problem}
        </p>
      )}
    </form>
  )
}
