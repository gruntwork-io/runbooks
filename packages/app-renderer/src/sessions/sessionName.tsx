import { Effect } from "effect"
import { useEffect, useRef, useState } from "react"
import {
  type EngineClient,
  type SessionId,
  SESSION_NAME_MAX_LENGTH,
  sessionNameProblem,
} from "@runbooks/core/protocol"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import { ignoreHeldKey } from "../heldKey.ts"

const NOT_RENAMED = failureLines(", so the session keeps its name")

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

export function NameField({
  engine,
  session,
  name,
  onDone,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly name: string
  /** `held` says the field still had the focus, so a click elsewhere keeps what it gave it to. */
  readonly onDone: (held: boolean) => void
}) {
  const [draft, setDraft] = useState(name)
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    field.current?.focus({ preventScroll: true })
    field.current?.select()
  }, [])

  const done = () => onDone(globalThis.document.activeElement === field.current)
  const save = () => {
    if (draft === name) return done()
    const refused = sessionNameProblem(draft)
    if (refused !== undefined) return setProblem(refused)
    setSaving(true)
    Effect.runFork(
      Effect.flatMap(renaming(engine, session, draft), (why) =>
        Effect.sync(() => {
          if (why === undefined) return done()
          setProblem(why)
          setSaving(false)
          field.current?.focus()
        }),
      ),
    )
  }

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        // A held Enter would ask again, then press what gets the focus.
        ignoreHeldKey()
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
          setDraft(event.target.value.toLowerCase())
          setProblem(undefined)
        }}
        onBlur={() => {
          if (!saving) onDone(false)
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
